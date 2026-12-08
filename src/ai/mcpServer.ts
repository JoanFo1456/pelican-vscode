import { createHash, timingSafeEqual } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { ToolResult, TOOLS } from './tools';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 1024 * 1024;

export interface McpOptions {
    token: string;
    path: string;
    version: string;
    call(name: string, args: unknown, signal: AbortSignal): Promise<ToolResult>;
}

// The pipe name comes from the token, so other accounts on this computer cannot claim it in advance.
export function pipePath(directory: string, token: string, platform = process.platform): string {
    return platform === 'win32'
        ? `\\\\.\\pipe\\pelican-vscode-${createHash('sha256').update(token).digest('hex').slice(0, 32)}`
        : join(directory, 'ai.sock');
}

// Snap installs each update in a new numbered folder; "current" keeps the setup working.
export const stableProgramPath = (path: string) => path.replace(/^(\/snap\/[^/]+)\/[^/]+\//, '$1/current/');

export async function startMcpServer(options: McpOptions): Promise<{ close(): void }> {
    const server: Server = createServer((request, response) => {
        void handle(request, response, options).catch(() => reply(response, 500));
    });
    const listen = () =>
        new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(options.path, () => {
                server.off('error', reject);
                resolve();
            });
        });
    try {
        await listen();
    } catch (error) {
        // A socket file outlives a crashed window; one that nobody answers is removed.
        if (process.platform === 'win32' || (error as { code?: string }).code !== 'EADDRINUSE' || (await answers(options.path))) {
            throw error;
        }
        await unlink(options.path);
        await listen();
    }
    return {
        close: () => {
            server.close();
            server.closeAllConnections();
        },
    };
}

function answers(path: string): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect(path, () => {
            socket.destroy();
            resolve(true);
        });
        socket.on('error', () => resolve(false));
    });
}

function reply(response: ServerResponse, status: number, body?: unknown): void {
    response.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function handle(request: IncomingMessage, response: ServerResponse, options: McpOptions): Promise<void> {
    const given = Buffer.from(request.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${options.token}`);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return reply(response, 401);
    }
    if (request.url !== '/mcp') {
        return reply(response, 404);
    }
    if (request.method !== 'POST') {
        return reply(response, 405);
    }
    if (!request.headers['content-type']?.startsWith('application/json')) {
        return reply(response, 415);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) {
            return reply(response, 413);
        }
        chunks.push(chunk as Buffer);
    }
    let message: { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown; protocolVersion?: unknown } };
    try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        return reply(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        return reply(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    const { id, method, params } = message;
    if (id === undefined) {
        return reply(response, 202);
    }
    const result = (value: unknown) => reply(response, 200, { jsonrpc: '2.0', id, result: value });
    switch (method) {
        case 'initialize': {
            const asked = String(params?.protocolVersion);
            return result({
                protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
                capabilities: { tools: {} },
                serverInfo: { name: 'pelican', version: options.version },
            });
        }
        case 'ping':
            return result({});
        case 'tools/list':
            return result({ tools: TOOLS });
        case 'tools/call': {
            const abort = new AbortController();
            response.on('close', () => abort.abort());
            const outcome = await options.call(String(params?.name), params?.arguments, abort.signal);
            return result({ content: [{ type: 'text', text: outcome.text }], isError: outcome.isError });
        }
        default:
            return reply(response, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
}
