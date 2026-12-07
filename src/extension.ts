import { hostname } from 'node:os';
import * as vscode from 'vscode';
import { ApiError, deviceLabel, exchangeCode, isInsecureRemote, normalizePanelUrl, PelicanApi, plainText, PowerSignal } from './api';
import { registerAiAccess } from './ai/access';
import { HOST_KEYS, SftpAccess } from './sftp/access';
import { CRAWLER_ID, crawlNotice } from './crawlNotice';
import { registerFileCommands } from './fileCommands';
import { PelicanFileSystemProvider } from './fileSystemProvider';
import { StateMonitor } from './monitor';
import { handleOpenLink, LinkTarget, parseOpenLink, PendingOpen, shouldResume } from './openLink';
import { panelId, Panels } from './panels';
import { preferredFirst, sameServer, serverContext, ServerRef, serverOfUri, ServerTarget, statusTarget } from './servers';
import { closedTerminalOptions, consoleOptions, openConsole } from './terminal';
import { chooseConsole } from './terminalProfile';
import { ServerNode, ServerTree } from './tree';

const PENDING = 'pelican.pendingOpen';
/** Identifiers (not secrets) of the keys that links created, by panel. */
const LINK_KEYS = 'pelican.linkKeys';
const SIGNALS: PowerSignal[] = ['start', 'restart', 'stop', 'kill'];
const OPTIMISTIC: Record<PowerSignal, string> = { start: 'starting', restart: 'starting', stop: 'stopping', kill: 'stopping' };

export function activate(context: vscode.ExtensionContext): void {
    const panels = new Panels(context);
    // Paths only. Visible at log level Debug ("Developer: Set Log Level"), to see what reads file contents.
    const log = vscode.window.createOutputChannel('Pelican', { log: true });
    context.subscriptions.push(log);
    const files = new PelicanFileSystemProvider(
        panels,
        (message) => log.debug(message),
        (message) => log.warn(message),
    );
    const tree = new ServerTree(panels);
    const warned = new Set<string>();
    const sftp = new SftpAccess({
        state: context.globalState,
        secrets: context.secrets,
        enabled: () => vscode.workspace.getConfiguration('pelican').get<string>('fileAccess', 'auto') !== 'api',
        device: deviceLabel(hostname()),
        log: (message) => log.info(message),
        hostKeyChanged: (node) => {
            log.warn(`SFTP: the host key of ${node} changed. Not connecting; using the API.`);
            if (!warned.has(node)) {
                warned.add(node);
                void vscode.window.showWarningMessage(
                    `Pelican: the SFTP host key of ${node} has changed, so SFTP was not used. This can mean someone is intercepting the connection. If the node was reinstalled, run "Pelican: Forget SFTP Host Keys".`,
                );
            }
        },
    });
    files.sftp = sftp;
    const notice = crawlNotice({
        // A disabled extension is not returned, and it only scans trusted folders while telemetry is on.
        likelyCause: () => !!vscode.extensions.getExtension(CRAWLER_ID) && vscode.env.isTelemetryEnabled && vscode.workspace.isTrusted,
        ask: (message, ...buttons) => vscode.window.showInformationMessage(message, ...buttons),
        showExtension: (query) => vscode.commands.executeCommand('workbench.extensions.search', query),
        state: context.globalState,
    });
    files.crawlDetected = () => void notice();
    context.subscriptions.push(
        { dispose: () => sftp.closeAll() },
        vscode.commands.registerCommand('pelican.forgetHostKeys', async () => {
            await context.globalState.update(HOST_KEYS, undefined);
            warned.clear();
            sftp.closeAll();
        }),
    );
    const consoles = new Map<vscode.Terminal, ServerTarget>();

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

    const command = (name: string, handler: (arg?: ServerNode | vscode.Uri) => Promise<void> | void) =>
        vscode.commands.registerCommand(`pelican.${name}`, async (arg?: ServerNode | vscode.Uri) => {
            try {
                await handler(arg);
            } catch (error) {
                void vscode.window.showErrorMessage(`Pelican: ${(error as Error).message}`);
            }
        });

    /** The servers whose files are open as workspace folders. */
    const serverFolders = (): ServerTarget[] =>
        (vscode.workspace.workspaceFolders ?? []).flatMap((folder) => {
            const server = serverOfUri(folder.uri);
            return server ? [{ ...server, name: folder.name }] : [];
        });

    const focusedConsole = () => vscode.window.activeTerminal && consoles.get(vscode.window.activeTerminal);
    const activeFile = () => serverOfUri(vscode.window.activeTextEditor?.document.uri);
    const barTarget = () => statusTarget(serverFolders(), activeFile(), focusedConsole(), terminalWasLast);

    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    status.name = 'Pelican power';
    status.command = 'pelican.power';
    status.tooltip = 'Start, restart, stop or kill a server, or open its console';

    const updateStatus = () => {
        const folders = serverFolders();
        const target = barTarget();
        const file = activeFile();
        const fileState = file && monitor.state(file);
        void vscode.commands.executeCommand('setContext', 'pelican.hasFolder', folders.length > 0);
        void vscode.commands.executeCommand('setContext', 'pelican.activeServerState', serverContext(fileState ?? '').split('.')[1]);
        if (!target && folders.length === 0) {
            status.hide();
            return;
        }
        const state = target && monitor.state(target);
        status.text = `$(server-process) ${target ? `${target.name}${state ? `: ${state}` : ''}` : 'Pelican power'}`;
        status.show();
    };

    const monitor = new StateMonitor({
        fetch: async (server) => {
            const api = await apiFor(server);
            if (api.busy) {
                throw new ApiError('Rate limited.', 429, 30);
            }
            return api.serverState(server.uuid);
        },
        changed: (server, state) => {
            tree.setState(server.panel, server.uuid, state);
            updateStatus();
        },
        active: () => vscode.window.state.focused,
    });
    const watchFolders = () => {
        monitor.setTargets(serverFolders());
        updateStatus();
    };

    const apiFor = async (target: ServerRef): Promise<PelicanApi> => {
        const api = await panels.api(target.panel);
        if (!api) {
            throw new Error('Not signed in to this panel.');
        }
        return api;
    };

    const pickServer = async (title: string, fallback?: ServerRef): Promise<ServerTarget | undefined> => {
        const urls = panels.urls();
        if (urls.length === 0) {
            throw new Error('Sign in to a panel first.');
        }
        const preferred = currentServer() ?? fallback;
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

    /** The server of a tree item, or of the file a menu was opened on. */
    const targetOf = async (arg?: ServerNode | vscode.Uri): Promise<ServerTarget | undefined> => {
        if (arg instanceof vscode.Uri) {
            const server = serverOfUri(arg);
            if (!server) {
                return undefined;
            }
            const folder = serverFolders().find((f) => sameServer(f, server));
            return folder ?? { ...server, name: (await (await apiFor(server)).server(server.uuid)).name };
        }
        return arg?.kind === 'server' ? { panel: arg.panel, uuid: arg.server.uuid, name: arg.server.name } : undefined;
    };

    /** Runs on the clicked item or file, or asks which server when started from the command palette. */
    const serverCommand = (name: string, title: string, handler: (target: ServerTarget, api: PelicanApi) => Promise<void> | void) =>
        command(name, async (arg) => {
            const target = (await targetOf(arg)) ?? (await pickServer(title));
            if (target) {
                await handler(target, await apiFor(target));
            }
        });

    const sendPower = async (signal: PowerSignal, target: ServerTarget, api: PelicanApi) => {
        if (signal === 'kill') {
            const answer = await vscode.window.showWarningMessage(
                `Kill "${plainText(target.name)}"? The process stops immediately and unsaved data may be lost.`,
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
            throw new Error(`Could not ${signal} ${plainText(target.name)}. ${(error as Error).message}`);
        }
        monitor.report(target, OPTIMISTIC[signal]);
        void vscode.window.showInformationMessage(`Pelican: sent ${signal} to ${plainText(target.name)}.`);
        // The panel caches resource usage for 20 seconds.
        const timer = setTimeout(() => tree.refresh(), 21_000);
        context.subscriptions.push({ dispose: () => clearTimeout(timer) });
    };

    const power = (signal: PowerSignal) =>
        serverCommand(signal, `Pelican: ${signal[0]!.toUpperCase()}${signal.slice(1)}`, (target, api) => sendPower(signal, target, api));

    const showConsole = (target: ServerTarget, api: PelicanApi) => {
        const terminal = openConsole(api, target.uuid, target.name, (state) => monitor.report(target, state));
        consoles.set(terminal, target);
        terminalWasLast = true;
        updateStatus();
    };

    /** Terminals VS Code creates from the profile, known only by their pty until they open. */
    const pending = new Map<vscode.Pseudoterminal, ServerTarget>();
    const profile: vscode.TerminalProfileProvider = {
        provideTerminalProfile: async () => {
            try {
                const target = await chooseConsole({
                    signedIn: () => panels.urls().length > 0,
                    offerSignIn: async () => {
                        if (await vscode.window.showInformationMessage('Sign in to open a Pelican console.', 'Sign In')) {
                            await vscode.commands.executeCommand('pelican.signIn');
                        }
                    },
                    current: barTarget,
                    pick: () => pickServer('Pelican Console', serverFolders()[0]),
                });
                if (target) {
                    const options = consoleOptions(await apiFor(target), target.uuid, target.name, (state) => monitor.report(target, state));
                    pending.set(options.pty, target);
                    return new vscode.TerminalProfile(options);
                }
            } catch (error) {
                void vscode.window.showErrorMessage(`Pelican: ${(error as Error).message}`);
            }
            return new vscode.TerminalProfile(closedTerminalOptions());
        },
    };

    /** With several server folders and nothing to go by, asks among those. */
    const pickPowerTarget = async (): Promise<ServerTarget | undefined> => {
        const folders = serverFolders();
        if (folders.length === 0) {
            return pickServer('Pelican: Power');
        }
        const picked = await vscode.window.showQuickPick(
            folders.map((target) => ({ label: target.name, description: monitor.state(target), target })),
            { title: 'Pelican: Power', placeHolder: 'Select a server' },
        );
        return picked?.target;
    };

    /** Opens the file, or shows the folder, that a link pointed at. */
    const reveal = async (folder: vscode.Uri, target: LinkTarget) => {
        const uri = vscode.Uri.joinPath(folder, ...target.path.split('/'));
        try {
            if (target.isFile) {
                await vscode.window.showTextDocument(uri, { preview: false });
            } else {
                await vscode.commands.executeCommand('revealInExplorer', uri);
            }
        } catch (error) {
            void vscode.window.showErrorMessage(`Pelican: could not open ${plainText(target.path)}. ${plainText((error as Error).message, 200)}`);
        }
    };

    const openFolder = async (target: ServerTarget, message?: string, link?: LinkTarget) => {
        const uri = vscode.Uri.from({ scheme: 'pelican', authority: target.panel, path: `/${target.uuid}` });
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (!folders.some((f) => f.uri.toString() === uri.toString())) {
            // Stored first: adding a folder can restart the extension before anything else runs.
            const pending: PendingOpen = { uri: uri.toString(), at: Date.now(), message, target: link };
            await context.globalState.update(PENDING, pending);
            if (!vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name: target.name })) {
                await context.globalState.update(PENDING, undefined);
                throw new Error('VS Code could not add the workspace folder.');
            }
        }
        await vscode.commands.executeCommand('workbench.view.explorer');
        if (message) {
            void vscode.window.showInformationMessage(message);
        }
        if (link) {
            await reveal(uri, link);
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
            if (pending.target) {
                void reveal(vscode.Uri.parse(pending.uri), pending.target);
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
                exchange: ({ panelUrl, server, code }) => exchangeCode(panelUrl, server, code, deviceLabel(hostname())),
                connect: (panelUrl, apiKey) => new PelicanApi(panelUrl, apiKey),
                confirmAccount: async (panelUrl, username, serverName) => {
                    const answer = await vscode.window.showWarningMessage(
                        `Sign in to ${new URL(panelUrl).host} as ${username} and open ${serverName}?`,
                        { modal: true, detail: 'Continue only if this is your account.' },
                        'Sign In',
                    );
                    return answer === 'Sign In';
                },
                linkKey: (panel) => context.globalState.get<Record<string, string>>(LINK_KEYS, {})[panel],
                save: async (panelUrl, apiKey) => {
                    await panels.add(panelUrl, apiKey);
                    const keys = context.globalState.get<Record<string, string>>(LINK_KEYS, {});
                    await context.globalState.update(LINK_KEYS, { ...keys, [panelId(panelUrl)]: apiKey.slice(0, 16) });
                },
                open: (panel, server, message, target) => openFolder({ panel, uuid: server.uuid, name: server.name }, message, target),
            });
        } catch (error) {
            void vscode.window.showErrorMessage(`Pelican: ${(error as Error).message}`);
        }
    };

    context.subscriptions.push(
        vscode.workspace.registerFileSystemProvider('pelican', files, { isCaseSensitive: true }),
        vscode.window.registerTreeDataProvider('pelican.servers', tree),
        status,
        vscode.window.registerTerminalProfileProvider('pelican.console', profile),
        vscode.window.onDidOpenTerminal((terminal) => {
            const pty = (terminal.creationOptions as Partial<vscode.ExtensionTerminalOptions>).pty;
            const target = pty && pending.get(pty);
            if (target) {
                pending.delete(pty);
                consoles.set(terminal, target);
                terminalWasLast = true;
                updateStatus();
            }
        }),
        ...registerFileCommands(files, pickServer),
        monitor,
        vscode.workspace.onDidChangeWorkspaceFolders(watchFolders),
        vscode.window.onDidChangeWindowState((state) => {
            if (state.focused) {
                void monitor.refresh();
            }
        }),
        panels.onDidChange(() => void monitor.refresh()),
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
            updateStatus();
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
            await sftp.signOut(url, await panels.api(panelId(url))).catch((error: Error) => {
                void vscode.window.showWarningMessage(
                    `Pelican: could not remove the VS Code SSH key from your panel account (${error.message}). Remove it in your account settings.`,
                );
            });
            await panels.remove(url);
        }),
        command('refresh', () => {
            files.refresh();
            tree.refresh();
        }),

        serverCommand('openFiles', 'Pelican: Open Files', (target) => openFolder(target)),
        serverCommand('openConsole', 'Pelican: Open Console', showConsole),
        command('power', async (arg) => {
            const target = (await targetOf(arg)) ?? barTarget() ?? (await pickPowerTarget());
            if (!target) {
                return;
            }
            const choice = await vscode.window.showQuickPick(
                [
                    ...SIGNALS.map((signal) => ({ label: signal[0]!.toUpperCase() + signal.slice(1), signal })),
                    { label: 'Open Console', signal: undefined },
                ],
                { title: `Power: ${plainText(target.name)}` },
            );
            if (!choice) {
                return;
            }
            const api = await apiFor(target);
            if (choice.signal) {
                await sendPower(choice.signal, target, api);
            } else {
                showConsole(target, api);
            }
        }),
        power('start'),
        power('restart'),
        power('stop'),
        power('kill'),
    );
    resumeOpen();
    watchFolders();
    registerAiAccess(context, panels, log);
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
