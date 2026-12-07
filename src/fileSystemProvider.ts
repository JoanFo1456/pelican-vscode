import * as vscode from 'vscode';
import { FileEntry } from './api';
import { FsError, join, ServerFileSystem } from './fsCore';
import { Panels } from './panels';

interface Location {
    fs: ServerFileSystem;
    server: string;
    path: string;
}

export class PelicanFileSystemProvider implements vscode.FileSystemProvider {
    private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changed.event;
    private readonly servers = new Map<string, ServerFileSystem>();
    /** Addresses VS Code has read, so Refresh can tell it to read them again. */
    private readonly seen = new Map<string, vscode.Uri>();

    constructor(
        private readonly panels: Panels,
        private readonly log: (message: string) => void = () => undefined,
    ) {
        panels.onDidChange(() => this.servers.clear());
    }

    refresh(): void {
        for (const fs of this.servers.values()) {
            fs.clearCache();
        }
        this.changed.fire([...this.seen.values()].map((uri) => ({ type: vscode.FileChangeType.Changed, uri })));
    }

    watch(): vscode.Disposable {
        // The panel offers no change notifications.
        return new vscode.Disposable(() => undefined);
    }

    stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        return this.run(uri, async ({ fs, path }) => {
            const entry = await fs.stat(path);
            return { type: fileType(entry), ctime: entry.created, mtime: entry.modified, size: entry.size };
        });
    }

    readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        return this.run(uri, async ({ fs, path }) => {
            const entries = await fs.readDirectory(path);
            this.seen.set(uri.toString(), uri);
            return entries.map((e): [string, vscode.FileType] => [e.name, fileType(e)]);
        });
    }

    readFile(uri: vscode.Uri): Promise<Uint8Array> {
        return this.run(uri, async ({ fs, path }) => {
            const content = await fs.readFile(path);
            this.seen.set(uri.toString(), uri);
            return content;
        });
    }

    writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
        return this.run(uri, async ({ fs, path }) => {
            const { created } = await fs.writeFile(path, content, options);
            this.fire(uri, created ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed);
        });
    }

    createDirectory(uri: vscode.Uri): Promise<void> {
        return this.run(uri, async ({ fs, path }) => {
            await fs.createDirectory(path);
            this.fire(uri, vscode.FileChangeType.Created);
        });
    }

    delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        return this.run(uri, async ({ fs, path }) => {
            await fs.delete(path, options);
            this.fire(uri, vscode.FileChangeType.Deleted);
        });
    }

    rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        return this.run(from, async (source) => {
            const target = await this.sameServer(source, to);
            await source.fs.rename(source.path, target.path, options);
            this.fire(from, vscode.FileChangeType.Deleted);
            this.fire(to, vscode.FileChangeType.Created);
        });
    }

    copy(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        return this.run(from, async (source) => {
            const target = await this.locate(to);
            if (target.server === source.server) {
                await source.fs.copy(source.path, target.path, options);
            } else {
                await copyAcross(source, target, options.overwrite);
            }
            this.fire(to, vscode.FileChangeType.Created);
        });
    }

    private async sameServer(source: Location, uri: vscode.Uri): Promise<Location> {
        const target = await this.locate(uri);
        if (target.server !== source.server) {
            throw new FsError('NoPermissions', 'Files cannot be moved between servers. Copy them instead.');
        }
        return target;
    }

    private async locate(uri: vscode.Uri): Promise<Location> {
        const [, uuid, ...rest] = uri.path.split('/');
        const api = await this.panels.api(uri.authority.toLowerCase());
        if (!api) {
            throw new FsError('Unavailable', `Not signed in to ${uri.authority}. Run "Pelican: Sign In".`);
        }
        if (!uuid || uuid === '.' || uuid === '..') {
            throw new FsError('FileNotFound', 'The address does not name a server.');
        }
        const server = `${uri.authority.toLowerCase()}/${uuid}`;
        let fs = this.servers.get(server);
        if (!fs) {
            fs = new ServerFileSystem(api, uuid, { downloading: (path) => this.log(`downloading ${server}${path}`) });
            this.servers.set(server, fs);
        }
        return { fs, server, path: `/${rest.join('/')}` };
    }

    private async run<T>(uri: vscode.Uri, operation: (location: Location) => Promise<T>): Promise<T> {
        try {
            return await operation(await this.locate(uri));
        } catch (error) {
            if (!(error instanceof FsError)) {
                throw error;
            }
            const factories = {
                FileNotFound: vscode.FileSystemError.FileNotFound,
                FileExists: vscode.FileSystemError.FileExists,
                FileIsADirectory: vscode.FileSystemError.FileIsADirectory,
                FileNotADirectory: vscode.FileSystemError.FileNotADirectory,
                NoPermissions: vscode.FileSystemError.NoPermissions,
                Unavailable: vscode.FileSystemError.Unavailable,
            };
            throw factories[error.code](error.message);
        }
    }

    private fire(uri: vscode.Uri, type: vscode.FileChangeType): void {
        const parent = uri.with({ path: uri.path.slice(0, uri.path.lastIndexOf('/')) });
        this.changed.fire([
            { type, uri },
            { type: vscode.FileChangeType.Changed, uri: parent },
        ]);
    }
}

async function copyAcross(source: Location, target: Location, overwrite: boolean): Promise<void> {
    const entry = await source.fs.stat(source.path);
    if (entry.isFile) {
        await target.fs.writeFile(target.path, await source.fs.readFile(source.path), { create: true, overwrite });
        return;
    }
    await target.fs.createDirectory(target.path).catch((error: unknown) => {
        if (!(overwrite && error instanceof FsError && error.code === 'FileExists')) {
            throw error;
        }
    });
    for (const child of await source.fs.readDirectory(source.path)) {
        await copyAcross(
            { ...source, path: join(source.path, child.name) },
            { ...target, path: join(target.path, child.name) },
            overwrite,
        );
    }
}

function fileType(entry: FileEntry): vscode.FileType {
    const type = entry.isFile ? vscode.FileType.File : vscode.FileType.Directory;
    return entry.isSymlink ? type | vscode.FileType.SymbolicLink : type;
}
