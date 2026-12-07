import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as localJoin } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError, PelicanApi } from '../src/api';
import { basename, dirname, join } from '../src/fsCore';
import { Cancelled, downloadToComputer, extract, freeName, ServerSide, transfer, TransferApi, uploadFromComputer } from '../src/transfer';

/** One server in memory. Archives are JSON of the paths they hold. */
class Fake implements TransferApi {
    files = new Map<string, string | null>(); // null is a directory
    log: string[] = [];
    fail: Partial<Record<string, ApiError>> = {};
    truncate = false;

    constructor(content: Record<string, string | null> = {}) {
        Object.entries(content).forEach(([path, data]) => this.files.set(path, data));
    }

    private call(name: string, detail: string) {
        this.log.push(`${name} ${detail}`);
        const error = this.fail[name];
        if (error) {
            throw error;
        }
    }
    private under(path: string) {
        return [...this.files].filter(([p]) => p === path || p.startsWith(`${path}/`));
    }
    async listFiles(_: string, directory: string) {
        this.call('list', directory);
        return [...this.files]
            .filter(([p]) => dirname(p) === directory)
            .map(([p, data]) => ({ name: basename(p), size: data?.length ?? 0, isFile: data !== null, isSymlink: false, created: 0, modified: 0 }));
    }
    async createDirectory(_: string, root: string, name: string) {
        this.call('mkdir', join(root, name));
        this.files.set(join(root, name), null);
    }
    async deleteFiles(_: string, root: string, names: string[]) {
        this.call('delete', names.map((n) => join(root, n)).join());
        names.forEach((n) => this.under(join(root, n)).forEach(([p]) => this.files.delete(p)));
    }
    async rename(_: string, from: string, to: string) {
        this.call('rename', `${from} ${to}`);
        if (this.files.has(to)) {
            throw new ApiError('exists', 500);
        }
        for (const [path, data] of this.under(from)) {
            this.files.delete(path);
            this.files.set(to + path.slice(from.length), data);
        }
    }
    async compress(_: string, root: string, names: string[], name: string) {
        this.call('compress', join(root, names.join()));
        const held = names.flatMap((n) => this.under(join(root, n))).map(([p, data]) => [p.slice(root === '/' ? 1 : root.length + 1), data]);
        this.files.set(join(root, `${name}.tar.gz`), JSON.stringify(held));
        return `${name}.tar.gz`;
    }
    async decompress(_: string, root: string, file: string) {
        this.call('decompress', join(root, file));
        for (const [path, data] of JSON.parse(this.files.get(join(root, file))!) as [string, string | null][]) {
            this.files.set(join(root, path), data);
        }
    }
    async downloadTo(_: string, file: string, local: string) {
        this.call('download', file);
        await writeFile(local, this.files.get(file)!);
    }
    async uploadFrom(_: string, directory: string, name: string, content: Blob) {
        this.call('upload', join(directory, name));
        const text = await content.text();
        this.files.set(join(directory, name), this.truncate ? text.slice(1) : text);
    }

    snapshot() {
        return Object.fromEntries([...this.files].sort());
    }
}

const side = (api: Fake, name: string): ServerSide => ({ api, uuid: name, name });
const world = { '/world': null, '/world/level.dat': 'level', '/world/region': null, '/world/region/r.0': 'chunks' };

function two(from: Record<string, string | null> = world, to: Record<string, string | null> = {}) {
    const a = new Fake(from);
    const b = new Fake(to);
    const request = { from: side(a, 'A'), source: '/world', to: side(b, 'B'), target: '/world', move: false, replace: false };
    return { a, b, request };
}

describe('transfer between servers', () => {
    it('copies a folder as one archive and leaves no temporary files', async () => {
        const { a, b, request } = two();
        await transfer(request);
        expect(b.snapshot()).toEqual(world);
        expect(a.snapshot()).toEqual(world);
        expect([...a.log, ...b.log].filter((l) => /^(download|upload|compress|decompress) /.test(l))).toHaveLength(4);
    });

    it('copies a single file without archiving, under a new name if asked', async () => {
        const { a, b, request } = two({ '/a.jar': 'binary' }, { '/plugins': null });
        await transfer({ ...request, source: '/a.jar', target: '/plugins/b.jar' });
        expect(b.snapshot()).toEqual({ '/plugins': null, '/plugins/b.jar': 'binary' });
        expect(a.log.some((l) => l.startsWith('compress'))).toBe(false);
    });

    it('never overwrites unless told to', async () => {
        const { b, request } = two(world, { '/world': null, '/world/old': 'x' });
        await expect(transfer(request)).rejects.toThrow('already exists');
        expect(b.snapshot()).toEqual({ '/world': null, '/world/old': 'x' });
        await transfer({ ...request, replace: true });
        expect(b.snapshot()).toEqual(world);
    });

    it('deletes the source of a move only after checking the target', async () => {
        const moved = two();
        await transfer({ ...moved.request, move: true });
        expect(moved.a.snapshot()).toEqual({});
        expect(moved.b.snapshot()).toEqual(world);

        const broken = two({ '/a': 'data' });
        broken.b.truncate = true;
        await expect(transfer({ ...broken.request, source: '/a', target: '/a', move: true })).rejects.toThrow('incomplete');
        expect(broken.a.snapshot()).toEqual({ '/a': 'data' });
        expect(broken.b.snapshot()).toEqual({});
    });

    it('verifies a move with one listing per folder on each side, however many files', async () => {
        const many: Record<string, string | null> = { '/world': null };
        for (let i = 0; i < 50; i++) {
            many[`/world/f${i}`] = 'x';
        }
        const { a, b, request } = two(many);
        await transfer({ ...request, move: true });
        expect([...a.log, ...b.log].filter((l) => l.startsWith('list')).length).toBeLessThan(8);
    });

    it('keeps the source when something is missing after extraction', async () => {
        const { a, b, request } = two();
        const decompress = b.decompress.bind(b);
        b.decompress = async (uuid, root, file) => {
            await decompress(uuid, root, file);
            b.files.delete(join(root, 'world/region/r.0'));
        };
        await expect(transfer({ ...request, move: true })).rejects.toThrow('nothing was moved');
        expect(a.snapshot()).toEqual(world);
        expect(b.snapshot()).toEqual({});
    });

    it.each(['compress', 'download', 'upload', 'decompress'])('cleans up when %s fails', async (step) => {
        const { a, b, request } = two();
        (step === 'compress' || step === 'download' ? a : b).fail[step] = new ApiError('boom', 500);
        await expect(transfer({ ...request, move: true })).rejects.toThrow('boom');
        expect(a.snapshot()).toEqual(world);
        expect(b.snapshot()).toEqual({});
    });

    it.each(['Compressing', 'Transferring', 'Uploading to B', 'Verifying'])('cleans up when cancelled at "%s"', async (at) => {
        const { a, b, request } = two();
        const abort = new AbortController();
        const progress = (text: string) => text === at && abort.abort();
        await expect(transfer({ ...request, move: true }, { signal: abort.signal, progress })).rejects.toBeInstanceOf(Cancelled);
        expect(a.snapshot()).toEqual(world);
        expect(b.snapshot()).toEqual({});
    });

    it('goes file by file without the archive permission, and names other missing permissions', async () => {
        const { a, b, request } = two();
        a.fail.compress = new ApiError('Permission denied.', 403);
        await transfer(request);
        expect(b.snapshot()).toEqual(world);

        const denied = two();
        denied.b.fail.mkdir = new ApiError('Permission denied.', 403);
        await expect(transfer(denied.request)).rejects.toThrow('permission to create files on B');
    });

    it('works inside one server and refuses a folder into itself', async () => {
        const { a, request } = two();
        const same = { ...request, to: request.from };
        await expect(transfer({ ...same, target: '/world/copy' })).rejects.toThrow('into itself');
        await transfer({ ...same, target: '/backup' });
        expect(a.files.get('/backup/region/r.0')).toBe('chunks');
        expect(a.log.some((l) => l.startsWith('download'))).toBe(false);
        expect([...a.files.keys()].filter((p) => p.includes('pelican'))).toEqual([]);
    });
});

describe('cancel during a node transfer', () => {
    it.each(['download', 'upload'])('is reported as cancelled, not as an unreachable node (%s)', async (step) => {
        const { a, b, request } = two();
        const abort = new AbortController();
        const aborted = async () => {
            abort.abort();
            throw new ApiError('Could not reach the node (AbortError).', 0);
        };
        if (step === 'download') {
            a.downloadTo = aborted;
        } else {
            b.uploadFrom = aborted;
        }
        await expect(transfer(request, { signal: abort.signal })).rejects.toBeInstanceOf(Cancelled);
        expect(b.snapshot()).toEqual({});
    });
});

describe('extract', () => {
    const archive = JSON.stringify([['config', null], ['config/a.yml', 'new'], ['config/b.yml', 'b'], ['readme', 'r']]);
    const start = { '/x.zip': archive, '/config': null, '/config/a.yml': 'old' };

    it('merges folders and asks about existing files', async () => {
        const keep = new Fake(start);
        const asked: string[][] = [];
        await extract(side(keep, 'A'), '/x.zip', async (conflicts) => (asked.push(conflicts), 'keep'));
        expect(asked).toEqual([['/config/a.yml']]);
        expect(keep.snapshot()).toEqual({ ...start, '/config/a copy.yml': 'new', '/config/b.yml': 'b', '/readme': 'r' });

        const replace = new Fake(start);
        await extract(side(replace, 'A'), '/x.zip', async () => 'replace');
        expect(replace.snapshot()).toEqual({ ...start, '/config/a.yml': 'new', '/config/b.yml': 'b', '/readme': 'r' });
    });

    it('changes nothing when declined or failing', async () => {
        const declined = new Fake(start);
        await expect(extract(side(declined, 'A'), '/x.zip', async () => undefined)).rejects.toBeInstanceOf(Cancelled);
        expect(declined.snapshot()).toEqual(start);

        const failing = new Fake(start);
        failing.fail.decompress = new ApiError('disk full', 500);
        await expect(extract(side(failing, 'A'), '/x.zip', async () => 'replace')).rejects.toThrow('disk full');
        expect(failing.snapshot()).toEqual(start);
    });
});

describe('download to computer', () => {
    it('saves a folder as an archive and removes the one on the server', async () => {
        const directory = await mkdtemp(localJoin(tmpdir(), 'pelican-test-'));
        const api = new Fake(world);
        await downloadToComputer(side(api, 'A'), '/world', localJoin(directory, 'world.tar.gz'));
        expect(await readFile(localJoin(directory, 'world.tar.gz'), 'utf8')).toContain('level.dat');
        expect(api.snapshot()).toEqual(world);
        await rm(directory, { recursive: true });
    });
});

describe('names', () => {
    it('finds a free one next to a taken one', () => {
        expect(freeName('a.yml', new Set())).toBe('a.yml');
        expect(freeName('a.yml', new Set(['a.yml', 'a copy.yml']))).toBe('a copy 2.yml');
        expect(freeName('b.tar.gz', new Set(['b.tar.gz']))).toBe('b copy.tar.gz');
        expect(freeName('.env', new Set(['.env']))).toBe('.env copy');
    });
});

describe('API calls used by transfers', () => {
    it('compresses, extracts and streams to and from disk', async () => {
        const calls: [string, RequestInit][] = [];
        const api = new PelicanApi('https://p.example', 'k', {
            fetch: async (input, init) => {
                const url = String(input);
                calls.push([url, init!]);
                if (url.includes('/files/compress')) {
                    return Response.json({ attributes: { name: 'x.tar.gz' } });
                }
                if (url.includes('/files/download') || url.includes('/files/upload')) {
                    return Response.json({ attributes: { url: 'https://node.example/transfer?token=t' } });
                }
                return new Response(url.startsWith('https://node') ? 'bytes' : null);
            },
        });
        await expect(api.compress('u', '/', ['a'], 'x')).resolves.toBe('x.tar.gz');
        await api.decompress('u', '/d', 'x.tar.gz');
        const directory = await mkdtemp(localJoin(tmpdir(), 'pelican-test-'));
        await api.downloadTo('u', '/a', localJoin(directory, 'a'));
        expect(readFileSync(localJoin(directory, 'a'), 'utf8')).toBe('bytes');
        await api.uploadFrom('u', '/d', 'a', new Blob(['bytes']));
        expect(calls.at(-1)![0]).toContain('directory=%2Fd');
        expect(JSON.parse(calls[1]![1].body as string)).toEqual({ root: '/d', file: 'x.tar.gz' });
        await rm(directory, { recursive: true });
    });
});

describe('menus', () => {
    it('offers the file actions on server files', () => {
        const { menus } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).contributes;
        const commands = menus['pelican.server'].map((e: { command: string }) => e.command.slice(8));
        expect(commands).toEqual(expect.arrayContaining(['copyTo', 'moveTo', 'compress', 'extract', 'download', 'upload', 'copyPath']));
    });
});

describe('local files', () => {
    it('keep the old local file when a download fails', async () => {
        const directory = await mkdtemp(localJoin(tmpdir(), 'pelican-test-'));
        const destination = localJoin(directory, 'a');
        await writeFile(destination, 'mine');
        const api = new Fake({ '/a': 'theirs' });
        api.fail.download = new ApiError('boom', 500);
        await expect(downloadToComputer(side(api, 'A'), '/a', destination)).rejects.toThrow('boom');
        expect(await readFile(destination, 'utf8')).toBe('mine');
        await rm(directory, { recursive: true });
    });

    it('keep the old server file when an upload fails, and replace it when it works', async () => {
        const directory = await mkdtemp(localJoin(tmpdir(), 'pelican-test-'));
        const local = localJoin(directory, 'a');
        await writeFile(local, 'new');
        const api = new Fake({ '/a': 'old' });
        api.fail.upload = new ApiError('boom', 500);
        await expect(uploadFromComputer(side(api, 'A'), local, '/a', true)).rejects.toThrow('boom');
        expect(api.snapshot()).toEqual({ '/a': 'old' });
        delete api.fail.upload;
        await expect(uploadFromComputer(side(api, 'A'), local, '/a', false)).rejects.toThrow('already exists');
        await uploadFromComputer(side(api, 'A'), local, '/a', true);
        expect(api.snapshot()).toEqual({ '/a': 'new' });
        await rm(directory, { recursive: true });
    });
});
