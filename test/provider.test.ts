import { describe, expect, it, vi } from 'vitest';
import type * as vscodeTypes from 'vscode';
import { PelicanFileSystemProvider } from '../src/fileSystemProvider';
import { panelId, Panels } from '../src/panels';

// Just enough of the VS Code API for the adapter.
vi.mock('vscode', () => {
    class EventEmitter {
        private listeners: ((value: unknown) => void)[] = [];
        event = (listener: (value: unknown) => void) => void this.listeners.push(listener);
        fire = (value: unknown) => this.listeners.forEach((l) => l(value));
        dispose = () => undefined;
    }
    class FileSystemError extends Error {
        constructor(
            message: string,
            readonly code: string,
        ) {
            super(message);
        }
    }
    const factory = (code: string) => (message: string) => new FileSystemError(message, code);
    for (const code of ['FileNotFound', 'FileExists', 'FileIsADirectory', 'FileNotADirectory', 'NoPermissions', 'Unavailable']) {
        Object.assign(FileSystemError, { [code]: factory(code) });
    }
    return {
        EventEmitter,
        FileSystemError,
        FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
        FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
        Disposable: class {},
        workspace: {},
        ProgressLocation: { Notification: 15 },
        window: {
            withProgress: (_: unknown, task: (progress: unknown, token: unknown) => unknown) =>
                task({ report: () => undefined }, { onCancellationRequested: () => undefined }),
        },
    };
});

function uri(path: string, authority = 'panel.example'): vscodeTypes.Uri {
    return {
        authority,
        path,
        with: (change: { path: string }) => uri(change.path, authority),
        toString: () => `pelican://${authority}${path}`,
    } as unknown as vscodeTypes.Uri;
}

function setup() {
    const listFiles = vi.fn(async (_uuid: string, directory: string) =>
        directory === '/' ? [{ name: 'a', size: 1, isFile: true, isSymlink: true, created: 1, modified: 2 }] : [],
    );
    const deleteFiles = vi.fn(async () => undefined);
    const api = { listFiles, deleteFiles };
    const panels = {
        api: async (id: string) => (id === 'panel.example' ? api : undefined),
        onDidChange: () => undefined,
    } as unknown as Panels;
    return { provider: new PelicanFileSystemProvider(panels), listFiles, deleteFiles };
}

describe('panelId', () => {
    it('keeps the port and sub path', () => {
        expect(panelId('http://localhost:18080')).toBe('localhost:18080');
        expect(panelId('https://Example.com/Panel')).toBe('example.com+panel');
    });
});

describe('PelicanFileSystemProvider', () => {
    it('maps the address to a server and path', async () => {
        const { provider, listFiles } = setup();
        expect(await provider.stat(uri('/uuid/a'))).toEqual({ type: 65, ctime: 1, mtime: 2, size: 1 });
        expect(listFiles).toHaveBeenCalledWith('uuid', '/');
        expect(await provider.readDirectory(uri('/uuid'))).toEqual([['a', 65]]);
    });

    it('turns failures into VS Code file system errors', async () => {
        const { provider } = setup();
        await expect(provider.stat(uri('/uuid/missing'))).rejects.toMatchObject({ code: 'FileNotFound' });
        await expect(provider.stat(uri('/uuid/a', 'other'))).rejects.toMatchObject({ code: 'Unavailable' });
    });

    it('moves between servers as a transfer with progress, without overwriting', async () => {
        const { provider, deleteFiles } = setup();
        await expect(provider.rename(uri('/uuid/a'), uri('/second/a'), { overwrite: false })).rejects.toMatchObject({
            code: 'Unavailable',
            message: expect.stringContaining('already exists'),
        });
        expect(deleteFiles).not.toHaveBeenCalled();
    });

    it('announces changes, and re-announces read paths on refresh', async () => {
        const { provider, deleteFiles } = setup();
        const events: string[] = [];
        provider.onDidChangeFile((changes) => events.push(...changes.map((c) => `${c.type} ${c.uri.path}`)));
        await provider.readDirectory(uri('/uuid'));
        await provider.delete(uri('/uuid/a'), { recursive: false });
        provider.refresh();
        expect(deleteFiles).toHaveBeenCalledWith('uuid', '/', ['a']);
        expect(events).toEqual(['3 /uuid/a', '1 /uuid', '1 /uuid']);
    });
});
