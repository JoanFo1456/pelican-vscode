// The two tools, shared by the MCP server and the VS Code language model tools.
import { searchOperations } from './catalog';
import { createGateway, GatewayDeps, MAX_REQUESTS } from './gateway';
import { LIMITS, runScript } from './sandbox';

export const TOOLS = [
    {
        name: 'search',
        description: 'Search the operations of the Pelican game server panel API. Returns method, path, query and body of matches.',
        inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words such as "backup create"' } }, required: ['query'] },
        annotations: { title: 'Search Pelican API', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
        name: 'execute',
        description: [
            'Run a JavaScript async function against the signed-in Pelican panel. It can change and delete game server data.',
            'Example: async () => { const s = await pelican.servers(); return s.map((x) => ({ uuid: x.uuid, name: x.name })); }',
            'Available: pelican.request(method, path, {query, body, panel}), pelican.servers(), pelican.listFiles(uuid, dir),',
            'pelican.readFile(uuid, path), pelican.writeFile(uuid, path, text), pelican.panels(), console.log. Await every call: requests still running when the function returns are dropped.',
            `Paths are relative to /api/client (use search). No other APIs exist. Limits: ${LIMITS.timeMs / 1000}s, ${MAX_REQUESTS} requests.`,
        ].join(' '),
        inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'A JavaScript async function' } }, required: ['code'] },
        annotations: { title: 'Run Pelican script', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
];

export interface ToolResult {
    text: string;
    isError: boolean;
}

export async function callTool(name: string, args: unknown, deps: GatewayDeps, signal?: AbortSignal): Promise<ToolResult> {
    const input = (args ?? {}) as { query?: unknown; code?: unknown };
    if (name === 'search') {
        return { text: JSON.stringify(searchOperations(String(input.query ?? ''))), isError: false };
    }
    if (name !== 'execute' || typeof input.code !== 'string' || input.code.length > 20_000) {
        return { text: 'Unknown tool, or no code of at most 20000 characters.', isError: true };
    }
    // Ending the run also stops requests that are still queued behind the rate limit.
    const run = new AbortController();
    const stop = () => run.abort();
    signal?.addEventListener('abort', stop);
    try {
        const outcome = await runScript(input.code, createGateway(deps, run.signal), signal);
        return { text: JSON.stringify(outcome), isError: outcome.error !== undefined };
    } finally {
        run.abort();
        signal?.removeEventListener('abort', stop);
    }
}
