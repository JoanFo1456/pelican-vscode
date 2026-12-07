import * as vscode from 'vscode';
import { plainText } from './api';
import { PelicanFileSystemProvider } from './fileSystemProvider';
import { basename, dirname, join } from './fsCore';
import { ServerTarget } from './servers';
import { Cancelled, Context, downloadToComputer, extract, findEntry, freeName, ServerSide, transfer, uploadFromComputer } from './transfer';

export function withProgress<T>(title: string, task: (context: Context) => Promise<T>): Thenable<T> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => {
            abort.abort();
            progress.report({ message: 'Cancelling and cleaning up' });
        });
        return task({ signal: abort.signal, progress: (message) => progress.report({ message }) });
    });
}

export function registerFileCommands(
    files: PelicanFileSystemProvider,
    pickServer: (title: string) => Promise<ServerTarget | undefined>,
): vscode.Disposable[] {
    const command = (name: string, handler: (uris: vscode.Uri[]) => Promise<void>) =>
        vscode.commands.registerCommand(`pelican.${name}`, async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
            const uris = (selected?.length ? selected : clicked ? [clicked] : []).filter((u) => u.scheme === 'pelican');
            try {
                if (uris.length === 0) {
                    throw new Error('Right-click a file or folder of a server in the Explorer.');
                }
                await handler(uris);
            } catch (error) {
                if (!(error instanceof Cancelled)) {
                    void vscode.window.showErrorMessage(`Pelican: ${plainText((error as Error).message, 300)}`);
                }
            }
        });

    const side = async (uri: vscode.Uri) => {
        const { api, uuid, path } = await files.access(uri);
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        return { server: { api, uuid, name: folder?.name ?? uuid.slice(0, 8) } as ServerSide, path };
    };

    const sendTo = async (uris: vscode.Uri[], move: boolean) => {
        const verb = move ? 'Move' : 'Copy';
        const chosen = await pickServer(`${verb} to which server?`);
        if (!chosen) {
            return;
        }
        const root = vscode.Uri.from({ scheme: 'pelican', authority: chosen.panel, path: `/${chosen.uuid}` });
        const to: ServerSide = { api: (await files.access(root)).api, uuid: chosen.uuid, name: chosen.name };
        const directory = await pickFolder(to, `${verb} to ${plainText(chosen.name)}`);
        if (directory === undefined) {
            return;
        }
        for (const uri of uris) {
            const { server: from, path: source } = await side(uri);
            let target = join(directory, basename(source));
            const taken = new Set((await to.api.listFiles(to.uuid, directory)).map((e) => e.name));
            let replace = false;
            if (taken.has(basename(source))) {
                const answer = await askConflict(`"${plainText(basename(source))}" already exists on ${plainText(to.name)}.`);
                if (!answer) {
                    return;
                }
                replace = answer === 'replace';
                if (!replace) {
                    target = join(directory, freeName(basename(source), taken));
                }
            }
            await withProgress(`${verb} ${plainText(basename(source))} to ${plainText(to.name)}`, (context) =>
                transfer({ from, source, to, target, move, replace }, { ...context, confirm: (state) => confirmMove(from.name, state) }),
            );
            files.changedOutside(uri, root.with({ path: `${root.path}${target}` }));
        }
        void vscode.window.showInformationMessage(`Pelican: ${move ? 'moved' : 'copied'} to ${plainText(to.name)}.`);
    };

    return [
        command('copyTo', (uris) => sendTo(uris, false)),
        command('moveTo', (uris) => sendTo(uris, true)),
        command('compress', async (uris) => {
            const items = await Promise.all(uris.map(side));
            const { server, path } = items[0]!;
            if (items.some((i) => i.server.uuid !== server.uuid || dirname(i.path) !== dirname(path) || i.path === '/')) {
                throw new Error('Select files or folders that are in the same folder of one server.');
            }
            await withProgress('Compressing', () =>
                server.api.compress(
                    server.uuid,
                    dirname(path),
                    items.map((i) => basename(i.path)),
                ),
            );
            files.changedOutside(uris[0]!);
        }),
        command('extract', async (uris) => {
            for (const uri of uris) {
                const { server, path } = await side(uri);
                await withProgress(`Extracting ${plainText(basename(path))}`, (context) =>
                    extract(server, path, (conflicts) => askConflict(`${conflicts.length} file(s) already exist.`, conflicts), context),
                );
                files.changedOutside(uri);
            }
        }),
        command('download', async (uris) => {
            for (const uri of uris) {
                const { server, path } = await side(uri);
                const entry = await findEntry(server, path);
                const name = basename(path) || server.name;
                const destination = await vscode.window.showSaveDialog({
                    title: 'Download to computer',
                    defaultUri: vscode.Uri.file(join(downloads(), entry?.isFile ? name : `${name}.tar.gz`)),
                });
                if (!destination) {
                    return;
                }
                await withProgress(`Downloading ${plainText(name)}`, (context) =>
                    downloadToComputer(server, path, destination.fsPath, context),
                );
            }
        }),
        command('upload', async ([uri]) => {
            const { server, path } = await side(uri!);
            const entry = path === '/' ? undefined : await findEntry(server, path);
            const directory = entry?.isFile ? dirname(path) : path;
            const chosen = await vscode.window.showOpenDialog({ title: 'Upload to the server', canSelectMany: true, openLabel: 'Upload' });
            for (const local of chosen ?? []) {
                let name = basename(local.path);
                const taken = new Set((await server.api.listFiles(server.uuid, directory)).map((e) => e.name));
                if (taken.has(name)) {
                    const answer = await askConflict(`"${plainText(name)}" already exists on ${plainText(server.name)}.`);
                    if (!answer) {
                        return;
                    }
                    name = answer === 'replace' ? name : freeName(name, taken);
                }
                await withProgress(`Uploading ${plainText(name)}`, (context) =>
                    uploadFromComputer(server, local.fsPath, join(directory, name), true, context),
                );
            }
            files.changedOutside(uri!);
        }),
        command('copyPath', async (uris) => {
            const paths = await Promise.all(uris.map(async (uri) => (await files.access(uri)).path));
            await vscode.env.clipboard.writeText(paths.join('\n'));
        }),
    ];
}

export async function confirmMove(server: string, state: string): Promise<boolean> {
    const answer = await vscode.window.showWarningMessage(
        `${plainText(server)} is ${plainText(state)}. Move anyway?`,
        { modal: true, detail: 'Changes the server makes during the move can be lost.' },
        'Move Anyway',
    );
    return answer === 'Move Anyway';
}

async function askConflict(message: string, list?: string[]): Promise<'replace' | 'keep' | undefined> {
    const detail = list?.slice(0, 10).map((path) => plainText(path)).join('\n');
    const answer = await vscode.window.showWarningMessage(message, { modal: true, detail }, 'Keep Both', 'Replace');
    return answer === 'Replace' ? 'replace' : answer === 'Keep Both' ? 'keep' : undefined;
}

async function pickFolder(server: ServerSide, title: string): Promise<string | undefined> {
    let directory = '/';
    for (;;) {
        const entries = server.api.listFiles(server.uuid, directory).then((list) => [
            { label: '$(check) Select this folder', description: directory, path: directory, done: true },
            ...(directory === '/' ? [] : [{ label: '$(arrow-up) ..', path: dirname(directory), done: false }]),
            ...list
                .filter((e) => !e.isFile)
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((e) => ({ label: `$(folder) ${e.name}`, path: join(directory, e.name), done: false })),
        ]);
        const picked = await vscode.window.showQuickPick(entries, { title, placeHolder: directory });
        if (!picked) {
            return undefined;
        }
        if (picked.done) {
            return picked.path;
        }
        directory = picked.path;
    }
}

function downloads(): string {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    return `${home.replaceAll('\\', '/')}/Downloads`;
}
