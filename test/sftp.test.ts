import { describe, expect, it, vi } from 'vitest';
import { ApiError, FileEntry } from '../src/api';
import { ListingBudget } from '../src/crawl';
import { DirectFiles, FilesApi, NotDirect, ServerFileSystem } from '../src/fsCore';
import { AccessDeps, KeyApi, SftpAccess } from '../src/sftp/access';
import { generateKey, SftpSession } from '../src/sftp/session';

const entry = (name: string, isFile = true): FileEntry => ({ name, size: 2, isFile, isSymlink: false, created: 0, modified: 0 });

function files(direct: Partial<DirectFiles>) {
    const api: string[] = [];
    const record =
        (name: string, value?: unknown) =>
        async (...args: unknown[]) => {
            api.push(`${name} ${args[1]}`);
            return value;
        };
    const panel = {
        listFiles: record('list', [entry('a.txt'), entry('dir', false)]),
        downloadFile: record('download', new Uint8Array(2)),
        writeFile: record('write'),
        createDirectory: record('mkdir'),
        deleteFiles: record('delete'),
        rename: record('rename'),
    } as unknown as FilesApi;
    const used: string[] = [];
    const route: DirectFiles = {
        available: async () => true,
        list: async (path) => (used.push(`list ${path}`), [entry('a.txt'), entry('dir', false)]),
        read: async (path) => (used.push(`read ${path}`), new Uint8Array(2)),
        write: async (path) => void used.push(`write ${path}`),
        createDirectory: async (path) => void used.push(`mkdir ${path}`),
        delete: async (path, folder) => void used.push(`delete ${path} ${folder}`),
        rename: async (from, to) => void used.push(`rename ${from} ${to}`),
        ...direct,
    };
    return { fs: new ServerFileSystem(panel, 'u', { direct: route, budget: new ListingBudget() }), api, used };
}

describe('files over SFTP', () => {
    it('uses no panel requests for browsing and changes', async () => {
        const t = files({});
        await t.fs.readDirectory('/');
        await t.fs.readFile('/a.txt');
        await t.fs.writeFile('/a.txt', new Uint8Array(1), { create: true, overwrite: true });
        await t.fs.createDirectory('/new');
        await t.fs.rename('/a.txt', '/b.txt', { overwrite: false });
        await t.fs.delete('/dir', { recursive: true });
        expect(t.api).toEqual([]);
        expect(t.used).toContain('delete /dir true');
        expect(t.used).toContain('rename /a.txt /b.txt');
    });

    it('falls back to the panel when SFTP cannot do it', async () => {
        const fail = async () => {
            throw new NotDirect('down');
        };
        const t = files({ available: async () => false, list: fail, read: fail, write: fail });
        await t.fs.readFile('/a.txt');
        await t.fs.writeFile('/a.txt', new Uint8Array(1), { create: true, overwrite: true });
        expect(t.api).toEqual(['list /', 'download /a.txt', 'write /a.txt']);
    });

    it('reports a refusal as such, without asking the panel', async () => {
        const t = files({
            write: async () => {
                throw new ApiError('Permission denied.', 403);
            },
        });
        await expect(t.fs.writeFile('/a.txt', new Uint8Array(1), { create: true, overwrite: true })).rejects.toMatchObject({ code: 'NoPermissions' });
        expect(t.api).toEqual([]);
    });

    it('does not overwrite silently', async () => {
        const t = files({});
        await expect(t.fs.writeFile('/a.txt', new Uint8Array(1), { create: true, overwrite: false })).rejects.toMatchObject({ code: 'FileExists' });
        expect(t.used.filter((u) => u.startsWith('write'))).toEqual([]);
    });
});

function access(answer: boolean | undefined = true) {
    const state = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    const warnings: string[] = [];
    const ask = vi.fn(async () => answer);
    const deps: AccessDeps = {
        state: { get: <T>(k: string) => state.get(k) as T | undefined, update: async (k, v) => void state.set(k, v) },
        secrets: { get: async (k) => secrets.get(k), store: async (k, v) => void secrets.set(k, v), delete: async (k) => void secrets.delete(k) },
        enabled: () => true,
        ask,
        hostKeyChanged: (node) => warnings.push(node),
        log: () => {},
        device: 'pc',
    };
    const api = {
        account: vi.fn(async () => ({ username: 'ann' })),
        sftpDetails: vi.fn(async () => ({ host: 'node.example', port: 2022, identifier: 'abcd1234' })),
        addSshKey: vi.fn(async (_name: string, _key: string) => {}),
        removeSshKey: vi.fn(async (_print: string) => {}),
    };
    const service = new SftpAccess(deps);
    const target = () => (service as unknown as { target(p: string, a: KeyApi, u: string): ReturnType<never> }).target('https://p', api, 'u') as Promise<any>;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    return { service, target, api, ask, secrets, warnings, settle };
}

describe('SFTP sign-in', () => {
    it('asks once, then adds one key and keeps the private half in secrets', async () => {
        const t = access();
        expect(await t.target()).toBeUndefined();
        await t.settle();
        const first = await t.target();
        const second = await t.target();
        expect(t.ask).toHaveBeenCalledTimes(1);
        expect(t.ask).toHaveBeenCalledWith('https://p', 'VS Code (pc)');
        expect(t.api.addSshKey).toHaveBeenCalledTimes(1);
        expect(t.api.addSshKey.mock.calls[0]![1]).toMatch(/^ssh-ed25519 /);
        expect(t.api.sftpDetails).toHaveBeenCalledTimes(1);
        expect(first.username).toBe('ann.abcd1234');
        expect(second.privateKey).toBe(first.privateKey);
        expect([...t.secrets.values()].join()).toContain('PRIVATE KEY');
    });

    it('stays on the API when declined', async () => {
        const t = access(false);
        await t.target();
        await t.settle();
        expect(await t.target()).toBeUndefined();
        expect(t.api.addSshKey).not.toHaveBeenCalled();
    });

    it('removes the key on sign out', async () => {
        const t = access();
        await t.target();
        await t.settle();
        await t.target();
        const stored = JSON.parse([...t.secrets.values()][0]!);
        await t.service.signOut('https://p', t.api);
        expect(t.api.removeSshKey).toHaveBeenCalledWith(stored.fingerprint);
        expect(t.secrets.size).toBe(0);
    });

    it('pins a node to its first host key', async () => {
        const t = access();
        await t.target();
        await t.settle();
        const target = await t.target();
        expect(target.trust('first')).toBe(true);
        expect(target.trust('first')).toBe(true);
        expect(target.trust('other')).toBe(false);
        expect(t.warnings).toEqual(['node.example:2022']);
    });

    it('only makes keys that work and that the panel can delete', () => {
        // Enough to meet the 1 in 256 that ssh2 gets wrong.
        for (let i = 0; i < 2000; i++) {
            expect(generateKey('x').fingerprint).toMatch(/^[A-Za-z0-9+]{43}$/);
        }
    }, 60_000);

    it('does not repeat a failing set up for every file', async () => {
        const target = vi.fn(async () => {
            throw new ApiError('Rate limited.', 429);
        });
        const session = new SftpSession({ target, log: () => {} });
        expect(await session.available()).toBe(false);
        await expect(session.list('/')).rejects.toBeInstanceOf(NotDirect);
        expect(target).toHaveBeenCalledTimes(1);
    });
});
