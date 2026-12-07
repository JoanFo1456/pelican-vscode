import * as vscode from 'vscode';
import { FileEntry, PelicanApi, plainText } from './api';
import { Crawl, ListingBudget } from './crawl';
import { transfer } from './transfer';
import { withProgress } from './fileCommands';
import { basename, FsError, normalizePath, ServerFileSystem } from './fsCore';
import { Panels } from './panels';
import { SftpAccess } from './sftp/access';

interface Location {
    fs: ServerFileSystem;
    api: PelicanApi;
    uuid: string;
    server: string;
    path: string;
}

export class PelicanFileSystemProvider implements vscode.FileSystemProvider {
    private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changed.event;
    private readonly servers = new Map<string, ServerFileSystem>();
    /** Addresses VS Code has read, so Refresh can tell it to read them again. */
    private readonly seen = new Map<string, vscode.Uri>();
    private readonly budgets = new WeakMap<PelicanApi, ListingBudget>();
    private notified = false;
    sftp: SftpAccess | undefined;

    constructor(
        private readonly panels: Panels,
        private readonly log: (message: string) => void = () => undefined,
        private readonly report: (message: string) => void = log,
    ) {
        panels.onDidChange(() => {
            this.servers.clear();
            this.sftp?.closeAll();
        });
    }

    refresh(): void {
        for (const fs of this.servers.values()) {
            fs.clearCache();
        }
        this.changed.fire([...this.seen.values()].map((uri) => ({ type: vscode.FileChangeType.Changed, uri })));
    }

    /** The server and path of an address, for operations that bypass this provider. */
    async access(uri: vscode.Uri): Promise<{ api: PelicanApi; uuid: string; path: string }> {
        const { api, uuid, path } = await this.locate(uri);
        return { api, uuid, path: normalizePath(path) };
    }

    /** Tells VS Code that these, and the folders holding them, changed. */
    changedOutside(...uris: vscode.Uri[]): void {
        for (const fs of this.servers.values()) {
            fs.clearCache();
        }
        this.changed.fire(
            uris.flatMap((uri) =>
                [uri, uri.with({ path: uri.path.slice(0, uri.path.lastIndexOf('/')) })].map((u) => ({
                    type: vscode.FileChangeType.Changed,
                    uri: u,
                })),
            ),
        );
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

    /** Explorer cut and paste, or drag and drop. */
    rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        return this.run(from, async (source) => {
            const target = await this.locate(to);
            if (target.server === source.server) {
                await source.fs.rename(source.path, target.path, options);
            } else {
                await this.transferBetween(source, target, true, options.overwrite);
            }
            this.fire(from, vscode.FileChangeType.Deleted);
            this.fire(to, vscode.FileChangeType.Created);
        });
    }

    /** Explorer copy and paste, or duplicate. */
    copy(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        return this.run(from, async (source) => {
            const target = await this.locate(to);
            if (target.server === source.server && (await source.fs.stat(source.path)).isFile) {
                await source.fs.copy(source.path, target.path, options);
            } else {
                await this.transferBetween(source, target, false, options.overwrite);
            }
            this.fire(to, vscode.FileChangeType.Created);
        });
    }

    private async transferBetween(source: Location, target: Location, move: boolean, replace: boolean): Promise<void> {
        const side = (location: Location) => ({ api: location.api, uuid: location.uuid, name: this.nameOf(location) });
        const sourcePath = normalizePath(source.path);
        const title = `${move ? 'Moving' : 'Copying'} ${plainText(basename(sourcePath))} to ${plainText(this.nameOf(target))}`;
        try {
            await withProgress(title, (context) =>
                transfer(
                    { from: side(source), source: sourcePath, to: side(target), target: normalizePath(target.path), move, replace },
                    context,
                ),
            );
        } catch (error) {
            throw new FsError('Unavailable', (error as Error).message);
        } finally {
            source.fs.clearCache();
            target.fs.clearCache();
        }
    }

    private nameOf(location: Location): string {
        const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.path === `/${location.uuid}`);
        return folder?.name ?? location.uuid.slice(0, 8);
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
            let budget = this.budgets.get(api);
            if (!budget) {
                budget = new ListingBudget({ busy: () => api.busy });
                this.budgets.set(api, budget);
            }
            fs = new ServerFileSystem(api, uuid, {
                budget,
                direct: this.sftp?.session(api.panelUrl, api, uuid),
                skip: () => vscode.workspace.getConfiguration('pelican').get<string[]>('crawlSkip', []),
                crawl: (crawl) => this.crawling(server, crawl),
                downloading: (path) => this.log(`downloading ${server}${path}`),
            });
            this.servers.set(server, fs);
        }
        return { fs, api, uuid, server, path: `/${rest.join('/')}` };
    }

    private crawling(server: string, { count, ms, samples }: Crawl): void {
        this.report(
            `Something is reading every folder of ${server}: ${count} folders in ${(ms / 1000).toFixed(1)}s, ` +
                `for example ${samples.map((path) => plainText(path)).join(', ')}. Large folders are skipped until it stops.`,
        );
        if (!this.notified) {
            this.notified = true;
            void vscode.window.showInformationMessage(
                'Pelican: an extension or feature is reading every folder of a server. Large folders are skipped for now to protect your rate limit; expand one again to load it. See the Pelican output.',
            );
        }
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

function fileType(entry: FileEntry): vscode.FileType {
    const type = entry.isFile ? vscode.FileType.File : vscode.FileType.Directory;
    return entry.isSymlink ? type | vscode.FileType.SymbolicLink : type;
}
