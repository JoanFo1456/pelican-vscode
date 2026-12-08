import { timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { ToolResult, TOOLS } from './tools';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 1024 * 1024;

export interface McpOptions {
    token: string;
    port: number;
    version: string;
    call(name: string, args: unknown, signal: AbortSignal): Promise<ToolResult>;
}

export async function startMcpServer(options: McpOptions): Promise<{ port: number; close(): void }> {
    const server: Server = createServer((request, response) => {
        void handle(request, response, (server.address() as AddressInfo).port, options).catch(() => reply(response, 500));
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, '127.0.0.1', () => resolve());
    });
    return {
        port: (server.address() as AddressInfo).port,
        close: () => {
            server.close();
            server.closeAllConnections();
        },
    };
}

// Stays below the range Windows hands out and reserves blocks of after reboots.
const randomPort = () => 20000 + Math.floor(Math.random() * 20000);

// A remembered port that is merely busy belongs to another window, so only a forbidden one is replaced.
export async function startOnUsablePort(
    options: McpOptions,
    start = startMcpServer,
): Promise<{ port: number; close(): void }> {
    let port = options.port || randomPort();
    for (let attempt = 1; ; attempt++) {
        try {
            return await start({ ...options, port });
        } catch (error) {
            const code = (error as { code?: string }).code;
            const retry = code === 'EACCES' || (code === 'EADDRINUSE' && port !== options.port);
            if (!retry || attempt === 5) {
                throw error;
            }
            port = randomPort();
        }
    }
}

function reply(response: ServerResponse, status: number, body?: unknown): void {
    response.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function handle(request: IncomingMessage, response: ServerResponse, port: number, options: McpOptions): Promise<void> {
    // DNS rebinding: a web page reaching loopback sends an Origin or a foreign Host.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host ?? '') || request.headers.origin !== undefined) {
        return reply(response, 403);
    }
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
