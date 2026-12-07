import { describe, expect, it, vi } from 'vitest';
import { ApiError, FileEntry, PelicanApi } from '../src/api';
import { FilesApi, ServerFileSystem } from '../src/fsCore';

const entry = (name: string, isFile = true): FileEntry => ({ name, size: 2, isFile, isSymlink: false, created: 0, modified: 0 });

/** A server root with a .vscode folder only when asked for. Every call is a panel request. */
function server(tree: Record<string, FileEntry[]>) {
    const requests: string[] = [];
    const api = {
        listFiles: async (_: string, directory: string) => {
            requests.push(`list ${directory}`);
            const entries = tree[directory];
            if (!entries) {
                throw new ApiError('Not found.', 404);
            }
            return entries;
        },
        downloadFile: async (_: string, file: string) => {
            requests.push(`download ${file}`);
            return new Uint8Array(2);
        },
    } as unknown as FilesApi;
    return { api, requests };
}

const PROBES = [
    '/.vscode',
    '/.vscode/settings.json',
    '/.vscode/tasks.json',
    '/.vscode/launch.json',
    '/.vscode/mcp.json',
    '/.vscode/extensions.json',
    '/.git',
    '/.git/HEAD',
    '/.devcontainer/devcontainer.json',
    '/.github/copilot-instructions.md',
    '/package.json',
    '/tsconfig.json',
    '/node_modules/typescript/package.json',
];

/** What VS Code does with a new folder: lists it, then keeps probing the same paths for half a minute. */
async function openFolder(fs: ServerFileSystem, advance: (ms: number) => void) {
    await fs.readDirectory('/');
    for (let round = 0; round < 7; round++) {
        await Promise.all(
            PROBES.flatMap((path) => [fs.stat(path), fs.readFile(path)]).map((probe) =>
                probe.catch((error: { code?: string }) => {
                    if (error.code !== 'FileNotFound' && error.code !== 'FileIsADirectory') {
                        throw error;
                    }
                }),
            ),
        );
        advance(5001);
    }
}

describe('opening a server folder', () => {
    it('asks the panel once when the probed paths do not exist', async () => {
        const { api, requests } = server({ '/': [entry('server.properties'), entry('plugins', false)] });
        let now = 0;
        await openFolder(new ServerFileSystem(api, 'u', { now: () => now }), (ms) => (now += ms));
        expect(requests).toEqual(['list /']);
    });

    it('reads existing settings once at a time', async () => {
        const { api, requests } = server({ '/': [entry('.vscode', false)], '/.vscode': [entry('settings.json')] });
        const fs = new ServerFileSystem(api, 'u', { now: () => 0 });
        await Promise.all([1, 2, 3, 4].map(() => fs.readFile('/.vscode/settings.json')));
        expect(requests).toEqual(['list /', 'list /.vscode', 'download /.vscode/settings.json']);
    });

    it('notices a new file after a minute', async () => {
        const root = [entry('a')];
        const { api, requests } = server({ '/': root });
        let now = 0;
        const fs = new ServerFileSystem(api, 'u', { now: () => now });
        await expect(fs.stat('/b')).rejects.toMatchObject({ code: 'FileNotFound' });
        root.push(entry('b'));
        now += 61_000;
        await expect(fs.stat('/b')).resolves.toMatchObject({ name: 'b' });
        expect(requests).toHaveLength(2);
    });
});

describe('file contents', () => {
    it('are never fetched by stat or by listing', async () => {
        const { api, requests } = server({ '/': [entry('a'), entry('d', false)], '/d': [entry('b')] });
        const fs = new ServerFileSystem(api, 'u', { now: () => 0 });
        await fs.readDirectory('/');
        await fs.readDirectory('/d');
        await fs.stat('/a');
        await fs.stat('/d/b');
        expect(requests.filter((r) => r.startsWith('download'))).toEqual([]);
    });

    it('are reused until the file changes', async () => {
        const root = [entry('a')];
        const { api, requests } = server({ '/': root });
        let now = 0;
        const read: string[] = [];
        const fs = new ServerFileSystem(api, 'u', { now: () => now, downloading: (path) => read.push(path) });
        await fs.readFile('/a');
        now += 20_000;
        await fs.readFile('/a');
        expect(read).toEqual(['/a']);
        root[0] = { ...entry('a'), modified: 5 };
        now += 20_000;
        await fs.readFile('/a');
        expect(requests.filter((r) => r.startsWith('download'))).toHaveLength(2);
    });

    it('are fetched a few at a time', async () => {
        let running = 0;
        let most = 0;
        const files = Array.from({ length: 20 }, (_, i) => entry(`f${i}`));
        const api = {
            listFiles: async () => files,
            downloadFile: async () => {
                most = Math.max(most, ++running);
                await new Promise((resolve) => setTimeout(resolve, 2));
                running--;
                return new Uint8Array(2);
            },
        } as unknown as FilesApi;
        const fs = new ServerFileSystem(api, 'u');
        await Promise.all(files.map((f) => fs.readFile(`/${f.name}`)));
        expect(most).toBe(4);
    });
});

describe('rate limit', () => {
    const limited = () => Response.json({}, { status: 429, headers: { 'Retry-After': '30' } });
    const account = () => Response.json({ attributes: { username: 'joan' } });

    it('waits and retries instead of failing', async () => {
        const answers = [limited(), limited(), limited(), account()];
        const sleep = vi.fn(async (_ms: number) => {});
        const api = new PelicanApi('https://p.example', 'k', { fetch: async () => answers.shift()!, sleep });
        await expect(api.account()).resolves.toEqual({ username: 'joan' });
        expect(sleep.mock.calls.every(([ms]) => ms > 29_000 && ms <= 30_000)).toBe(true);
        expect(sleep).toHaveBeenCalledTimes(3);
    });

    it('does not spend its retries at once when the panel says to wait 0 seconds', async () => {
        // Seen from a real panel in the last second of its rate limit window.
        const zero = () => Response.json({}, { status: 429, headers: { 'Retry-After': '0' } });
        const answers = [zero(), zero(), zero(), account()];
        const sleep = vi.fn(async (_ms: number) => {});
        const api = new PelicanApi('https://p.example', 'k', { fetch: async () => answers.shift()!, sleep });
        await api.account();
        expect(sleep.mock.calls.map(([ms]) => Math.round(ms / 1000))).toEqual([1, 1, 2]);
    });

    it('holds back other requests, and drops background ones', async () => {
        const sleep = vi.fn(async (_ms: number) => {});
        const fetch = vi.fn(async () => limited());
        const api = new PelicanApi('https://p.example', 'k', { fetch, sleep });
        await expect(api.serverState('u')).rejects.toMatchObject({ status: 429 });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(api.busy).toBe(true);
        fetch.mockImplementation(async () => account());
        await api.account();
        expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('is busy when little of the limit is left', async () => {
        const headers = { 'X-RateLimit-Limit': '256', 'X-RateLimit-Remaining': '10' };
        const api = new PelicanApi('https://p.example', 'k', { fetch: async () => Response.json({ attributes: {} }, { headers }) });
        await api.account();
        expect(api.busy).toBe(true);
    });

    it('runs only a few requests at once', async () => {
        let running = 0;
        let most = 0;
        const api = new PelicanApi('https://p.example', 'k', {
            fetch: async () => {
                most = Math.max(most, ++running);
                await new Promise((resolve) => setTimeout(resolve, 5));
                running--;
                return account();
            },
        });
        await Promise.all(Array.from({ length: 20 }, () => api.account()));
        expect(most).toBe(4);
    });
});
