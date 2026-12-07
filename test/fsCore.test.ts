import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError, FileEntry } from '../src/api';
import { FilesApi, normalizePath, PANEL_WRITE_LIMIT, ServerFileSystem } from '../src/fsCore';

/** In-memory stand-in with the semantics of the Wings endpoints. */
class FakeApi implements FilesApi {
    files = new Map<string, Uint8Array | null>(); // null is a directory
    log: string[] = [];
    fail: Record<string, ApiError> = {};

    private call(name: string, detail: string) {
        this.log.push(`${name} ${detail}`);
        const error = this.fail[name];
        if (error) {
            throw error;
        }
    }
    private full = (root: string, name: string) => normalizePath(`${root}/${name}`);

    async listFiles(_: string, directory: string): Promise<FileEntry[]> {
        this.call('list', directory);
        const prefix = directory === '/' ? '/' : `${directory}/`;
        return [...this.files]
            .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
            .map(([p, data]) => ({ name: p.slice(prefix.length), size: data?.length ?? 0, isFile: data !== null, isSymlink: false, created: 0, modified: 0 }));
    }
    async downloadFile(_: string, file: string) {
        this.call('download', file);
        return this.files.get(file)!;
    }
    async writeFile(_: string, file: string, content: Uint8Array) {
        this.call('write', file);
        this.files.set(file, content);
    }
    async uploadFile(_: string, directory: string, name: string, content: Uint8Array) {
        this.call('upload', this.full(directory, name));
        this.files.set(this.full(directory, name), content);
    }
    async createDirectory(_: string, root: string, name: string) {
        this.call('mkdir', this.full(root, name));
        this.files.set(this.full(root, name), null);
    }
    async deleteFiles(_: string, root: string, names: string[]) {
        this.call('delete', names.map((n) => this.full(root, n)).join());
        for (const name of names) {
            const target = this.full(root, name);
            for (const path of [...this.files.keys()]) {
                if (path === target || path.startsWith(`${target}/`)) {
                    this.files.delete(path);
                }
            }
        }
    }
    async rename(_: string, from: string, to: string) {
        this.call('rename', `${from} ${to}`);
        if (this.files.has(to)) {
            throw new ApiError('exists', 500);
        }
        for (const [path, data] of [...this.files]) {
            if (path === from || path.startsWith(`${from}/`)) {
                this.files.delete(path);
                this.files.set(to + path.slice(from.length), data);
            }
        }
    }
    async copyFile(_: string, location: string) {
        this.call('copy', location);
        this.files.set(`${location} copy`, this.files.get(location)!);
    }
}

const bytes = (text: string) => new TextEncoder().encode(text);

let api: FakeApi;
let time: number;
let fs: ServerFileSystem;

beforeEach(() => {
    api = new FakeApi();
    api.files.set('/dir', null);
    api.files.set('/dir/a.txt', bytes('a'));
    api.files.set('/b.txt', bytes('b'));
    time = 1000;
    fs = new ServerFileSystem(api, 'uuid', { now: () => time, cacheMs: 100 });
});

const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (e: { code: string }) => e.code);
const lists = () => api.log.filter((l) => l.startsWith('list'));

describe('ServerFileSystem', () => {
    it('stats through cached parent listings', async () => {
        expect((await fs.stat('/dir/a.txt')).size).toBe(1);
        await fs.stat('/dir/a.txt');
        expect(lists()).toEqual(['list /', 'list /dir']);
        time += 200;
        await fs.stat('/dir');
        expect(lists()).toHaveLength(3);
    });

    it('does not list directories that do not exist', async () => {
        expect(await code(fs.stat('/.vscode/settings.json'))).toBe('FileNotFound');
        expect(lists()).toEqual(['list /']);
    });

    it('rejects paths that leave the server', async () => {
        expect(await code(fs.stat('/../etc'))).toBe('NoPermissions');
    });

    it('honours create and overwrite flags, and invalidates on write', async () => {
        expect(await code(fs.writeFile('/new', bytes('1'), { create: false, overwrite: true }))).toBe('FileNotFound');
        expect(await code(fs.writeFile('/b.txt', bytes('1'), { create: true, overwrite: false }))).toBe('FileExists');
        expect(await code(fs.writeFile('/no/x', bytes('1'), { create: true, overwrite: true }))).toBe('FileNotFound');
        expect(await fs.writeFile('/new', bytes('123'), { create: true, overwrite: true })).toEqual({ created: true });
        expect((await fs.stat('/new')).size).toBe(3);
        expect(new TextDecoder().decode(await fs.readFile('/new'))).toBe('123');
    });

    it('uploads large files, and falls back to upload on 413', async () => {
        await fs.writeFile('/big', new Uint8Array(PANEL_WRITE_LIMIT + 1), { create: true, overwrite: true });
        api.fail.write = new ApiError('too big', 413);
        await fs.writeFile('/small', bytes('x'), { create: true, overwrite: true });
        expect(api.log.filter((l) => l.startsWith('upload'))).toEqual(['upload /big', 'upload /small']);
    });

    it('creates and deletes directories', async () => {
        expect(await code(fs.createDirectory('/dir'))).toBe('FileExists');
        await fs.createDirectory('/dir/sub');
        expect(await code(fs.delete('/dir', { recursive: false }))).toBe('NoPermissions');
        await fs.delete('/dir', { recursive: true });
        expect([...api.files.keys()]).toEqual(['/b.txt']);
        expect(await code(fs.delete('/', { recursive: true }))).toBe('NoPermissions');
    });

    it('renames, protecting existing targets', async () => {
        expect(await code(fs.rename('/b.txt', '/dir/a.txt', { overwrite: false }))).toBe('FileExists');
        await fs.rename('/b.txt', '/dir/a.txt', { overwrite: true });
        expect([...api.files.keys()].sort()).toEqual(['/dir', '/dir/a.txt']);
    });

    it('restores the target when an overwriting rename fails', async () => {
        const original = api.rename.bind(api);
        api.rename = async (u, from, to) => {
            if (from === '/b.txt') {
                throw new ApiError('boom', 500);
            }
            return original(u, from, to);
        };
        expect(await code(fs.rename('/b.txt', '/dir/a.txt', { overwrite: true }))).toBe('Unavailable');
        expect(api.files.get('/dir/a.txt')).toEqual(bytes('a'));
    });

    it('copies files and directories on the server', async () => {
        await fs.copy('/b.txt', '/dir/c.txt', { overwrite: false });
        await fs.copy('/dir', '/dir2', { overwrite: false });
        expect([...api.files.keys()].sort()).toEqual(['/b.txt', '/dir', '/dir/a.txt', '/dir/c.txt', '/dir2', '/dir2/a.txt', '/dir2/c.txt']);
        expect(api.log.some((l) => l.startsWith('download'))).toBe(false);
        expect(await code(fs.copy('/dir', '/dir/inner', { overwrite: false }))).toBe('NoPermissions');
    });

    it('maps API errors and does not cache failures', async () => {
        api.fail.list = new ApiError('Permission denied.', 403);
        expect(await code(fs.stat('/b.txt'))).toBe('NoPermissions');
        delete api.fail.list;
        expect(await code(fs.stat('/b.txt'))).toBe('ok');
    });
});
