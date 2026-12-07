// Copying and moving between folders and servers. No VS Code imports, so it is testable.
//
// Everything arrives in a temporary folder next to its destination and is renamed into place at the
// end, so a failure or cancellation leaves both the source and the destination as they were.

import { randomBytes } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as localJoin } from 'node:path';
import { ApiError, FileEntry, PelicanApi } from './api';
import { basename, dirname, join } from './fsCore';

export type TransferApi = Pick<
    PelicanApi,
    'listFiles' | 'createDirectory' | 'deleteFiles' | 'rename' | 'compress' | 'decompress' | 'downloadTo' | 'uploadFrom'
>;

export interface ServerSide {
    api: TransferApi;
    uuid: string;
    /** Used in messages. */
    name: string;
}

export interface Context {
    signal?: AbortSignal;
    progress?: (step: string) => void;
}

export interface TransferRequest {
    from: ServerSide;
    /** Absolute path inside the source server. */
    source: string;
    to: ServerSide;
    /** Absolute path of the new file or folder. */
    target: string;
    move: boolean;
    /** Without this an existing target is an error. */
    replace: boolean;
}

export class Cancelled extends Error {
    constructor() {
        super('Cancelled.');
        this.name = 'Cancelled';
    }
}

export async function findEntry(side: ServerSide, path: string): Promise<FileEntry | undefined> {
    return (await side.api.listFiles(side.uuid, dirname(path))).find((e) => e.name === basename(path));
}

/** A name next to `name` that is not taken: "world copy", "config copy 2.yml". */
export function freeName(name: string, taken: Set<string>): string {
    if (!taken.has(name)) {
        return name;
    }
    const archive = name.match(/\.tar\.(gz|xz|bz2)$/)?.[0];
    const dot = archive ? name.length - archive.length : name.lastIndexOf('.');
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let i = 1; ; i++) {
        const candidate = `${stem} copy${i > 1 ? ` ${i}` : ''}${extension}`;
        if (!taken.has(candidate)) {
            return candidate;
        }
    }
}

export async function transfer(request: TransferRequest, context: Context = {}): Promise<void> {
    const { from, source, to, target, move, replace } = request;
    const sameServer = from.uuid === to.uuid && from.api === to.api;
    if (source === '/' || target === '/') {
        throw new Error('The server root itself cannot be copied or replaced.');
    }
    if (sameServer && (target === source || target.startsWith(`${source}/`))) {
        throw new Error('Cannot copy something onto or into itself.');
    }
    const step = stepper(context);

    step(`Checking ${basename(source)}`);
    const entry = await on(from, 'read', () => findEntry(from, source));
    if (!entry) {
        throw new Error(`${source} does not exist on ${from.name}.`);
    }
    const existing = await on(to, 'read', () => findEntry(to, target));
    if (existing && !replace) {
        throw new Error(`${target} already exists on ${to.name}.`);
    }

    if (sameServer && move) {
        await on(to, 'move', () => putInPlace(to, source, target, !!existing));
        return;
    }

    const staging = join(dirname(target), temporaryName());
    await on(to, 'create files', () => to.api.createDirectory(to.uuid, dirname(staging), basename(staging)));
    try {
        const arrived = join(staging, basename(source));
        if (entry.isFile) {
            await sendFile(request, entry, staging, step, context);
        } else {
            await sendFolder(request, staging, sameServer, step, context);
        }
        if (move) {
            step('Verifying');
            await verify(from, source, entry, to, arrived, step);
        }
        step('Finishing');
        await on(to, 'rename', () => putInPlace(to, arrived, target, !!existing));
    } catch (error) {
        // An aborted transfer to or from a node surfaces as a network error.
        throw context.signal?.aborted ? new Cancelled() : error;
    } finally {
        await remove(to, staging);
    }
    // The last check for cancellation happened before the target was put in place.
    if (move) {
        context.progress?.('Removing the original');
        try {
            await from.api.deleteFiles(from.uuid, dirname(source), [basename(source)]);
        } catch (error) {
            throw new Error(`Copied to ${to.name}, but the original could not be deleted from ${from.name}. ${(error as Error).message}`);
        }
    }
}

/**
 * Extracts an archive next to itself without overwriting anything unasked. `resolve` is given the
 * files that exist already; folders that exist are merged.
 */
export async function extract(
    side: ServerSide,
    archive: string,
    resolve: (conflicts: string[]) => Promise<'replace' | 'keep' | undefined>,
    context: Context = {},
): Promise<void> {
    const step = stepper(context);
    const parent = dirname(archive);
    const staging = join(parent, temporaryName());
    const inside = join(staging, basename(archive));
    await on(side, 'create files', () => side.api.createDirectory(side.uuid, parent, basename(staging)));
    let moved = false;
    try {
        step('Extracting');
        // Archives extract into their own folder, so this one visits an empty folder first.
        await on(side, 'rename', () => side.api.rename(side.uuid, archive, inside));
        moved = true;
        await on(side, 'extract', () => side.api.decompress(side.uuid, staging, basename(archive)));
        await side.api.rename(side.uuid, inside, archive);
        moved = false;

        step('Checking for existing files');
        const moves: { from: string; to: string; exists: boolean }[] = [];
        const plan = async (fromDir: string, toDir: string) => {
            const present = new Map((await side.api.listFiles(side.uuid, toDir)).map((e) => [e.name, e]));
            for (const entry of await side.api.listFiles(side.uuid, fromDir)) {
                const old = present.get(entry.name);
                if (old && !old.isFile && !entry.isFile) {
                    await plan(join(fromDir, entry.name), join(toDir, entry.name));
                } else {
                    moves.push({ from: join(fromDir, entry.name), to: join(toDir, entry.name), exists: !!old });
                }
            }
        };
        await plan(staging, parent);
        const conflicts = moves.filter((m) => m.exists).map((m) => m.to);
        const decision = conflicts.length > 0 ? await resolve(conflicts) : 'keep';
        if (!decision) {
            throw new Cancelled();
        }
        step('Finishing');
        for (const item of moves) {
            let destination = item.to;
            if (item.exists && decision === 'keep') {
                const taken = new Set((await side.api.listFiles(side.uuid, dirname(destination))).map((e) => e.name));
                destination = join(dirname(destination), freeName(basename(destination), taken));
            }
            await putInPlace(side, item.from, destination, item.exists && decision === 'replace');
        }
    } finally {
        if (moved) {
            // Never delete the folder while it may still hold the user's archive.
            await side.api.rename(side.uuid, inside, archive);
        }
        await remove(side, staging);
    }
}

/** Saves a file, or a folder as a .tar.gz, to the computer. */
export async function downloadToComputer(side: ServerSide, path: string, destination: string, context: Context = {}): Promise<void> {
    const step = stepper(context);
    const entry = await on(side, 'read', () => findEntry(side, path));
    if (!entry) {
        throw new Error(`${path} does not exist on ${side.name}.`);
    }
    let file = path;
    // Written beside the destination, so an existing file there survives a failure.
    const partial = `${destination}${temporaryName()}`;
    let archive: string | undefined;
    try {
        if (!entry.isFile) {
            step('Compressing');
            const name = await on(side, 'compress', () => side.api.compress(side.uuid, dirname(path), [basename(path)], temporaryName()));
            archive = file = join(dirname(path), name);
        }
        step('Downloading');
        await on(side, 'download', () => side.api.downloadTo(side.uuid, file, partial, context.signal));
        await rename(partial, destination);
    } catch (error) {
        await rm(partial, { force: true });
        throw context.signal?.aborted ? new Cancelled() : error;
    } finally {
        if (archive) {
            await remove(side, archive);
        }
    }
}

/** Uploads one file from the computer; what it replaces stays until the upload is complete. */
export async function uploadFromComputer(
    side: ServerSide,
    local: string,
    target: string,
    replace: boolean,
    context: Context = {},
): Promise<void> {
    const step = stepper(context);
    const existing = await on(side, 'read', () => findEntry(side, target));
    if (existing && (!replace || !existing.isFile)) {
        throw new Error(`${target} already exists on ${side.name}.`);
    }
    const staging = join(dirname(target), temporaryName());
    await on(side, 'create files', () => side.api.createDirectory(side.uuid, dirname(staging), basename(staging)));
    try {
        step('Uploading');
        await upload(side, staging, basename(target), local, context);
        step('Finishing');
        await on(side, 'rename', () => putInPlace(side, join(staging, basename(target)), target, !!existing));
    } catch (error) {
        throw context.signal?.aborted ? new Cancelled() : error;
    } finally {
        await remove(side, staging);
    }
}

async function sendFile(
    { from, source, to }: TransferRequest,
    entry: FileEntry,
    staging: string,
    step: (text: string) => void,
    context: Context,
): Promise<void> {
    await withTemporaryFile(async (local) => {
        step('Downloading');
        await on(from, 'download', () => from.api.downloadTo(from.uuid, source, local, context.signal));
        step(`Uploading to ${to.name}`);
        await upload(to, staging, basename(source), local, context);
        const arrived = await findEntry(to, join(staging, basename(source)));
        if (!arrived || arrived.size !== (await stat(local)).size) {
            throw new Error(`The copy of ${entry.name} on ${to.name} is incomplete.`);
        }
    });
}

async function sendFolder(
    request: TransferRequest,
    staging: string,
    sameServer: boolean,
    step: (text: string) => void,
    context: Context,
): Promise<void> {
    const { from, source, to } = request;
    let archive: string | undefined;
    try {
        step('Compressing');
        try {
            const name = await from.api.compress(from.uuid, dirname(source), [basename(source)], temporaryName());
            archive = join(dirname(source), name);
        } catch (error) {
            if (!(error instanceof ApiError && error.status === 403)) {
                throw explain(from, 'compress', error);
            }
            // Without the archive permission, go file by file.
            await sendTree(from, source, to, join(staging, basename(source)), step, context);
            return;
        }
        step('Transferring');
        const name = basename(archive);
        if (sameServer) {
            await on(to, 'rename', () => to.api.rename(to.uuid, archive!, join(staging, name)));
            archive = undefined; // Removed with the temporary folder.
        } else {
            await withTemporaryFile(async (local) => {
                await on(from, 'download', () => from.api.downloadTo(from.uuid, archive!, local, context.signal));
                step(`Uploading to ${to.name}`);
                await upload(to, staging, name, local, context);
            });
        }
        step(`Extracting on ${to.name}`);
        await on(to, 'extract', () => to.api.decompress(to.uuid, staging, name));
        await on(to, 'delete files', () => to.api.deleteFiles(to.uuid, staging, [name]));
    } finally {
        if (archive) {
            await remove(from, archive);
        }
    }
}

async function sendTree(
    from: ServerSide,
    source: string,
    to: ServerSide,
    target: string,
    step: (text: string) => void,
    context: Context,
): Promise<void> {
    step(`Copying ${basename(source)}`);
    await on(to, 'create files', () => to.api.createDirectory(to.uuid, dirname(target), basename(target)));
    for (const child of await on(from, 'read', () => from.api.listFiles(from.uuid, source))) {
        const path = join(source, child.name);
        if (!child.isFile) {
            await sendTree(from, path, to, join(target, child.name), step, context);
            continue;
        }
        step(`Copying ${child.name}`);
        await withTemporaryFile(async (local) => {
            await on(from, 'download', () => from.api.downloadTo(from.uuid, path, local, context.signal));
            await upload(to, target, child.name, local, context);
        });
    }
}

/**
 * Every source file must be at the target with the same size before the source may be deleted.
 * One listing per folder and side, to stay within the rate limit.
 */
async function verify(
    from: ServerSide,
    source: string,
    entry: FileEntry,
    to: ServerSide,
    target: string,
    step: (text: string) => void,
): Promise<void> {
    const same = (a: FileEntry, b: FileEntry | undefined, path: string) => {
        if (!b || b.isFile !== a.isFile || (a.isFile && !a.isSymlink && b.size !== a.size)) {
            throw new Error(`${path} did not arrive unchanged on ${to.name}, so nothing was moved.`);
        }
    };
    const folder = async (sourceDir: string, targetDir: string) => {
        step('Verifying');
        const arrived = new Map((await to.api.listFiles(to.uuid, targetDir)).map((e) => [e.name, e]));
        for (const child of await from.api.listFiles(from.uuid, sourceDir)) {
            same(child, arrived.get(child.name), join(sourceDir, child.name));
            if (!child.isFile && !child.isSymlink) {
                await folder(join(sourceDir, child.name), join(targetDir, child.name));
            }
        }
    };
    same(entry, await findEntry(to, target), source);
    if (!entry.isFile && !entry.isSymlink) {
        await folder(source, target);
    }
}

/** Renames into place, keeping what was there until that has worked. */
async function putInPlace(side: ServerSide, from: string, target: string, replace: boolean): Promise<void> {
    if (!replace) {
        await side.api.rename(side.uuid, from, target);
        return;
    }
    const backup = `${target}${temporaryName()}`;
    await side.api.rename(side.uuid, target, backup);
    try {
        await side.api.rename(side.uuid, from, target);
    } catch (error) {
        await side.api.rename(side.uuid, backup, target).catch(() => undefined);
        throw error;
    }
    await remove(side, backup);
}

async function upload(side: ServerSide, directory: string, name: string, local: string, context: Context): Promise<void> {
    await on(side, 'upload', async () => side.api.uploadFrom(side.uuid, directory, name, await openAsBlob(local), context.signal));
}

async function withTemporaryFile<T>(operation: (path: string) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(localJoin(tmpdir(), 'pelican-'));
    try {
        return await operation(localJoin(directory, 'data'));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

function temporaryName(): string {
    return `.pelican-transfer-${randomBytes(6).toString('hex')}`;
}

async function remove(side: ServerSide, path: string): Promise<void> {
    try {
        await side.api.deleteFiles(side.uuid, dirname(path), [basename(path)]);
    } catch {
        throw new Error(`Could not remove the temporary ${path} on ${side.name}. Delete it by hand.`);
    }
}

/** Reports progress, and stops between steps once cancelled. */
function stepper(context: Context): (text: string) => void {
    return (text) => {
        if (context.signal?.aborted) {
            throw new Cancelled();
        }
        context.progress?.(text);
    };
}

async function on<T>(side: ServerSide, action: string, operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        throw explain(side, action, error);
    }
}

function explain(side: ServerSide, action: string, error: unknown): unknown {
    if (error instanceof ApiError && error.status === 403) {
        return new ApiError(`You do not have permission to ${action} on ${side.name}.`, 403);
    }
    if (error instanceof ApiError && error.status === 413) {
        return new ApiError(`The data is larger than the upload limit of the node of ${side.name}.`, 413);
    }
    return error;
}
