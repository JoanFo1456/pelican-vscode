// Wings chroots the SFTP session to the server's folder.
import { createHash } from 'node:crypto';
import { Client, SFTPWrapper, Stats, utils } from 'ssh2';
import { ApiError, FileEntry } from '../api';
import { DirectFiles, join, MAX_READ_SIZE, NotDirect } from '../fsCore';

export interface SftpTarget {
    host: string;
    port: number;
    username: string;
    privateKey: string;
    trust(fingerprint: string): boolean;
    refused?(): Promise<boolean>;
}

export interface SessionOptions {
    target(): Promise<SftpTarget | undefined>;
    log(message: string): void;
    idleMs?: number;
}

const CONNECT_TIMEOUT_MS = 10_000;
const OPERATION_TIMEOUT_MS = 60_000;
const IDLE_MS = 60_000;
const RETRY_MS = 60_000;
const REFUSED_RETRY_MS = 5 * 60_000;
const MAX_OPERATIONS = 8;
const CHUNK = 32 * 1024;
const PARALLEL_CHUNKS = 16;
const ED25519_PUBLIC_BYTES = 51;
const MODE_TYPE = 0o170000;
const MODE_DIRECTORY = 0o040000;
const MODE_LINK = 0o120000;

export const fingerprint = (publicKey: Buffer) => createHash('sha256').update(publicKey).digest('base64').replace(/=+$/, '');

/** The panel cannot delete a key whose fingerprint contains "/". */
export function generateKey(comment: string): { privateKey: string; publicKey: string; fingerprint: string } {
    for (;;) {
        const pair = utils.generateKeyPairSync('ed25519', { comment });
        const parsed = utils.parseKey(pair.private);
        // ssh2 drops a leading zero byte of the public key, making about 1 key in 256 unusable.
        if (parsed instanceof Error || parsed.getPublicSSH().length !== ED25519_PUBLIC_BYTES) {
            continue;
        }
        const print = fingerprint(parsed.getPublicSSH());
        if (!print.includes('/')) {
            return { privateKey: pair.private, publicKey: pair.public, fingerprint: print };
        }
    }
}

type Done<T> = (error: unknown, value?: T) => void;

const call = <T>(start: (done: Done<T>) => void) =>
    new Promise<T>((resolve, reject) => start((error, value) => (error ? reject(error) : resolve(value as T))));

export class SftpSession implements DirectFiles {
    private connection: Promise<{ client: Client; sftp: SFTPWrapper }> | undefined;
    private client: Client | undefined;
    private blockedUntil = 0;
    private running = 0;
    private readonly waiting: (() => void)[] = [];
    private idle: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly options: SessionOptions) {}

    close(): void {
        clearTimeout(this.idle);
        const connection = this.connection;
        this.connection = undefined;
        connection?.then(
            ({ client }) => client.end(),
            () => undefined,
        );
    }

    list(path: string): Promise<FileEntry[]> {
        return this.run(async (sftp) => {
            const items = await call<{ filename: string; attrs: Stats }[]>((done) => sftp.readdir(path, done as never));
            return Promise.all(
                items
                    .filter((item) => item.filename !== '.' && item.filename !== '..')
                    .map(async ({ filename, attrs }) => {
                        const isSymlink = (attrs.mode & MODE_TYPE) === MODE_LINK;
                        let shown = attrs;
                        if (isSymlink) {
                            shown = await call<Stats>((done) => sftp.stat(join(path, filename), done as never)).catch(() => attrs);
                        }
                        const modified = shown.mtime * 1000;
                        return {
                            name: filename,
                            size: shown.size,
                            isFile: (shown.mode & MODE_TYPE) !== MODE_DIRECTORY,
                            isSymlink,
                            created: modified,
                            modified,
                        };
                    }),
            );
        });
    }

    read(path: string): Promise<Uint8Array> {
        return this.run(async (sftp) => {
            const handle = await call<Buffer>((done) => sftp.open(path, 'r', done));
            try {
                const { size } = await call<Stats>((done) => sftp.fstat(handle, done as never));
                if (size > MAX_READ_SIZE) {
                    throw new ApiError(`${path} is larger than 100 MiB and cannot be opened.`, 413);
                }
                const data = Buffer.alloc(size);
                await chunks(size, async (start, length) => {
                    for (let at = start; at < start + length; ) {
                        const read = await call<number>((done) =>
                            sftp.read(handle, data, at, start + length - at, at, done as never),
                        );
                        if (!read) {
                            throw new NotDirect('The file changed while it was read.');
                        }
                        at += read;
                    }
                });
                return new Uint8Array(data);
            } finally {
                await call((done) => sftp.close(handle, done as never)).catch(() => undefined);
            }
        });
    }

    /** Rewrites in place, so an existing file keeps its permissions. */
    write(path: string, content: Uint8Array): Promise<void> {
        return this.run(async (sftp) => {
            const handle = await call<Buffer>((done) => sftp.open(path, 'w', done));
            const data = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
            try {
                await chunks(data.length, (start, length) => call<void>((done) => sftp.write(handle, data, start, length, start, done as never)));
            } catch (error) {
                await call((done) => sftp.close(handle, done as never)).catch(() => undefined);
                throw error;
            }
            await call((done) => sftp.close(handle, done as never));
        });
    }

    createDirectory(path: string): Promise<void> {
        return this.run((sftp) => call<void>((done) => sftp.mkdir(path, done as never)));
    }

    delete(path: string, folder: boolean): Promise<void> {
        return this.run((sftp) => call<void>((done) => (folder ? sftp.rmdir(path, done as never) : sftp.unlink(path, done as never))));
    }

    rename(from: string, to: string): Promise<void> {
        return this.run((sftp) => call<void>((done) => sftp.rename(from, to, done as never)));
    }

    private async run<T>(operation: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
        if (this.running >= MAX_OPERATIONS) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        } else {
            this.running++;
        }
        clearTimeout(this.idle);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const { sftp } = await this.connect();
            const late = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    this.close();
                    reject(new NotDirect('SFTP did not answer in time.'));
                }, OPERATION_TIMEOUT_MS);
            });
            return await Promise.race([operation(sftp), late]);
        } catch (error) {
            if (error instanceof ApiError) {
                throw error;
            }
            const code = (error as { code?: unknown }).code;
            if (code === 2) {
                throw new ApiError('Not found.', 404);
            }
            if (code === 3) {
                throw new ApiError('Permission denied.', 403);
            }
            throw error instanceof NotDirect ? error : new NotDirect((error as Error).message);
        } finally {
            clearTimeout(timer);
            const next = this.waiting.shift();
            if (next) {
                next();
            } else if (--this.running === 0) {
                this.idle = setTimeout(() => this.close(), this.options.idleMs ?? IDLE_MS);
                this.idle.unref?.();
            }
        }
    }

    private connect(): Promise<{ client: Client; sftp: SFTPWrapper }> {
        if (!this.connection) {
            const connection = this.open();
            this.connection = connection;
            connection.catch(() => {
                if (this.connection === connection) {
                    this.connection = undefined;
                }
            });
        }
        return this.connection;
    }

    private async open(again = false): Promise<{ client: Client; sftp: SFTPWrapper }> {
        if (Date.now() < this.blockedUntil) {
            throw new NotDirect('SFTP failed recently.');
        }
        const target = await this.options.target().catch((error: Error) => {
            this.blockedUntil = Date.now() + RETRY_MS;
            throw new NotDirect(error.message);
        });
        if (!target) {
            throw new NotDirect('SFTP is not in use.');
        }
        const client = new Client();
        this.client = client;
        let untrusted = false;
        try {
            const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
                const lost = () => {
                    if (this.client === client) {
                        this.connection = undefined;
                    }
                    reject(new Error('The connection closed.'));
                };
                client.on('error', reject).on('close', lost);
                client.on('ready', () => client.sftp((error, wrapper) => (error ? reject(error) : resolve(wrapper))));
                client.connect({
                    host: target.host,
                    port: target.port,
                    username: target.username,
                    privateKey: target.privateKey,
                    readyTimeout: CONNECT_TIMEOUT_MS,
                    keepaliveInterval: 15_000,
                    hostVerifier: (key: Buffer) => {
                        untrusted = !target.trust(fingerprint(key));
                        return !untrusted;
                    },
                });
            });
            this.options.log(`SFTP connected to ${target.host}:${target.port} as ${target.username}`);
            return { client, sftp };
        } catch (error) {
            client.end();
            const rejected = (error as { level?: string }).level === 'client-authentication';
            if (rejected && !again && (await target.refused?.())) {
                return this.open(true);
            }
            const refused = untrusted || rejected;
            this.blockedUntil = Date.now() + (refused ? REFUSED_RETRY_MS : RETRY_MS);
            const reason = untrusted ? 'the host key changed' : (error as Error).message;
            this.options.log(`SFTP to ${target.host}:${target.port} failed (${reason}); using the API.`);
            throw new NotDirect(reason);
        }
    }
}

async function chunks(size: number, work: (start: number, length: number) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async () => {
        while (next < size) {
            const start = next;
            next += CHUNK;
            await work(start, Math.min(CHUNK, size - start));
        }
    };
    await Promise.all(Array.from({ length: PARALLEL_CHUNKS }, worker));
}
