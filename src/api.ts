import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Pelican client API. Error messages never include request URLs or credentials,
// because signed URLs and API keys must not end up in logs or notifications.

export interface ServerInfo {
    uuid: string;
    identifier: string;
    name: string;
    node: string;
    status: string | null;
    suspended: boolean;
}

export interface FileEntry {
    name: string;
    size: number;
    isFile: boolean;
    isSymlink: boolean;
    created: number;
    modified: number;
}

export interface WebsocketCredentials {
    token: string;
    socket: string;
}

export type PowerSignal = 'start' | 'stop' | 'restart' | 'kill';

export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly retryAfter?: number,
    ) {
        super(message);
        this.name = 'ApiError';
    }
}

export interface ApiOptions {
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    /** Lets tests reach a node whose host name does not resolve locally. */
    rewriteUrl?: (url: URL) => URL;
}

const MAX_ATTEMPTS = 3;
const MAX_RAW_CHARS = 2 * 1024 * 1024;
/** Panel requests wait out a rate limit instead of failing. */
const MAX_PANEL_ATTEMPTS = 6;
const MAX_CONCURRENT = 4;
const MAX_RETRY_WAIT_SECONDS = 60;
const API_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 15 * 60_000;

export function normalizePanelUrl(input: string): string {
    const text = input.trim();
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('The panel URL must start with http:// or https://');
    }
    if (url.username || url.password) {
        throw new Error('The panel URL must not contain a user name or password');
    }
    const path = url.pathname.replace(/\/+$/, '').replace(/\/api(\/client)?$/, '');
    return url.origin + path;
}

/** Text from a panel, made safe for notifications and dialogs: no links, no control characters. */
export function plainText(value: string, max = 100): string {
    return value
        .replace(/\p{Cc}/gu, ' ')
        .replace(/[\p{Cf}\p{Co}\p{Cn}[\]()]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

/** The machine name without its domain, limited to what the panel accepts. */
export function deviceLabel(hostname: string): string {
    const name = hostname.split('.')[0]!.replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, 64);
    return name || 'unknown device';
}

export function isInsecureRemote(panelUrl: string): boolean {
    const url = new URL(panelUrl);
    const host = url.hostname;
    const local = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
    return url.protocol === 'http:' && !local;
}

/** The URI authority that identifies a panel in pelican:// addresses. */
export function panelId(panelUrl: string): string {
    const url = new URL(panelUrl);
    return (url.host + url.pathname.replace(/\/+$/, '').replaceAll('/', '+')).toLowerCase();
}

/** Trades a one-time code from the panel's "Open in VS Code" button for a new API key. */
export async function exchangeCode(
    panelUrl: string,
    server: string,
    code: string,
    device: string,
    fetchImpl: typeof fetch = fetch,
): Promise<{ apiKey: string; username: string }> {
    let response: Response;
    try {
        // Never retried or redirected: the code works once and belongs to this panel only.
        response = await fetchImpl(`${panelUrl}/vscode-open/exchange`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ server, code, device }),
            redirect: 'error',
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
    } catch (error) {
        const cause = (error as { cause?: { code?: string } }).cause;
        throw new ApiError(`Could not reach the panel (${cause?.code ?? (error as Error).name}).`, 0);
    }
    if (response.status === 404) {
        throw new ApiError('This panel does not have the "Open in VS Code" plugin enabled.', 404);
    }
    if (!response.ok) {
        const body = (await response.json().catch(() => undefined)) as { errors?: { detail?: string }[] } | undefined;
        const detail = plainText(String(body?.errors?.[0]?.detail ?? ''), 200);
        throw new ApiError(detail || `The panel returned an error (HTTP ${response.status}).`, response.status);
    }
    const body = (await response.json().catch(() => undefined)) as { api_key?: unknown; username?: unknown } | undefined;
    if (typeof body?.api_key !== 'string' || !body.api_key.startsWith('pacc_')) {
        throw new ApiError('The panel did not return an API key.', response.status);
    }
    return { apiKey: body.api_key, username: plainText(String(body.username ?? '')) };
}

export class PelicanApi {
    private readonly fetchImpl: typeof fetch;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly rewriteUrl: (url: URL) => URL;

    private running = 0;
    private readonly waiting: (() => void)[] = [];
    private pausedUntil = 0;
    /** Set while the panel reports that little of the rate limit is left. */
    private scarceUntil = 0;

    constructor(
        readonly panelUrl: string,
        private readonly apiKey: string,
        options: ApiOptions = {},
    ) {
        this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.rewriteUrl = options.rewriteUrl ?? ((url) => url);
    }

    /** The Origin a browser on the panel would send; Wings checks it on websockets. */
    get origin(): string {
        return new URL(this.panelUrl).origin;
    }

    /** The public first part of the API key, which names it in the panel. */
    get keyIdentifier(): string {
        return this.apiKey.slice(0, 16);
    }

    /** True when optional requests, such as state polling, should be skipped. */
    get busy(): boolean {
        return Date.now() < Math.max(this.pausedUntil, this.scarceUntil);
    }

    /** While in the future, the panel has refused requests for being too many. */
    get limitedUntil(): number {
        return this.pausedUntil;
    }

    async revokeKey(identifier: string): Promise<void> {
        await this.request('DELETE', `/account/api-keys/${encodeURIComponent(identifier)}`);
    }

    async account(): Promise<{ username: string }> {
        const body = await this.json<{ attributes: { username: string } }>('GET', '/account');
        return { username: plainText(String(body.attributes.username)) };
    }

    /** Where a server's SFTP is, and the part of the SFTP user name that names it. */
    async sftpDetails(uuid: string): Promise<{ host: string; port: number; identifier: string }> {
        const body = await this.json<{
            attributes: { identifier: string; sftp_details: { ip: string; alias?: string | null; port: number } };
        }>('GET', server(uuid));
        const { ip, alias, port } = body.attributes.sftp_details;
        return { host: String(alias || ip), port: Number(port), identifier: String(body.attributes.identifier) };
    }

    /** Fingerprints of the account's SSH keys. */
    async sshKeys(): Promise<string[]> {
        const body = await this.json<{ data: { attributes: { fingerprint: string } }[] }>('GET', '/account/ssh-keys');
        return body.data.map(({ attributes }) => String(attributes.fingerprint));
    }

    async addSshKey(name: string, publicKey: string): Promise<void> {
        await this.request('POST', '/account/ssh-keys', { json: { name, public_key: publicKey } });
    }

    async removeSshKey(fingerprint: string): Promise<void> {
        await this.request('DELETE', `/account/ssh-keys/${encodeURIComponent(fingerprint)}`);
    }

    /** Own and subuser servers, plus the ones an admin role can reach (empty for everyone else). */
    async listServers(): Promise<ServerInfo[]> {
        const own = await this.serverPages({});
        // A rate limit must not look like having no servers.
        const admin = await this.serverPages({ type: 'admin-all' }).catch((error: ApiError) => {
            if (error.status === 429) {
                throw error;
            }
            return [];
        });
        return [...new Map([...own, ...admin].map((server) => [server.uuid, server])).values()];
    }

    private async serverPages(filter: Record<string, string>): Promise<ServerInfo[]> {
        const servers: ServerInfo[] = [];
        for (let page = 1; ; page++) {
            const body = await this.json<{
                data: { attributes: Record<string, unknown> }[];
                meta?: { pagination?: { total_pages?: number } };
            }>('GET', '', { query: { per_page: '100', page: String(page), ...filter } });
            servers.push(...body.data.map(({ attributes }) => serverInfo(attributes)));
            if (page >= (body.meta?.pagination?.total_pages ?? 1)) {
                return servers;
            }
        }
    }

    /** Also finds servers that an administrator can access but that are not in their own list. */
    async server(uuid: string): Promise<ServerInfo> {
        const body = await this.json<{ attributes: Record<string, unknown> }>('GET', server(uuid));
        return serverInfo(body.attributes);
    }

    async serverState(uuid: string): Promise<string> {
        const body = await this.json<{ attributes: { current_state: string } }>('GET', `${server(uuid)}/resources`, { background: true });
        return body.attributes.current_state;
    }

    async power(uuid: string, signal: PowerSignal): Promise<void> {
        await this.request('POST', `${server(uuid)}/power`, { json: { signal } });
    }

    async websocket(uuid: string): Promise<WebsocketCredentials> {
        // Its own, much smaller limit per server, which must not stall everything else.
        const body = await this.json<{ data: WebsocketCredentials }>('GET', `${server(uuid)}/websocket`, { ownLimit: true });
        const socket = this.checkNodeUrl(body.data.socket, 'ws:', 'wss:');
        return { token: body.data.token, socket: socket.toString() };
    }

    async listFiles(uuid: string, directory: string): Promise<FileEntry[]> {
        const body = await this.json<{ data: { attributes: Record<string, unknown> }[] }>('GET', `${server(uuid)}/files/list`, {
            query: { directory },
        });
        return body.data.map(({ attributes: a }) => ({
            name: String(a.name),
            size: Number(a.size) || 0,
            isFile: a.is_file === true,
            isSymlink: a.is_symlink === true,
            created: Date.parse(String(a.created_at)) || 0,
            modified: Date.parse(String(a.modified_at)) || 0,
        }));
    }

    /**
     * Reads the exact bytes of a file through a signed download URL. The panel's
     * "contents" endpoint is not used: it converts to UTF-8 and has a size limit.
     */
    async downloadFile(uuid: string, file: string): Promise<Uint8Array> {
        // The panel URL-decodes this value a second time, so protect literal "%".
        const body = await this.json<{ attributes: { url: string } }>('GET', `${server(uuid)}/files/download`, {
            query: { file: file.replaceAll('%', '%25') },
        });
        const response = await this.node(body.attributes.url, { method: 'GET' });
        return new Uint8Array(await response.arrayBuffer());
    }

    /** Writes through the panel, which limits the request size. */
    async writeFile(uuid: string, file: string, content: Uint8Array): Promise<void> {
        await this.request('POST', `${server(uuid)}/files/write`, { query: { file }, bytes: content });
    }

    /** Writes through a signed upload URL, straight to the node. */
    async uploadFile(uuid: string, directory: string, name: string, content: Uint8Array): Promise<void> {
        const body = await this.json<{ attributes: { url: string } }>('GET', `${server(uuid)}/files/upload`);
        const url = new URL(body.attributes.url);
        url.searchParams.set('directory', directory);
        const form = new FormData();
        form.append('files', new Blob([new Uint8Array(content)]), name);
        await this.node(url.toString(), { method: 'POST', body: form });
    }

    /** Streams to disk, so large files are not held in memory. */
    async downloadTo(uuid: string, file: string, destination: string, signal?: AbortSignal): Promise<void> {
        const body = await this.json<{ attributes: { url: string } }>('GET', `${server(uuid)}/files/download`, {
            query: { file: file.replaceAll('%', '%25') },
        });
        const response = await this.node(body.attributes.url, { method: 'GET' }, signal);
        await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(destination), { signal });
    }

    async uploadFrom(uuid: string, directory: string, name: string, content: Blob, signal?: AbortSignal): Promise<void> {
        const body = await this.json<{ attributes: { url: string } }>('GET', `${server(uuid)}/files/upload`);
        const url = new URL(body.attributes.url);
        url.searchParams.set('directory', directory);
        const form = new FormData();
        form.append('files', content, name);
        await this.node(url.toString(), { method: 'POST', body: form }, signal);
    }

    /** Any client API call, for AI scripts. A string body is sent as it is. */
    async raw(
        method: string,
        path: string,
        options: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal } = {},
    ): Promise<unknown> {
        const text = typeof options.body === 'string';
        const response = await this.request(method, path, {
            query: options.query,
            bytes: text ? new TextEncoder().encode(options.body as string) : undefined,
            json: text ? undefined : options.body,
            signal: options.signal,
        });
        const content = await response.text();
        if (content.length > MAX_RAW_CHARS) {
            throw new ApiError('The answer is too large for a script.', response.status);
        }
        if (!response.headers.get('Content-Type')?.includes('json')) {
            return content;
        }
        try {
            return JSON.parse(content);
        } catch {
            return content;
        }
    }

    /** Returns the name of the archive, which is written to `root`. */
    async compress(uuid: string, root: string, files: string[], name?: string): Promise<string> {
        const body = await this.json<{ attributes: { name: string } }>('POST', `${server(uuid)}/files/compress`, {
            json: { root, files, name, extension: 'tar.gz' },
            slow: true,
        });
        return String(body.attributes.name);
    }

    /** Extracts into `root`, overwriting what is there. */
    async decompress(uuid: string, root: string, file: string): Promise<void> {
        await this.request('POST', `${server(uuid)}/files/decompress`, { json: { root, file }, slow: true });
    }

    async createDirectory(uuid: string, root: string, name: string): Promise<void> {
        await this.request('POST', `${server(uuid)}/files/create-folder`, { json: { root, name } });
    }

    async deleteFiles(uuid: string, root: string, files: string[]): Promise<void> {
        await this.request('POST', `${server(uuid)}/files/delete`, { json: { root, files } });
    }

    /** `from` and `to` are relative to the server root; moving between folders is allowed. */
    async rename(uuid: string, from: string, to: string): Promise<void> {
        const strip = (path: string) => path.replace(/^\/+/, '');
        await this.request('PUT', `${server(uuid)}/files/rename`, {
            json: { root: '/', files: [{ from: strip(from), to: strip(to) }] },
        });
    }

    /** Copies a file next to itself under a name chosen by Wings. */
    async copyFile(uuid: string, location: string): Promise<void> {
        await this.request('POST', `${server(uuid)}/files/copy`, { json: { location } });
    }

    private async json<T>(method: string, path: string, init: RequestOptions = {}): Promise<T> {
        const response = await this.request(method, path, init);
        try {
            return (await response.json()) as T;
        } catch {
            throw new ApiError('The panel did not answer with JSON. Check the panel URL.', response.status);
        }
    }

    private async request(method: string, path: string, init: RequestOptions = {}): Promise<Response> {
        const url = new URL(`${this.panelUrl}/api/client${path}`);
        for (const [key, value] of Object.entries(init.query ?? {})) {
            url.searchParams.set(key, value);
        }
        const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${this.apiKey}` };
        let body: BodyInit | undefined;
        if (init.json !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(init.json);
        } else if (init.bytes !== undefined) {
            headers['Content-Type'] = 'application/octet-stream';
            body = new Uint8Array(init.bytes);
        }
        return this.send(url, { method, headers, body }, 'panel', init.slow ? TRANSFER_TIMEOUT_MS : API_TIMEOUT_MS, init);
    }

    private async acquire(): Promise<void> {
        if (this.running >= MAX_CONCURRENT) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        } else {
            this.running++;
        }
        const pause = this.pausedUntil - Date.now();
        if (pause > 0) {
            await this.sleep(pause);
        }
    }

    /** Hands the slot to the next in line. */
    private release(): void {
        const next = this.waiting.shift();
        if (next) {
            next();
        } else {
            this.running--;
        }
    }

    private noteLimit(headers: Headers): void {
        const limit = Number(headers.get('X-RateLimit-Limit'));
        const remaining = headers.get('X-RateLimit-Remaining');
        if (limit > 0 && remaining !== null) {
            this.scarceUntil = Number(remaining) < limit / 4 ? Date.now() + 60_000 : 0;
        }
    }

    private node(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
        return this.send(this.checkNodeUrl(url, 'http:', 'https:'), init, 'node', TRANSFER_TIMEOUT_MS, { signal });
    }

    private checkNodeUrl(value: string, plain: string, secure: string): URL {
        const url = new URL(value);
        if (url.protocol !== plain && url.protocol !== secure) {
            throw new ApiError('The panel returned an address with an unexpected protocol.', 0);
        }
        if (url.protocol === plain && this.panelUrl.startsWith('https:')) {
            throw new ApiError('Refusing an unencrypted node address from an HTTPS panel.', 0);
        }
        return this.rewriteUrl(url);
    }

    private async send(
        url: URL,
        init: RequestInit,
        target: 'panel' | 'node',
        timeout: number,
        options: RequestOptions = {},
    ): Promise<Response> {
        const shared = target === 'panel' && !options.ownLimit;
        const attempts = options.background ? 1 : shared ? MAX_PANEL_ATTEMPTS : MAX_ATTEMPTS;
        for (let attempt = 1; ; attempt++) {
            let response: Response;
            if (shared) {
                await this.acquire();
            }
            try {
                // Redirects are refused so credentials only reach the configured address.
                response = await this.fetchImpl(url, { ...init, redirect: 'error', signal: options.signal
                    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
                    : AbortSignal.timeout(timeout) });
            } catch (error) {
                const cause = (error as { cause?: { code?: string; message?: string } }).cause;
                const reason = cause?.code ?? cause?.message ?? (error as Error).name;
                throw new ApiError(`Could not reach the ${target} (${reason}).`, 0);
            } finally {
                if (shared) {
                    this.release();
                }
            }
            if (shared) {
                this.noteLimit(response.headers);
            }
            if (response.ok) {
                return response;
            }
            const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
            // A real panel answers "0" at the end of its window while still refusing, so the wait grows.
            const wait = Math.max(retryAfter ?? attempt, attempt - 1, 1);
            if (response.status === 429 && shared) {
                this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait * 1000);
            }
            if (response.status === 429 && attempt < attempts && wait <= MAX_RETRY_WAIT_SECONDS) {
                // Shared requests wait in acquire(), together with everything queued behind them.
                if (!shared) {
                    await this.sleep(wait * 1000);
                }
                continue;
            }
            throw new ApiError(await describe(response, target), response.status, retryAfter);
        }
    }
}

interface RequestOptions {
    signal?: AbortSignal;
    /** The node may take minutes. */
    slow?: boolean;
    /** Gives up at once when rate limited. */
    background?: boolean;
    /** The endpoint is limited separately from the rest of the API. */
    ownLimit?: boolean;
    query?: Record<string, string>;
    json?: unknown;
    bytes?: Uint8Array;
}

function serverInfo(a: Record<string, unknown>): ServerInfo {
    return {
        uuid: String(a.uuid),
        identifier: String(a.identifier),
        name: String(a.name),
        node: String(a.node),
        status: typeof a.status === 'string' ? a.status : null,
        suspended: a.is_suspended === true,
    };
}

function server(uuid: string): string {
    return `/servers/${encodeURIComponent(uuid)}`;
}

function parseRetryAfter(value: string | null): number | undefined {
    if (value === null) {
        return undefined;
    }
    const seconds = Number(value);
    if (Number.isFinite(seconds)) {
        return Math.max(0, seconds);
    }
    const date = Date.parse(value);
    return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

async function describe(response: Response, target: string): Promise<string> {
    let detail = '';
    try {
        const body = (await response.json()) as { errors?: { detail?: string }[]; error?: string };
        detail = plainText(String(body.errors?.[0]?.detail ?? body.error ?? ''), 200);
    } catch {
        // Not JSON, for example a proxy error page.
    }
    const summary: Record<number, string> = {
        401: 'The API key was rejected',
        403: 'Permission denied',
        404: 'Not found',
        413: 'The file is too large for this endpoint',
        429: 'Rate limited, try again shortly',
    };
    const text = summary[response.status] ?? `The ${target} returned an error (HTTP ${response.status})`;
    return detail ? `${text}: ${detail}` : `${text}.`;
}
