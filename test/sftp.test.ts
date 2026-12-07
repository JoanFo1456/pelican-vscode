import { describe, expect, it, vi } from 'vitest';
import { ApiError, FileEntry } from '../src/api';
import { ListingBudget } from '../src/crawl';
import { DirectFiles, FilesApi, NotDirect, ServerFileSystem } from '../src/fsCore';
import { AccessDeps, KeyApi, SftpAccess } from '../src/sftp/access';
import { fingerprint, generateKey, SftpSession } from '../src/sftp/session';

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

function access(secrets = new Map<string, string>(), account: string[] = [], enabled = true) {
    const state = new Map<string, unknown>();
    const log: string[] = [];
    const warnings: string[] = [];
    const deps: AccessDeps = {
        state: { get: <T>(k: string) => state.get(k) as T | undefined, update: async (k, v) => void state.set(k, v) },
        secrets: { get: async (k) => secrets.get(k), store: async (k, v) => void secrets.set(k, v), delete: async (k) => void secrets.delete(k) },
        enabled: () => enabled,
        settleMs: 5,
        hostKeyChanged: (node) => warnings.push(node),
        log: (m) => log.push(m),
        device: 'pc',
    };
    const api = {
        account: vi.fn(async () => ({ username: 'ann' })),
        sftpDetails: vi.fn(async () => ({ host: 'node.example', port: 2022, identifier: 'abcd1234' })),
        sshKeys: vi.fn(async () => account),
        addSshKey: vi.fn(async (_name: string, key: string) => {
            const print = fingerprint(Buffer.from(key.split(' ')[1]!, 'base64'));
            if (account.includes(print)) {
                throw new ApiError('exists', 422);
            }
            account.push(print);
        }),
        removeSshKey: vi.fn(async (print: string) => void account.splice(account.indexOf(print), 1)),
    };
    const service = new SftpAccess(deps);
    const target = () => (service as unknown as { target(p: string, a: KeyApi, u: string): ReturnType<never> }).target('https://p', api, 'u') as Promise<any>;
    return { service, target, api, secrets, account, warnings, log, state };
}

describe('SFTP sign-in', () => {
    it('adds one self-explaining key without asking and keeps the private half in secrets', async () => {
        const t = access();
        t.state.set('pelican.sftp.use:https://p', false);
        const [first, second] = await Promise.all([t.target(), t.target()]);
        const third = await t.target();
        expect(t.api.addSshKey).toHaveBeenCalledTimes(1);
        expect(t.api.addSshKey.mock.calls[0]).toEqual([
            'Pelican VS Code extension - SFTP file access (pc)',
            expect.stringMatching(/^ssh-ed25519 /),
        ]);
        expect(first.username).toBe('ann.abcd1234');
        expect([second.privateKey, third.privateKey]).toEqual([first.privateKey, first.privateKey]);
        expect([...t.secrets.values()].join()).toContain('PRIVATE KEY');
        expect(t.log.filter((m) => m.includes('Added the SSH key'))).toHaveLength(1);
    });

    it('ends with one key when two windows start together', async () => {
        const secrets = new Map<string, string>();
        const account: string[] = [];
        const [a, b] = [access(secrets, account), access(secrets, account)];
        const [first, second] = await Promise.all([a.target(), b.target()]);
        expect(first.privateKey).toBe(second.privateKey);
        expect(account).toHaveLength(1);
    });

    it('stays on the API when the setting says so', async () => {
        const t = access(undefined, [], false);
        expect(await t.target()).toBeUndefined();
        expect(t.api.addSshKey).not.toHaveBeenCalled();
    });

    it('adds a deleted key again only once a session', async () => {
        const t = access();
        const first = await t.target();
        expect(await first.refused()).toBe(false);
        t.account.length = 0;
        expect(await first.refused()).toBe(true);
        const second = await t.target();
        expect(second.privateKey).not.toBe(first.privateKey);
        t.account.length = 0;
        expect(await second.refused()).toBe(false);
        expect(t.api.addSshKey).toHaveBeenCalledTimes(2);
    });

    it('removes the key on sign out and makes no new one', async () => {
        const t = access();
        await t.target();
        await t.service.signOut('https://p', t.api);
        expect(await t.target()).toBeUndefined();
        expect(t.account).toEqual([]);
        expect(t.secrets.size).toBe(0);
        expect(t.api.addSshKey).toHaveBeenCalledTimes(1);
    });

    it('pins a node to its first host key', async () => {
        const t = access();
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
