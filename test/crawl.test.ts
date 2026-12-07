import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileEntry } from '../src/api';
import { ListingBudget } from '../src/crawl';
import { FilesApi, ServerFileSystem } from '../src/fsCore';

const entry = (name: string, isFile = false): FileEntry => ({ name, size: 2, isFile, isSymlink: false, created: 0, modified: 0 });
const SKIP = ['libraries', 'cache', '.cache', '.paper', 'versions', 'node_modules'];

/** A Paper server: a few folders a person uses, and a deep tree of libraries. */
function paper(top = 'libraries') {
    const tree = new Map<string, FileEntry[]>([
        ['/', [entry(top), entry('config'), entry('plugins'), entry('server.properties', true)]],
        ['/config', [entry('paper-global.yml', true)]],
        ['/plugins', [entry('Essentials')]],
        ['/plugins/Essentials', [entry('config.yml', true)]],
        [`/${top}`, Array.from({ length: 10 }, (_, i) => entry(`g${i}`))],
    ]);
    for (let i = 0; i < 10; i++) {
        tree.set(`/${top}/g${i}`, Array.from({ length: 30 }, (_, j) => entry(`a${j}`)));
        for (let j = 0; j < 30; j++) {
            tree.set(`/${top}/g${i}/a${j}`, [entry('x.jar', true)]);
        }
    }
    return tree;
}

function setup(tree = paper(), busy = () => false) {
    const requests: string[] = [];
    const api = {
        listFiles: async (_: string, directory: string) => {
            requests.push(`list ${directory}`);
            return tree.get(directory) ?? [];
        },
        downloadFile: async (_: string, file: string) => {
            requests.push(`download ${file}`);
            return new Uint8Array(2);
        },
        writeFile: async (_: string, file: string) => {
            requests.push(`write ${file}`);
        },
    } as unknown as FilesApi;
    const crawls: { samples: string[]; count: number; ms: number }[] = [];
    const budget = new ListingBudget({ busy });
    const fs = new ServerFileSystem(api, 'u', { budget, skip: () => SKIP, crawl: (c) => crawls.push(c) });
    return { fs, requests, crawls };
}

/** Walks everything it can, a whole level at once. */
async function crawl(fs: ServerFileSystem, directory = '/'): Promise<void> {
    const entries = await fs.readDirectory(directory).catch(() => []);
    await Promise.all(entries.filter((e) => !e.isFile).map((e) => crawl(fs, `${directory === '/' ? '' : directory}/${e.name}`)));
}

/** How long, in fake time, until the promise settles. */
async function timeTo(promise: Promise<unknown>): Promise<number> {
    const start = Date.now();
    let done: number | undefined;
    const settled = () => (done = Date.now() - start);
    promise.then(settled, settled);
    for (let i = 0; done === undefined && i < 1200; i++) {
        await vi.advanceTimersByTimeAsync(100);
    }
    await promise;
    return done!;
}

beforeEach(() => {
    vi.useFakeTimers();
});
afterEach(() => {
    vi.useRealTimers();
});

describe('a crawler walking the workspace', () => {
    it('costs a small part of the rate limit and stays out of heavy folders', async () => {
        const t = setup();
        void crawl(t.fs);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.requests.length).toBeLessThanOrEqual(40);
        expect(t.crawls).toHaveLength(1);
        expect(t.crawls[0]!.samples[0]).toContain('/libraries');
    });

    it('is capped well under the limit even where nothing is skipped', async () => {
        const t = setup(paper('data'));
        void crawl(t.fs);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.requests.length).toBeLessThanOrEqual(90);
    });

    it('slows further while the panel reports little left', async () => {
        const t = setup(paper('data'), () => true);
        void crawl(t.fs);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.requests.length).toBeLessThanOrEqual(15);
    });

    it('does not make the person wait: newest first, opens and saves ahead', async () => {
        const t = setup(paper('data'));
        void crawl(t.fs);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await timeTo(t.fs.readDirectory('/plugins/Essentials'))).toBeLessThanOrEqual(2_000);
        expect(await timeTo(t.fs.readFile('/server.properties'))).toBeLessThanOrEqual(200);
        expect(await timeTo(t.fs.writeFile('/config/paper-global.yml', new Uint8Array(1), { create: true, overwrite: true }))).toBeLessThanOrEqual(200);
    });

    it('lets the person open a skipped folder by asking again', async () => {
        const tree = paper();
        const t = setup(tree);
        void crawl(t.fs);
        await vi.advanceTimersByTimeAsync(20_000);
        // A skipped folder the crawler never came across.
        tree.set('/config', [entry('cache')]);
        tree.set('/config/cache', [entry('x.jar', true)]);
        await timeTo(t.fs.readDirectory('/config'));
        const before = t.requests.length;
        await expect(t.fs.readDirectory('/config/cache')).rejects.toThrow('Expand it again');
        expect(t.requests.length).toBe(before);
        await vi.advanceTimersByTimeAsync(2_000);
        const again = t.fs.readDirectory('/config/cache');
        await timeTo(again);
        expect((await again).map((e) => e.name)).toEqual(['x.jar']);
    });
});

describe('a scanner that stops at the first error, like VS Code\'s JS/TS Chat Features', () => {
    it('ends after the first refused folder, on the SFTP route too', async () => {
        const tree = paper();
        const listed: string[] = [];
        const direct = { available: async () => true, list: async (path: string) => (listed.push(path), tree.get(path) ?? []) };
        const fs = new ServerFileSystem({} as FilesApi, 'u', { direct: direct as never, budget: new ListingBudget(), skip: () => SKIP });
        const walk = async (directory: string): Promise<void> => {
            for (const e of await fs.readDirectory(directory)) {
                if (!e.isFile) {
                    await walk(`${directory === '/' ? '' : directory}/${e.name}`);
                }
            }
        };
        await expect(walk('/')).rejects.toMatchObject({ code: 'Unavailable' });
        expect(listed.length).toBeLessThanOrEqual(24);
    });
});

describe('browsing by hand', () => {
    it('opens heavy folders at once and is not taken for a crawl', async () => {
        const t = setup();
        for (const path of ['/', '/libraries', '/libraries/g0', '/libraries/g0/a0', '/plugins']) {
            expect(await timeTo(t.fs.readDirectory(path))).toBeLessThanOrEqual(100);
            await vi.advanceTimersByTimeAsync(2_000);
        }
        expect(t.crawls).toEqual([]);
    });

    it('forgets a crawl after a quiet while', async () => {
        const t = setup();
        void crawl(t.fs);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await timeTo(t.fs.readDirectory('/libraries/g1/a1'))).toBeLessThanOrEqual(100);
    });
});
