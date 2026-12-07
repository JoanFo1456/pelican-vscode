// File system logic, independent of the VS Code API so it can be tested.
// Paths are absolute inside one server, for example "/plugins/config.yml".
import { ApiError, FileEntry, PelicanApi } from './api';
import { Crawl, CrawlGuard, Dropped, ListingBudget, Priority, Ticket } from './crawl';

export type FsErrorCode = 'FileNotFound' | 'FileExists' | 'FileIsADirectory' | 'FileNotADirectory' | 'NoPermissions' | 'Unavailable';

export class FsError extends Error {
    constructor(
        readonly code: FsErrorCode,
        message: string,
    ) {
        super(message);
        this.name = 'FsError';
    }
}

export type FilesApi = Pick<
    PelicanApi,
    'listFiles' | 'downloadFile' | 'writeFile' | 'uploadFile' | 'createDirectory' | 'deleteFiles' | 'rename' | 'copyFile'
>;

/** A quicker route to the files than the panel API, such as SFTP. Throws ApiError, or NotDirect. */
export interface DirectFiles {
    available(): Promise<boolean>;
    list(path: string): Promise<FileEntry[]>;
    read(path: string): Promise<Uint8Array>;
    write(path: string, content: Uint8Array): Promise<void>;
    createDirectory(path: string): Promise<void>;
    delete(path: string, folder: boolean): Promise<void>;
    rename(from: string, to: string): Promise<void>;
}

/** The direct route cannot do this; the API is asked instead. */
export class NotDirect extends Error {}

export interface FsOptions {
    direct?: DirectFiles;
    cacheMs?: number;
    now?: () => number;
    /** Called for every file whose contents are fetched. */
    downloading?: (path: string) => void;
    /** Shared by all servers of a panel. Without it nothing is held back. */
    budget?: ListingBudget;
    /** Folder names not read while a crawl is going on. */
    skip?: () => string[];
    crawl?: (crawl: Crawl) => void;
}

/** 'now' is for saves and other things the user asked for: never queued. */
type Urgency = Priority | 'now';

/** Matches the panel's default edit limit; larger files are uploaded to the node. */
export const PANEL_WRITE_LIMIT = 4 * 1024 * 1024;
/** VS Code holds whole files in memory, so refuse very large ones. */
export const MAX_READ_SIZE = 100 * 1024 * 1024;

/** "That name is not in this folder" stays true this long for reads: VS Code probes the same missing files over and over. */
const ABSENT_MS = 60_000;

/** Contents are kept while the listing shows the same time and size. */
const MAX_CACHED_FILE = 1024 * 1024;
const MAX_CACHED_TOTAL = 16 * 1024 * 1024;
const MAX_DOWNLOADS = 4;

const ROOT: FileEntry = { name: '', size: 0, isFile: false, isSymlink: false, created: 0, modified: 0 };

export function normalizePath(path: string): string {
    const parts: string[] = [];
    for (const part of path.split('/')) {
        if (part === '..') {
            if (parts.pop() === undefined) {
                throw new FsError('NoPermissions', 'The path leaves the server directory.');
            }
        } else if (part !== '' && part !== '.') {
            parts.push(part);
        }
    }
    return `/${parts.join('/')}`;
}

export function dirname(path: string): string {
    return path.slice(0, path.lastIndexOf('/')) || '/';
}

export function basename(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

export function join(directory: string, name: string): string {
    return `${directory === '/' ? '' : directory}/${name}`;
}

interface Listing {
    entries: Promise<FileEntry[]>;
    /** Both set once the answer has arrived. */
    at?: number;
    names?: Set<string>;
    ticket?: Ticket<FileEntry[]>;
    urgency?: Priority;
}

export class ServerFileSystem {
    private readonly cache = new Map<string, Listing>();
    private readonly downloads = new Map<string, Promise<Uint8Array>>();
    private readonly contents = new Map<string, { modified: number; size: number; data: Uint8Array }>();
    private cachedBytes = 0;
    private activeDownloads = 0;
    private readonly queued: (() => void)[] = [];
    private readonly downloading: (path: string) => void;
    private copyQueue: Promise<unknown> = Promise.resolve();
    private readonly cacheMs: number;
    private readonly now: () => number;
    private readonly budget?: ListingBudget;
    private readonly direct?: DirectFiles;
    private readonly guard: CrawlGuard;

    constructor(
        private readonly api: FilesApi,
        private readonly uuid: string,
        options: FsOptions = {},
    ) {
        this.cacheMs = options.cacheMs ?? 15_000;
        this.downloading = options.downloading ?? (() => undefined);
        this.now = options.now ?? Date.now;
        this.budget = options.budget;
        this.direct = options.direct;
        this.guard = new CrawlGuard(options.skip ?? (() => []), options.crawl ?? (() => undefined));
    }

    clearCache(): void {
        this.cache.clear();
        this.downloads.clear();
        this.contents.clear();
        this.cachedBytes = 0;
    }

    async stat(path: string): Promise<FileEntry> {
        return this.wrap(() => this.require(normalizePath(path), 'browse'));
    }

    async readDirectory(path: string): Promise<FileEntry[]> {
        return this.wrap(async () => {
            const directory = normalizePath(path);
            const cached = this.cache.get(directory);
            const known = cached && (cached.at === undefined || this.now() - cached.at < this.cacheMs);
            // On both routes: one refused folder ends VS Code's own scan, which would otherwise walk it all again.
            if (this.budget && !known && this.guard.refuses(directory)) {
                // An error, never an empty folder, so nothing false is shown or remembered.
                throw new FsError('Unavailable', `${directory} was not read because something is reading every folder. Expand it again to load it.`);
            }
            const entry = await this.require(directory, 'browse');
            // A symlink may point at a directory; let the node decide.
            if (entry.isFile && !entry.isSymlink) {
                throw new FsError('FileNotADirectory', `${directory} is not a directory.`);
            }
            return this.list(directory, 'browse');
        });
    }

    async readFile(path: string): Promise<Uint8Array> {
        return this.wrap(async () => {
            const file = normalizePath(path);
            const entry = await this.require(file, 'open');
            if (!entry.isFile) {
                throw new FsError('FileIsADirectory', `${file} is a directory.`);
            }
            if (entry.size > MAX_READ_SIZE) {
                throw new FsError('Unavailable', `${file} is larger than 100 MiB. Use SFTP for this file.`);
            }
            const kept = this.contents.get(file);
            if (kept && kept.modified === entry.modified && kept.size === entry.size) {
                return kept.data.slice();
            }
            const data = await this.download(file);
            this.keep(file, entry, data);
            return data.slice();
        });
    }

    async writeFile(path: string, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<{ created: boolean }> {
        return this.wrap(async () => {
            const file = normalizePath(path);
            const entry = await this.lookup(file);
            if (entry && !entry.isFile) {
                throw new FsError('FileIsADirectory', `${file} is a directory.`);
            }
            if (!entry && !options.create) {
                throw new FsError('FileNotFound', `${file} does not exist.`);
            }
            if (entry && options.create && !options.overwrite) {
                throw new FsError('FileExists', `${file} already exists.`);
            }
            if (!entry) {
                await this.requireDirectory(dirname(file));
            }
            await this.mutate(() => this.send(file, content));
            return { created: !entry };
        });
    }

    async createDirectory(path: string): Promise<void> {
        return this.wrap(async () => {
            const directory = normalizePath(path);
            if (await this.lookup(directory)) {
                throw new FsError('FileExists', `${directory} already exists.`);
            }
            await this.requireDirectory(dirname(directory));
            await this.mutate(() => this.makeDirectory(directory));
        });
    }

    async delete(path: string, options: { recursive: boolean }): Promise<void> {
        return this.wrap(async () => {
            const target = this.notRoot(normalizePath(path));
            const entry = await this.require(target);
            if (!entry.isFile && !options.recursive && (await this.list(target, 'now')).length > 0) {
                throw new FsError('NoPermissions', `${target} is not empty.`);
            }
            await this.mutate(() => this.remove(target, !entry.isFile && !entry.isSymlink));
        });
    }

    async rename(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
        return this.wrap(async () => {
            const source = this.notRoot(normalizePath(from));
            const target = this.notRoot(normalizePath(to));
            await this.require(source);
            if (source === target) {
                return;
            }
            await this.requireDirectory(dirname(target));
            await this.replace(target, options.overwrite, () => this.move(source, target));
        });
    }

    async copy(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
        return this.wrap(async () => {
            const source = normalizePath(from);
            const target = this.notRoot(normalizePath(to));
            if (target === source || target.startsWith(join(source, ''))) {
                throw new FsError('NoPermissions', 'Cannot copy something onto or into itself.');
            }
            const entry = await this.require(source);
            await this.requireDirectory(dirname(target));
            // One at a time: the name Wings picks is found by comparing listings.
            const run = this.copyQueue.then(() => this.replace(target, options.overwrite, () => this.copyEntry(entry, source, target)));
            this.copyQueue = run.catch(() => undefined);
            await run;
        });
    }

    private async copyEntry(entry: FileEntry, source: string, target: string): Promise<void> {
        if (!entry.isFile) {
            await this.makeDirectory(target);
            for (const child of await this.fetchList(source)) {
                await this.copyEntry(child, join(source, child.name), join(target, child.name));
            }
            return;
        }
        const parent = dirname(source);
        const before = new Set((await this.fetchList(parent)).map((e) => e.name));
        await this.api.copyFile(this.uuid, source);
        const added = (await this.fetchList(parent)).filter((e) => !before.has(e.name));
        const [copy] = added;
        if (!copy || added.length > 1) {
            throw new FsError('Unavailable', `Copied ${source}, but could not identify the new file. Rename it by hand.`);
        }
        await this.move(join(parent, copy.name), target);
    }

    /** Runs an operation that creates `target`, keeping the old one until it succeeds. */
    private async replace(target: string, overwrite: boolean, operation: () => Promise<void>): Promise<void> {
        this.clearCache();
        const existing = await this.lookup(target);
        if (existing && !overwrite) {
            throw new FsError('FileExists', `${target} already exists.`);
        }
        await this.mutate(async () => {
            if (!existing) {
                return operation();
            }
            const backup = `${target}.pelican-replaced-${this.now()}`;
            await this.move(target, backup);
            try {
                await operation();
            } catch (error) {
                await this.move(backup, target).catch(() => undefined);
                throw error;
            }
            await this.remove(backup, !existing.isFile && !existing.isSymlink);
        });
    }

    private async route<T>(direct: (files: DirectFiles) => Promise<T>, api: () => Promise<T>): Promise<T> {
        if (this.direct) {
            try {
                return await direct(this.direct);
            } catch (error) {
                if (!(error instanceof NotDirect)) {
                    throw error;
                }
            }
        }
        return api();
    }

    private fetchList(directory: string): Promise<FileEntry[]> {
        return this.route(
            (files) => files.list(directory),
            () => this.api.listFiles(this.uuid, directory),
        );
    }

    private makeDirectory(path: string): Promise<void> {
        return this.route(
            (files) => files.createDirectory(path),
            () => this.api.createDirectory(this.uuid, dirname(path), basename(path)),
        );
    }

    private remove(path: string, folder: boolean): Promise<void> {
        return this.route(
            (files) => files.delete(path, folder),
            () => this.api.deleteFiles(this.uuid, dirname(path), [basename(path)]),
        );
    }

    private move(from: string, to: string): Promise<void> {
        return this.route(
            (files) => files.rename(from, to),
            () => this.api.rename(this.uuid, from, to),
        );
    }

    private send(file: string, content: Uint8Array): Promise<void> {
        return this.route(
            (files) => files.write(file, content),
            () => this.sendThroughPanel(file, content),
        );
    }

    private async sendThroughPanel(file: string, content: Uint8Array): Promise<void> {
        const name = basename(file);
        // Multipart headers cannot carry these characters faithfully.
        const uploadable = !/["\r\n]/.test(name);
        if (content.byteLength <= PANEL_WRITE_LIMIT || !uploadable) {
            try {
                return await this.api.writeFile(this.uuid, file, content);
            } catch (error) {
                if (!(error instanceof ApiError && error.status === 413 && uploadable)) {
                    throw error;
                }
            }
        }
        await this.api.uploadFile(this.uuid, dirname(file), name, content);
    }

    private async mutate<T>(operation: () => Promise<T>): Promise<T> {
        this.clearCache();
        try {
            return await operation();
        } finally {
            this.clearCache();
        }
    }

    private list(directory: string, urgency: Urgency): Promise<FileEntry[]> {
        const cached = this.cache.get(directory);
        if (cached && (cached.at === undefined || this.now() - cached.at < this.cacheMs)) {
            // Remembered in case the request has not reached the queue yet.
            if (cached.at === undefined && urgency === 'now') {
                cached.urgency = 'open';
            }
            cached.ticket?.promote(urgency);
            return cached.entries;
        }
        const item = {} as Listing;
        // The budget applies to the API route alone.
        item.entries = this.route(
            (files) => files.list(directory),
            () => {
                const fetch = () => this.api.listFiles(this.uuid, directory);
                item.ticket = urgency === 'now' ? undefined : this.budget?.run(item.urgency ?? urgency, fetch);
                return item.ticket?.result ?? fetch();
            },
        );
        this.cache.set(directory, item);
        item.entries.then(
            (entries) => {
                item.at = this.now();
                item.names = new Set(entries.map((e) => e.name));
            },
            () => {
                if (this.cache.get(directory) === item) {
                    this.cache.delete(directory);
                }
            },
        );
        return item.entries;
    }

    /** Simultaneous reads of one file share a download. */
    private download(file: string): Promise<Uint8Array> {
        let content = this.downloads.get(file);
        if (!content) {
            const started = this.limited(() => {
                this.downloading(file);
                return this.route(
                    (files) => files.read(file),
                    () => {
                        const fetch = () => this.api.downloadFile(this.uuid, file);
                        return this.budget?.run('open', fetch).result ?? fetch();
                    },
                );
            });
            content = started;
            this.downloads.set(file, started);
            const done = () => {
                if (this.downloads.get(file) === started) {
                    this.downloads.delete(file);
                }
            };
            started.then(done, done);
        }
        return content;
    }

    private async limited<T>(operation: () => Promise<T>): Promise<T> {
        if (this.activeDownloads >= MAX_DOWNLOADS) {
            await new Promise<void>((resolve) => this.queued.push(resolve));
        } else {
            this.activeDownloads++;
        }
        try {
            return await operation();
        } finally {
            const next = this.queued.shift();
            if (next) {
                next();
            } else {
                this.activeDownloads--;
            }
        }
    }

    private keep(file: string, entry: FileEntry, data: Uint8Array): void {
        this.cachedBytes -= this.contents.get(file)?.data.length ?? 0;
        this.contents.delete(file);
        // A size that does not match means the file changed since it was listed.
        if (data.length > MAX_CACHED_FILE || data.length !== entry.size) {
            return;
        }
        this.contents.set(file, { modified: entry.modified, size: entry.size, data });
        this.cachedBytes += data.length;
        for (const [oldest, value] of this.contents) {
            if (this.cachedBytes <= MAX_CACHED_TOTAL) {
                break;
            }
            this.contents.delete(oldest);
            this.cachedBytes -= value.data.length;
        }
    }

    /** There is no stat endpoint, so look the entry up in its parent's listing. */
    private async lookup(path: string, urgency: Urgency = 'now'): Promise<FileEntry | undefined> {
        if (path === '/') {
            return ROOT;
        }
        const directory = dirname(path);
        const parent = await this.lookup(directory, urgency);
        if (!parent || (parent.isFile && !parent.isSymlink)) {
            return undefined;
        }
        const known = this.cache.get(directory);
        if (urgency !== 'now' && known?.names && !known.names.has(basename(path)) && this.now() - known.at! < ABSENT_MS) {
            return undefined;
        }
        return (await this.list(directory, urgency)).find((e) => e.name === basename(path));
    }

    private async require(path: string, urgency: Urgency = 'now'): Promise<FileEntry> {
        const entry = await this.lookup(path, urgency);
        if (!entry) {
            throw new FsError('FileNotFound', `${path} does not exist.`);
        }
        return entry;
    }

    private async requireDirectory(path: string): Promise<void> {
        const entry = await this.require(path);
        if (entry.isFile && !entry.isSymlink) {
            throw new FsError('FileNotADirectory', `${path} is not a directory.`);
        }
    }

    private notRoot(path: string): string {
        if (path === '/') {
            throw new FsError('NoPermissions', 'The server root itself cannot be changed.');
        }
        return path;
    }

    private async wrap<T>(operation: () => Promise<T>): Promise<T> {
        try {
            return await operation();
        } catch (error) {
            if (error instanceof Dropped) {
                throw new FsError('Unavailable', error.message);
            }
            if (error instanceof ApiError) {
                const code = error.status === 401 || error.status === 403 ? 'NoPermissions' : error.status === 404 ? 'FileNotFound' : 'Unavailable';
                throw new FsError(code, error.message);
            }
            throw error;
        }
    }
}
