import * as vscode from 'vscode';
import { isInsecureRemote, normalizePanelUrl, PelicanApi, PowerSignal } from './api';
import { PelicanFileSystemProvider } from './fileSystemProvider';
import { panelId, Panels } from './panels';
import { openConsole } from './terminal';
import { ServerNode, ServerTree } from './tree';

export function activate(context: vscode.ExtensionContext): void {
    const panels = new Panels(context);
    const files = new PelicanFileSystemProvider(panels);
    const tree = new ServerTree(panels);
    const consoles = new Map<vscode.Terminal, string>();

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

    const serverCommand = (name: string, handler: (node: ServerNode, api: PelicanApi) => Promise<void> | void) =>
        command(name, async (node) => {
            if (node?.kind !== 'server') {
                return;
            }
            const api = await panels.api(node.panel);
            if (!api) {
                throw new Error('Not signed in to this panel.');
            }
            await handler(node, api);
        });

    const power = (signal: PowerSignal) =>
        serverCommand(signal, async (node, api) => {
            if (signal === 'kill') {
                const answer = await vscode.window.showWarningMessage(
                    `Kill "${node.server.name}"? The process stops immediately and unsaved data may be lost.`,
                    { modal: true },
                    'Kill',
                );
                if (answer !== 'Kill') {
                    return;
                }
            }
            await api.power(node.server.uuid, signal);
            vscode.window.setStatusBarMessage(`Pelican: sent ${signal} to ${node.server.name}`, 4000);
            // The panel caches resource usage for 20 seconds.
            const timer = setTimeout(() => tree.refresh(), 21_000);
            context.subscriptions.push({ dispose: () => clearTimeout(timer) });
        });

    context.subscriptions.push(
        vscode.workspace.registerFileSystemProvider('pelican', files, { isCaseSensitive: true }),
        vscode.window.registerTreeDataProvider('pelican.servers', tree),
        vscode.window.onDidCloseTerminal((terminal) => consoles.delete(terminal)),

        command('signIn', () => signIn(panels)),
        command('signOut', async () => {
            const urls = panels.urls();
            const url = urls.length > 1 ? await vscode.window.showQuickPick(urls, { title: 'Sign out of which panel?' }) : urls[0];
            if (!url) {
                return;
            }
            for (const [terminal, panel] of consoles) {
                if (panel === panelId(url)) {
                    terminal.dispose();
                }
            }
            await panels.remove(url);
        }),
        command('refresh', () => {
            files.refresh();
            tree.refresh();
        }),

        serverCommand('openFiles', (node) => {
            const uri = vscode.Uri.from({ scheme: 'pelican', authority: node.panel, path: `/${node.server.uuid}` });
            const folders = vscode.workspace.workspaceFolders ?? [];
            if (folders.some((f) => f.uri.toString() === uri.toString())) {
                void vscode.commands.executeCommand('workbench.view.explorer');
                return;
            }
            if (!vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name: node.server.name })) {
                throw new Error('VS Code could not add the workspace folder.');
            }
            void vscode.commands.executeCommand('workbench.view.explorer');
        }),
        serverCommand('openConsole', (node, api) => {
            const terminal = openConsole(api, node.server.uuid, node.server.name, (state) =>
                tree.setState(node.panel, node.server.uuid, state),
            );
            consoles.set(terminal, node.panel);
        }),
        power('start'),
        power('restart'),
        power('stop'),
        power('kill'),
    );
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
