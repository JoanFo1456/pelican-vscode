// Started by the AI tool: relays MCP over stdio to the VS Code window that serves the pipe.
const { readFileSync } = require('node:fs');
const { request } = require('node:http');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const UNREACHABLE = 'VS Code is not reachable. Open or focus a VS Code window with Pelican AI access enabled.';
const pending = new Map();

// Read on every message, so a new token or pipe is picked up without restarting the AI tool.
const connection = () => {
    try {
        return JSON.parse(readFileSync(join(__dirname, 'ai.json'), 'utf8'));
    } catch {
        return undefined;
    }
};

const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');

function offline({ id, method, params }) {
    const reply = (result) => write({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
        return reply({ protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'pelican', version: '0' } });
    }
    if (method === 'ping') {
        return reply({});
    }
    if (method === 'tools/list') {
        return reply({ tools: connection()?.tools ?? [] });
    }
    if (method === 'tools/call') {
        return reply({ content: [{ type: 'text', text: UNREACHABLE }], isError: true });
    }
    write({ jsonrpc: '2.0', id, error: { code: -32000, message: UNREACHABLE } });
}

function forward(message) {
    const target = connection();
    if (!target) {
        return offline(message);
    }
    const body = JSON.stringify(message);
    const outgoing = request(
        {
            socketPath: target.path,
            path: '/mcp',
            method: 'POST',
            headers: {
                Authorization: `Bearer ${target.token}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        },
        (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
                pending.delete(message.id);
                if (response.statusCode !== 200) {
                    return offline(message);
                }
                write(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            });
        },
    );
    outgoing.on('error', () => {
        if (pending.delete(message.id)) {
            offline(message);
        }
    });
    pending.set(message.id, outgoing);
    outgoing.end(body);
}

createInterface({ input: process.stdin }).on('line', (line) => {
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        return;
    }
    if (message?.method === 'notifications/cancelled') {
        const running = pending.get(message.params?.requestId);
        pending.delete(message.params?.requestId);
        running?.destroy();
    } else if (message?.id !== undefined && message.method) {
        forward(message);
    }
});
