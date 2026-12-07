// File system logic, independent of the VS Code API so it can be tested.
// Paths are absolute inside one server, for example "/plugins/config.yml".
import { ApiError, FileEntry, PelicanApi } from './api';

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

export interface FsOptions {
    cacheMs?: number;
    now?: () => number;
}

/** Matches the panel's default edit limit; larger files are uploaded to the node. */
export const PANEL_WRITE_LIMIT = 4 * 1024 * 1024;
/** VS Code holds whole files in memory, so refuse very large ones. */
export const MAX_READ_SIZE = 100 * 1024 * 1024;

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

export class ServerFileSystem {
    private readonly cache = new Map<string, { expires: number; entries: Promise<FileEntry[]> }>();
    private copyQueue: Promise<unknown> = Promise.resolve();
    private readonly cacheMs: number;
    private readonly now: () => number;

    constructor(
        private readonly api: FilesApi,
        private readonly uuid: string,
        options: FsOptions = {},
    ) {
        this.cacheMs = options.cacheMs ?? 5000;
        this.now = options.now ?? Date.now;
    }

    clearCache(): void {
        this.cache.clear();
    }

    async stat(path: string): Promise<FileEntry> {
        return this.wrap(() => this.require(normalizePath(path)));
    }

    async readDirectory(path: string): Promise<FileEntry[]> {
        return this.wrap(async () => {
            const directory = normalizePath(path);
            const entry = await this.require(directory);
            // A symlink may point at a directory; let the node decide.
            if (entry.isFile && !entry.isSymlink) {
                throw new FsError('FileNotADirectory', `${directory} is not a directory.`);
            }
            return this.list(directory);
        });
    }

    async readFile(path: string): Promise<Uint8Array> {
        return this.wrap(async () => {
            const file = normalizePath(path);
            const entry = await this.require(file);
            if (!entry.isFile) {
                throw new FsError('FileIsADirectory', `${file} is a directory.`);
            }
            if (entry.size > MAX_READ_SIZE) {
                throw new FsError('Unavailable', `${file} is larger than 100 MiB. Use SFTP for this file.`);
            }
            return this.api.downloadFile(this.uuid, file);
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
            await this.mutate(() => this.api.createDirectory(this.uuid, dirname(directory), basename(directory)));
        });
    }

    async delete(path: string, options: { recursive: boolean }): Promise<void> {
        return this.wrap(async () => {
            const target = this.notRoot(normalizePath(path));
            const entry = await this.require(target);
            if (!entry.isFile && !options.recursive && (await this.list(target)).length > 0) {
                throw new FsError('NoPermissions', `${target} is not empty.`);
            }
            await this.mutate(() => this.api.deleteFiles(this.uuid, dirname(target), [basename(target)]));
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
            await this.replace(target, options.overwrite, () => this.api.rename(this.uuid, source, target));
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
            await this.api.createDirectory(this.uuid, dirname(target), basename(target));
            for (const child of await this.api.listFiles(this.uuid, source)) {
                await this.copyEntry(child, join(source, child.name), join(target, child.name));
            }
            return;
        }
        const parent = dirname(source);
        const before = new Set((await this.api.listFiles(this.uuid, parent)).map((e) => e.name));
        await this.api.copyFile(this.uuid, source);
        const added = (await this.api.listFiles(this.uuid, parent)).filter((e) => !before.has(e.name));
        const [copy] = added;
        if (!copy || added.length > 1) {
            throw new FsError('Unavailable', `Copied ${source}, but could not identify the new file. Rename it by hand.`);
        }
        await this.api.rename(this.uuid, join(parent, copy.name), target);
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
            await this.api.rename(this.uuid, target, backup);
            try {
                await operation();
            } catch (error) {
                await this.api.rename(this.uuid, backup, target).catch(() => undefined);
                throw error;
            }
            await this.api.deleteFiles(this.uuid, dirname(backup), [basename(backup)]);
        });
    }

    private async send(file: string, content: Uint8Array): Promise<void> {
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

    private list(directory: string): Promise<FileEntry[]> {
        const cached = this.cache.get(directory);
        if (cached && cached.expires > this.now()) {
            return cached.entries;
        }
        const entries = this.api.listFiles(this.uuid, directory);
        const item = { expires: this.now() + this.cacheMs, entries };
        this.cache.set(directory, item);
        entries.catch(() => {
            if (this.cache.get(directory) === item) {
                this.cache.delete(directory);
            }
        });
        return entries;
    }

    /** There is no stat endpoint, so look the entry up in its parent's listing. */
    private async lookup(path: string): Promise<FileEntry | undefined> {
        if (path === '/') {
            return ROOT;
        }
        const parent = await this.lookup(dirname(path));
        if (!parent || (parent.isFile && !parent.isSymlink)) {
            return undefined;
        }
        return (await this.list(dirname(path))).find((e) => e.name === basename(path));
    }

    private async require(path: string): Promise<FileEntry> {
        const entry = await this.lookup(path);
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
            if (error instanceof ApiError) {
                const code = error.status === 401 || error.status === 403 ? 'NoPermissions' : error.status === 404 ? 'FileNotFound' : 'Unavailable';
                throw new FsError(code, error.message);
            }
            throw error;
        }
    }
}
