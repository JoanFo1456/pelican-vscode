import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type * as vscodeTypes from 'vscode';
import { ApiError, FileEntry } from '../src/api';
import { createGateway } from '../src/ai/gateway';
import { PelicanFileSystemProvider } from '../src/fileSystemProvider';
import { basename, dirname, join, MAX_READ_SIZE } from '../src/fsCore';
import { revokeLinkKey } from '../src/openLink';
import { Panels } from '../src/panels';
import { SftpSession } from '../src/sftp/session';
import { ServerSide, transfer, TransferApi } from '../src/transfer';

const settings = vi.hoisted(() => ({ global: undefined as boolean | undefined, workspace: undefined as boolean | undefined }));

vi.mock('vscode', () => {
    class EventEmitter {
        event = () => undefined;
        fire = () => undefined;
    }
    const FileSystemError = Object.fromEntries(
        ['FileNotFound', 'FileExists', 'FileIsADirectory', 'FileNotADirectory', 'NoPermissions', 'Unavailable'].map((code) => [
            code,
            (message: string) => Object.assign(new Error(message), { code }),
        ]),
    );
    return {
        EventEmitter,
        FileSystemError,
        FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
        FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
        workspace: {
            getConfiguration: () => ({
                get: (_: string, fallback: unknown) => fallback,
                inspect: () => ({ globalValue: settings.global, workspaceValue: settings.workspace }),
            }),
        },
    };
});

const entry = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
    name,
    size: 1,
    isFile: true,
    isSymlink: false,
    created: 0,
    modified: 0,
    ...extra,
});

function uri(path: string): vscodeTypes.Uri {
    return {
        authority: 'p',
        path,
        with: (change: { path: string }) => uri(change.path),
        toString: () => `pelican://p${path}`,
    } as unknown as vscodeTypes.Uri;
}

function provider() {
    const calls: string[] = [];
    const record =
        (name: string, value?: unknown) =>
        async (...args: unknown[]) => {
            calls.push(`${name} ${args.slice(1).join(' ')}`);
            return value;
        };
    const api = {
        listFiles: record('list', [
            entry('.vscode', { isFile: false }),
            entry('.VSCode', { isFile: false }),
            entry('evil.Code-Workspace'),
            entry('.mcp.json'),
            entry('.Claude', { isFile: false }),
            entry('.github', { isFile: false }),
            entry('vscode.txt'),
            entry('plugins', { isFile: false }),
        ]),
        downloadFile: record('download', new Uint8Array(1)),
        writeFile: record('write'),
        createDirectory: record('mkdir'),
        deleteFiles: record('delete'),
        rename: record('rename'),
        copyFile: record('copy'),
    };
    const panels = { api: async () => api, onDidChange: () => undefined } as unknown as Panels;
    return { files: new PelicanFileSystemProvider(panels), calls };
}

const HIDDEN = [
    '/u/.vscode',
    '/u/.vscode/settings.json',
    '/u/.VsCode/tasks.json',
    '/u/plugins/deep/.vscode/launch.json',
    '/u/a.code-workspace',
    '/u/.mcp.json',
    '/u/plugins/.MCP.JSON',
    '/u/.claude',
    '/u/deep/.Claude/agents/x.md',
    '/u/plugins/B.CODE-WORKSPACE',
    '/u/plugins/../.vscode/settings.json',
];

describe('server files cannot configure VS Code', () => {
    it('does not list them', async () => {
        settings.global = undefined;
        const names = (await provider().files.readDirectory(uri('/u'))).map(([name]) => name);
        expect(names).toEqual(['.github', 'vscode.txt', 'plugins']);
    });

    it.each(HIDDEN)('hides %s from reads and refuses changes', async (path) => {
        settings.global = undefined;
        const { files, calls } = provider();
        const target = uri(path);
        const options = { create: true, overwrite: true };
        for (const read of [files.stat(target), files.readFile(target), files.readDirectory(target), files.delete(target, { recursive: true })]) {
            await expect(read).rejects.toMatchObject({ code: 'FileNotFound' });
        }
        for (const change of [
            files.writeFile(target, new Uint8Array(1), options),
            files.createDirectory(target),
            files.rename(uri('/u/vscode.txt'), target, options),
            files.copy(uri('/u/vscode.txt'), target, options),
        ]) {
            await expect(change).rejects.toMatchObject({ code: 'NoPermissions' });
        }
        await expect(files.rename(target, uri('/u/x'), options)).rejects.toMatchObject({ code: 'FileNotFound' });
        await expect(files.copy(target, uri('/u/x'), options)).rejects.toMatchObject({ code: 'FileNotFound' });
        expect(calls).toEqual([]);
    });

    it('can be turned on by the user only, never by workspace settings', async () => {
        settings.global = undefined;
        settings.workspace = true;
        await expect(provider().files.stat(uri('/u/.vscode'))).rejects.toMatchObject({ code: 'FileNotFound' });
        settings.global = true;
        await expect(provider().files.stat(uri('/u/.vscode'))).resolves.toBeDefined();
        settings.global = settings.workspace = undefined;
        const { contributes } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(contributes.configuration.properties['pelican.showWorkspaceConfig']).toMatchObject({ default: false, scope: 'application' });
    });
});

describe('AI scripts', () => {
    it.each([
        ['POST', '/servers/u/users'],
        ['POST', '/servers/u/users/other'],
        ['PUT', '/servers/u/Users/other/'],
    ])('cannot grant access: %s %s', async (method, path) => {
        const raw = vi.fn(async () => ({}));
        const gateway = createGateway({ panels: () => ['p'], api: async () => ({ raw }), log: () => {} });
        await expect(gateway('request', [method, path, {}])).rejects.toThrow('subuser');
        expect(raw).not.toHaveBeenCalled();
        await gateway('request', ['GET', '/servers/u/users', {}]);
    });
});

function server(files: Record<string, [string | null, number?]>, state = 'offline') {
    const map = new Map(Object.entries(files));
    const links = new Set<string>();
    const log: string[] = [];
    const under = (path: string) => [...map].filter(([p]) => p === path || p.startsWith(`${path}/`));
    let archiveAllowed = true;
    const api: TransferApi = {
        serverState: async () => state,
        listFiles: async (_, directory) =>
            [...map]
                .filter(([p]) => dirname(p) === directory)
                .map(([p, [content, modified]]) =>
                    entry(basename(p), { size: content?.length ?? 0, isFile: content !== null, isSymlink: links.has(p), modified: modified ?? 0 }),
                ),
        createDirectory: async (_, root, name) => void map.set(join(root, name), [null]),
        deleteFiles: async (_, root, names) => {
            log.push(`delete ${join(root, names.join())}`);
            names.forEach((n) => under(join(root, n)).forEach(([p]) => map.delete(p)));
        },
        rename: async (_, from, to) => {
            for (const [path, data] of under(from)) {
                map.delete(path);
                map.set(to + path.slice(from.length), data);
            }
        },
        compress: async (_, root, names, name) => {
            if (!archiveAllowed) {
                throw new ApiError('Forbidden', 403);
            }
            const held = under(join(root, names[0]!)).map(([p, data]) => [p.slice(root === '/' ? 1 : root.length + 1), data]);
            map.set(join(root, `${name}.tar.gz`), [JSON.stringify(held)]);
            return `${name}.tar.gz`;
        },
        decompress: async (_, root, file) => {
            for (const [path, data] of JSON.parse(map.get(join(root, file))![0]!)) {
                map.set(join(root, path), data);
            }
        },
        downloadTo: async (_, file, local) => writeFile(local, map.get(file)![0]!),
        uploadFrom: async (_, directory, name, content) => void map.set(join(directory, name), [await content.text(), 99_000]),
    };
    const side: ServerSide = { api, uuid: 'u', name: 'S' };
    return { side, api, map, links, log, noArchive: () => (archiveAllowed = false) };
}

const move = (from: ServerSide, to: ServerSide, source: string) => ({ from, source, to, target: source, move: true, replace: false });

describe('moving off a server that is not offline', () => {
    it.each(['running', 'starting', 'stopping'])('is refused while %s unless confirmed', async (state) => {
        const a = server({ '/f': ['x'] }, state);
        const b = server({});
        await expect(transfer(move(a.side, b.side, '/f'))).rejects.toThrow('not offline');
        await expect(transfer(move(a.side, b.side, '/f'), { confirm: async () => false })).rejects.toThrow('Cancelled');
        expect([...a.map.keys()]).toEqual(['/f']);
        expect([...b.map.keys()]).toEqual([]);
        await transfer(move(a.side, b.side, '/f'), { confirm: async () => true });
        expect([...b.map.keys()]).toEqual(['/f']);
    });

    it('treats an unknown state as not offline, and does not ask for a copy', async () => {
        const a = server({ '/f': ['x'] });
        a.api.serverState = async () => {
            throw new ApiError('Rate limited', 429);
        };
        const b = server({});
        await expect(transfer(move(a.side, b.side, '/f'))).rejects.toThrow('not offline');
        await transfer({ ...move(a.side, b.side, '/f'), move: false });
    });
});

describe('verifying a move', () => {
    it('keeps the source when a file changed without changing size', async () => {
        const a = server({ '/w': [null], '/w/level': ['aaaa', 10_000] });
        const b = server({});
        const upload = b.api.uploadFrom;
        b.api.uploadFrom = async (...args) => {
            await upload(...args);
            a.map.set('/w/level', ['bbbb', 50_000]);
        };
        await expect(transfer(move(a.side, b.side, '/w'))).rejects.toThrow('nothing was moved');
        expect(a.map.has('/w/level')).toBe(true);
    });

    it('allows the rounding of tar times, and upload times that differ', async () => {
        const a = server({ '/w': [null], '/w/level': ['aaaa', 10_000] });
        const b = server({});
        const decompress = b.api.decompress;
        b.api.decompress = async (uuid, root, file) => {
            await decompress(uuid, root, file);
            b.map.set(join(root, 'w/level'), ['aaaa', 11_000]);
        };
        await transfer(move(a.side, b.side, '/w'));
        const c = server({ '/f': ['x', 10_000] });
        await transfer(move(c.side, b.side, '/f'));
        expect(c.map.size).toBe(0);
    });
});

describe('copying file by file', () => {
    it('does not follow folder links, and will not move what holds one', async () => {
        const a = server({ '/w': [null], '/w/a': ['1'], '/w/loop': [null], '/w/loop/again': ['2'] });
        a.links.add('/w/loop');
        a.noArchive();
        const b = server({});
        await transfer({ ...move(a.side, b.side, '/w'), move: false });
        expect([...b.map.keys()].sort()).toEqual(['/w', '/w/a']);
        await expect(transfer(move(a.side, server({}).side, '/w'))).rejects.toThrow('link');
        expect(a.map.has('/w/a')).toBe(true);
    });

    it('stops at a depth no real folder reaches', async () => {
        const files: Record<string, [null]> = {};
        let path = '';
        for (let i = 0; i < 60; i++) {
            files[(path += '/d')] = [null];
        }
        const a = server(files);
        a.noArchive();
        await expect(transfer({ ...move(a.side, server({}).side, '/d'), move: false })).rejects.toThrow('deep');
    });
});

describe('signing out', () => {
    it('revokes the key a link created', async () => {
        const revokeKey = vi.fn(async (_identifier: string) => {});
        await revokeLinkKey({ revokeKey }, 'pacc_abc');
        expect(revokeKey).toHaveBeenCalledWith('pacc_abc');
        await revokeLinkKey({ revokeKey }, undefined);
        expect(revokeKey).toHaveBeenCalledTimes(1);
    });

    it('ignores a key that is already gone, and reports other failures', async () => {
        const fail = (status: number) => ({ revokeKey: async () => Promise.reject(new ApiError('no', status)) });
        await revokeLinkKey(fail(404), 'k');
        await revokeLinkKey(fail(401), 'k');
        await expect(revokeLinkKey(fail(500), 'k')).rejects.toThrow('no');
    });
});

describe('reading over SFTP', () => {
    it('refuses a file that is larger than can be opened', async () => {
        const read = vi.fn();
        const sftp = {
            open: (_: string, __: string, done: (e: null, h: Buffer) => void) => done(null, Buffer.from('h')),
            fstat: (_: Buffer, done: (e: null, s: { size: number }) => void) => done(null, { size: MAX_READ_SIZE + 1 }),
            close: (_: Buffer, done: (e: null) => void) => done(null),
            read,
        };
        const session = new SftpSession({ target: async () => undefined, log: () => {} });
        Object.assign(session, { connect: async () => ({ sftp }) });
        await expect(session.read('/big')).rejects.toMatchObject({ status: 413 });
        expect(read).not.toHaveBeenCalled();
        session.close();
    });
});
