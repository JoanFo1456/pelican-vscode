import * as vscode from 'vscode';
import { exchangeCode, isInsecureRemote, normalizePanelUrl, PelicanApi, PowerSignal } from './api';
import { PelicanFileSystemProvider } from './fileSystemProvider';
import { handleOpenLink, parseOpenLink, PendingOpen, shouldResume } from './openLink';
import { panelId, Panels } from './panels';
import { preferredFirst, sameServer, ServerRef, serverOfUri, ServerTarget } from './servers';
import { openConsole } from './terminal';
import { ServerNode, ServerTree } from './tree';

const PENDING = 'pelican.pendingOpen';
const SIGNALS: PowerSignal[] = ['start', 'restart', 'stop', 'kill'];
const OPTIMISTIC: Record<PowerSignal, string> = { start: 'starting', restart: 'starting', stop: 'stopping', kill: 'stopping' };

export function activate(context: vscode.ExtensionContext): void {
    const panels = new Panels(context);
    const files = new PelicanFileSystemProvider(panels);
    const tree = new ServerTree(panels);
    const consoles = new Map<vscode.Terminal, ServerTarget & { state?: string }>();

    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    status.name = 'Pelican power';
    status.command = 'pelican.power';
    status.tooltip = 'Start, restart, stop or kill the server of this console';
    const updateStatus = () => {
        const target = vscode.window.activeTerminal && consoles.get(vscode.window.activeTerminal);
        if (!target) {
            status.hide();
            return;
        }
        status.text = `$(server-process) ${target.name}${target.state ? `: ${target.state}` : ''}`;
        status.show();
    };

    // VS Code does not say whether an editor or a terminal has focus; the one changed last wins.
    let terminalWasLast = false;
    const currentServer = (): ServerRef | undefined => {
        const fromTerminal = vscode.window.activeTerminal && consoles.get(vscode.window.activeTerminal);
        const fromEditor = serverOfUri(vscode.window.activeTextEditor?.document.uri);
        return terminalWasLast ? (fromTerminal ?? fromEditor) : (fromEditor ?? fromTerminal);
    };

    const updateContext = () => void vscode.commands.executeCommand('setContext', 'pelican.signedIn', panels.urls().length > 0);
    updateContext();
    panels.onDidChange(updateContext);

    const command = (name: string, handler: (node?: ServerNode) => Promise<void> | void) =>
        vscode.commands.registerCommand(`pelican.${name}`, async (node?: ServerNode) => {
            try {
                await handler(node);
            } catch (error) {
                void vscode.window.showErrorMessage(`Pelican: ${(error as Error).message}`);
            }
        });

    const apiFor = async (target: ServerRef): Promise<PelicanApi> => {
        const api = await panels.api(target.panel);
        if (!api) {
            throw new Error('Not signed in to this panel.');
        }
        return api;
    };

    const pickServer = async (title: string): Promise<ServerTarget | undefined> => {
        const urls = panels.urls();
        if (urls.length === 0) {
            throw new Error('Sign in to a panel first.');
        }
        const preferred = currentServer();
        const load = async () => {
            const targets: ServerTarget[] = [];
            const failures: Error[] = [];
            for (const url of urls) {
                const panel = panelId(url);
                try {
                    const api = await apiFor({ panel, uuid: '' });
                    for (const server of await api.listServers()) {
                        targets.push({ panel, uuid: server.uuid, name: server.name });
                    }
                    // An administrator's console or file can belong to a server outside their own list.
                    if (preferred?.panel === panel && !targets.some((t) => sameServer(t, preferred))) {
                        targets.push({ panel, uuid: preferred.uuid, name: (await api.server(preferred.uuid)).name });
                    }
                } catch (error) {
                    failures.push(error as Error);
                }
            }
            if (targets.length === 0) {
                const reason = failures[0]?.message ?? 'No servers are available.';
                void vscode.window.showErrorMessage(`Pelican: ${reason}`);
            }
            return preferredFirst(targets, preferred).map((target) => ({
                label: target.name,
                description: urls.length > 1 ? target.panel : undefined,
                target,
            }));
        };
        return (await vscode.window.showQuickPick(load(), { title, placeHolder: 'Select a server' }))?.target;
    };

    /** Runs on the clicked tree item, or asks which server when started from the command palette. */
    const serverCommand = (name: string, title: string, handler: (target: ServerTarget, api: PelicanApi) => Promise<void> | void) =>
        command(name, async (node) => {
            const target =
                node?.kind === 'server' ? { panel: node.panel, uuid: node.server.uuid, name: node.server.name } : await pickServer(title);
            if (target) {
                await handler(target, await apiFor(target));
            }
        });

    const sendPower = async (signal: PowerSignal, target: ServerTarget, api: PelicanApi) => {
        if (signal === 'kill') {
            const answer = await vscode.window.showWarningMessage(
                `Kill "${target.name}"? The process stops immediately and unsaved data may be lost.`,
                { modal: true },
                'Kill',
            );
            if (answer !== 'Kill') {
                return;
            }
        }
        try {
            await api.power(target.uuid, signal);
        } catch (error) {
            tree.refresh();
            throw new Error(`Could not ${signal} ${target.name}. ${(error as Error).message}`);
        }
        tree.setState(target.panel, target.uuid, OPTIMISTIC[signal]);
        void vscode.window.showInformationMessage(`Pelican: sent ${signal} to ${target.name}.`);
        // The panel caches resource usage for 20 seconds.
        const timer = setTimeout(() => tree.refresh(), 21_000);
        context.subscriptions.push({ dispose: () => clearTimeout(timer) });
    };

    const power = (signal: PowerSignal) =>
        serverCommand(signal, `Pelican: ${signal[0]!.toUpperCase()}${signal.slice(1)}`, (target, api) => sendPower(signal, target, api));

    const openFolder = async (target: ServerTarget, message?: string) => {
        const uri = vscode.Uri.from({ scheme: 'pelican', authority: target.panel, path: `/${target.uuid}` });
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (!folders.some((f) => f.uri.toString() === uri.toString())) {
            // Stored first: adding a folder can restart the extension before anything else runs.
            const pending: PendingOpen = { uri: uri.toString(), at: Date.now(), message };
            await context.globalState.update(PENDING, pending);
            if (!vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name: target.name })) {
                await context.globalState.update(PENDING, undefined);
                throw new Error('VS Code could not add the workspace folder.');
            }
        }
        void vscode.commands.executeCommand('workbench.view.explorer');
        if (message) {
            void vscode.window.showInformationMessage(message);
        }
    };

    const resumeOpen = () => {
        const pending = context.globalState.get<PendingOpen>(PENDING);
        const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.toString());
        if (pending && shouldResume(pending, folders, Date.now())) {
            void context.globalState.update(PENDING, undefined);
            void vscode.commands.executeCommand('workbench.view.explorer');
            if (pending.message) {
                void vscode.window.showInformationMessage(pending.message);
            }
        }
    };

    const openFromLink = async (uri: vscode.Uri) => {
        try {
            await handleOpenLink(parseOpenLink(uri.path, uri.query), {
                api: (panel) => panels.api(panel),
                confirm: async (panelUrl) => {
                    const answer = await vscode.window.showWarningMessage(
                        `Sign in to ${new URL(panelUrl).host}?`,
                        {
                            modal: true,
                            detail: `A link asks VS Code to sign in to ${panelUrl} and open a server. Any website can create such a link. Continue only if you just clicked "Open in VS Code" in this panel yourself.`,
                        },
                        'Sign In',
                    );
                    return answer === 'Sign In';
                },
                exchange: ({ panelUrl, server, code }) => exchangeCode(panelUrl, server, code),
                save: (panelUrl, apiKey) => panels.add(panelUrl, apiKey),
                open: (panel, server, message) => openFolder({ panel, uuid: server.uuid, name: server.name }, message),
            });
        } catch (error) {
            void vscode.window.showErrorMessage(`Pelican: ${(error as Error).message}`);
        }
    };

    context.subscriptions.push(
        vscode.workspace.registerFileSystemProvider('pelican', files, { isCaseSensitive: true }),
        vscode.window.registerTreeDataProvider('pelican.servers', tree),
        status,
        vscode.window.registerUriHandler({ handleUri: (uri) => void openFromLink(uri) }),
        vscode.window.onDidCloseTerminal((terminal) => {
            consoles.delete(terminal);
            updateStatus();
        }),
        vscode.window.onDidChangeActiveTerminal((terminal) => {
            terminalWasLast = !!terminal && consoles.has(terminal);
            updateStatus();
        }),
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor) {
                terminalWasLast = false;
            }
        }),

        command('signIn', () => signIn(panels)),
        command('signOut', async () => {
            const urls = panels.urls();
            const url = urls.length > 1 ? await vscode.window.showQuickPick(urls, { title: 'Sign out of which panel?' }) : urls[0];
            if (!url) {
                return;
            }
            for (const [terminal, target] of consoles) {
                if (target.panel === panelId(url)) {
                    terminal.dispose();
                }
            }
            await panels.remove(url);
        }),
        command('refresh', () => {
            files.refresh();
            tree.refresh();
        }),

        serverCommand('openFiles', 'Pelican: Open Files', (target) => openFolder(target)),
        serverCommand('openConsole', 'Pelican: Open Console', (target, api) => {
            const entry: ServerTarget & { state?: string } = { ...target };
            const terminal = openConsole(api, target.uuid, target.name, (state) => {
                entry.state = state;
                tree.setState(target.panel, target.uuid, state);
                updateStatus();
            });
            consoles.set(terminal, entry);
            terminalWasLast = true;
            updateStatus();
        }),
        command('power', async () => {
            const focused = vscode.window.activeTerminal && consoles.get(vscode.window.activeTerminal);
            const target = focused ?? (await pickServer('Pelican: Power'));
            if (!target) {
                return;
            }
            const signal = await vscode.window.showQuickPick(
                SIGNALS.map((value) => ({ label: value[0]!.toUpperCase() + value.slice(1), value })),
                { title: `Power: ${target.name}` },
            );
            if (signal) {
                await sendPower(signal.value, target, await apiFor(target));
            }
        }),
        power('start'),
        power('restart'),
        power('stop'),
        power('kill'),
    );
    resumeOpen();
}

async function signIn(panels: Panels): Promise<void> {
    const input = await vscode.window.showInputBox({
        title: 'Pelican: Sign In (1/2)',
        prompt: 'Panel URL',
        placeHolder: 'https://panel.example.com',
        ignoreFocusOut: true,
        validateInput: (value) => {
            try {
                normalizePanelUrl(value);
                return undefined;
            } catch (error) {
                return (error as Error).message;
            }
        },
    });
    if (!input) {
        return;
    }
    const url = normalizePanelUrl(input);
    if (isInsecureRemote(url)) {
        const answer = await vscode.window.showWarningMessage(
            `${url} is not encrypted. Your API key, files and console would be readable on the network.`,
            { modal: true },
            'Continue anyway',
        );
        if (answer !== 'Continue anyway') {
            return;
        }
    }
    const key = (
        await vscode.window.showInputBox({
            title: 'Pelican: Sign In (2/2)',
            prompt: 'Client (account) API key, from your profile under API Keys',
            placeHolder: 'pacc_...',
            password: true,
            ignoreFocusOut: true,
        })
    )?.trim();
    if (!key) {
        return;
    }
    const { username } = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Signing in to Pelican' },
        () => new PelicanApi(url, key).account(),
    );
    await panels.add(url, key);
    void vscode.window.showInformationMessage(`Pelican: signed in as ${username}.`);
}

export function deactivate(): void {}
