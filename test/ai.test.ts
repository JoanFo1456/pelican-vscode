import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PelicanApi } from '../src/api';
import { OPERATIONS, searchOperations } from '../src/ai/catalog';
import { createGateway, GatewayDeps, MAX_REQUESTS, RawApi } from '../src/ai/gateway';
import { pipePath, stableProgramPath, startMcpServer } from '../src/ai/mcpServer';
import { LIMITS, runScript } from '../src/ai/sandbox';
import { callTool, TOOLS } from '../src/ai/tools';

const SECRET = `pacc_${'s'.repeat(40)}`;

function setup(answer: unknown = { ok: true }) {
    const raw = vi.fn(async (_method: string, _path: string, _options: unknown) => answer);
    const log: string[] = [];
    const deps: GatewayDeps = { panels: () => ['p.example'], api: async () => ({ raw }) as RawApi, log: (m) => log.push(m) };
    const run = async (code: string, limits = LIMITS) => runScript(code, createGateway(deps), undefined, limits);
    return { raw, log, deps, run };
}

describe('sandbox', () => {
    it('runs a function with the pelican client and returns its result and logs', async () => {
        const t = setup({ data: [{ attributes: { uuid: 'u1', name: 'Lobby' } }] });
        const out = await t.run(`async () => { const s = await pelican.servers(); console.log('found', s.length); return s.map((x) => x.name); };`);
        expect(out).toEqual({ result: '["Lobby"]', logs: 'found 1\n' });
        expect(t.log).toEqual(['AI GET p.example / {"per_page":"100"}']);
    });

    it('has nothing of Node or the extension', async () => {
        const out = await setup().run(`async () => [typeof process, typeof require, typeof module, typeof fetch, typeof XMLHttpRequest,
            typeof WebSocket, typeof Buffer, typeof globalThis.__call, typeof globalThis.__log, typeof Deno, typeof std, typeof os]`);
        expect(JSON.parse(out.result!)).toEqual(Array(12).fill('undefined'));
    });

    it.each([
        `async () => this.constructor.constructor('return process')()`,
        `async () => pelican.request.constructor('return process')()`,
        `async () => console.log.constructor.constructor('return require')()`,
        `async () => (async () => {}).constructor('return process.env')()`,
        `async () => (await import('node:fs')).readdirSync('/')`,
        `async () => { try { await pelican.request('GET', 'x'); } catch (e) { return e.constructor.constructor('return process')(); } }`,
        `async () => 1); process.exit(); (async () => 1`,
    ])('cannot escape: %s', async (code) => {
        const out = await setup().run(code);
        expect(out.error).toBeDefined();
        expect(out.result).toBeUndefined();
    });

    it('keeps nothing between runs and cannot pollute the extension', async () => {
        const t = setup();
        await t.run(`async () => { Object.prototype.polluted = 1; globalThis.kept = 1; }`);
        expect(({} as { polluted?: number }).polluted).toBeUndefined();
        expect((await t.run(`async () => [typeof kept, typeof ({}).polluted]`)).result).toBe('["undefined","undefined"]');
    });

    it('stops endless computing, waiting, recursion and memory use', async () => {
        const t = setup();
        const short = { ...LIMITS, timeMs: 1500, sliceMs: 300, memoryBytes: 8 * 1024 * 1024 };
        expect((await t.run(`async () => { for (;;) {} }`, short)).error).toContain('too long');
        expect((await t.run(`async () => { await null; for (;;) {} }`, short)).error).toContain('too long');
        expect((await t.run(`async () => new Promise(() => {})`, short)).error).toContain('never happen');
        expect((await t.run(`async () => { const f = () => f(); return f(); }`, short)).error).toBeDefined();
        expect((await t.run(`async () => { const a = []; for (;;) a.push('x'.repeat(100000)); }`, short)).error).toBeDefined();
        t.raw.mockImplementation(() => new Promise(() => {}));
        expect((await t.run(`async () => pelican.request('GET', '/account')`, short)).error).toContain('too long');
    }, 30_000);

    it('releases the engine cleanly', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const t = setup();
        await t.run(`async () => pelican.panels()`);
        await t.run(`async () => { await pelican.panels(); throw new Error('x'); }`);
        await t.run(`not javascript (`);
        await t.run(`async () => { pelican.panels(); return 1; }`);
        const output = [...errors.mock.calls, ...warnings.mock.calls].join(' ');
        errors.mockRestore();
        warnings.mockRestore();
        expect(output).not.toContain('Assertion');
    });

    it('caps results and logs', async () => {
        const out = await setup().run(`async () => { for (let i = 0; i < 1000; i++) console.log('x'.repeat(1000)); return 'y'.repeat(100000); }`);
        expect(out.result!.length).toBeLessThan(LIMITS.resultChars + 100);
        expect(out.logs.length).toBeLessThan(LIMITS.logChars + 100);
        expect(out.result).toContain('truncated');
    });
});

describe('gateway', () => {
    const call = (t: ReturnType<typeof setup>, method: string, path: string, options?: object) =>
        createGateway(t.deps)('request', [method, path, options]);

    it.each([
        ['GET', '/account/api-keys'],
        ['POST', '/account/api-keys'],
        ['GET', '/Account/API-Keys/'],
        ['POST', '/account/ssh-keys'],
        ['PUT', '/account/password'],
        ['PUT', '/account/email'],
        ['GET', '/servers/u/websocket'],
        ['GET', '/servers/u/files/download'],
        ['GET', '/servers/u/files/upload/'],
        ['GET', '/servers/u/backups/b/download'],
        ['GET', '/servers/../account/api-keys'],
        ['GET', '/account/%61pi-keys'],
        ['GET', '//evil.example/x'],
        ['GET', '/account?x=1'],
        ['GET', 'https://evil.example'],
        ['PATCH', '/account'],
    ])('refuses %s %s', async (method, path) => {
        const t = setup();
        await expect(call(t, method, path)).rejects.toThrow();
        expect(t.raw).not.toHaveBeenCalled();
    });

    it('refuses method overrides and unknown panels', async () => {
        const t = setup();
        await expect(call(t, 'POST', '/servers/u/power', { query: { _method: 'DELETE' } })).rejects.toThrow('_method');
        await expect(call(t, 'POST', '/servers/u/power', { body: { _method: 'DELETE' } })).rejects.toThrow('_method');
        await expect(call(t, 'POST', '/servers/u/power', { query: { ' .method': 'DELETE' } })).rejects.toThrow('_method');
        await expect(call(t, 'GET', '/account', { panel: 'other.example' })).rejects.toThrow('signed-in panel');
        expect(t.raw).not.toHaveBeenCalled();
    });

    it('never passes API keys on to the script', async () => {
        const t = setup({ meta: { secret_token: SECRET }, list: [`key=${SECRET}`] });
        expect(JSON.stringify(await call(t, 'GET', '/account'))).not.toContain('ssssssssss');
    });

    it('limits the number of requests of one run', async () => {
        const t = setup();
        const out = await t.run(
            `async () => { let n = 0; try { for (;;) { await pelican.request('GET', '/account'); n++; } } catch (e) { return [n, e.message]; } }`,
        );
        expect(JSON.parse(out.result!)[0]).toBe(MAX_REQUESTS);
    });

    it('reaches only the client API with the real client, without exposing the key', async () => {
        const calls: [string, RequestInit][] = [];
        const api = new PelicanApi('https://p.example', SECRET, {
            fetch: async (url, init) => {
                calls.push([String(url), init!]);
                return new Response('text content', { headers: { 'Content-Type': 'text/plain' } });
            },
        });
        const deps: GatewayDeps = { panels: () => ['p.example'], api: async () => api, log: () => {} };
        const code = `async () => { await pelican.writeFile('u', '/a b', 'hi'); return pelican.readFile('u', '/a b'); }`;
        const out = await callTool('execute', { code }, deps);
        expect(JSON.parse(out.text).result).toBe('"text content"');
        expect(calls.map(([url]) => url)).toEqual([
            'https://p.example/api/client/servers/u/files/write?file=%2Fa+b',
            'https://p.example/api/client/servers/u/files/contents?file=%2Fa+b',
        ]);
        expect(Buffer.from(calls[0]![1].body as Uint8Array).toString()).toBe('hi');
        expect(out.text).not.toContain('ssss');
    });
});

describe('tools', () => {
    it('marks execute as destructive and search as read only', () => {
        expect(TOOLS.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint])).toEqual([
            ['search', true, false],
            ['execute', false, true],
        ]);
    });

    it('finds operations', () => {
        expect(searchOperations('create backup')[0]).toMatchObject({ method: 'POST', path: '/servers/{server}/backups' });
        expect(searchOperations('zzz')).toEqual([]);
        expect(OPERATIONS.some((o) => /api-keys|websocket|\/download|\/upload/.test(o.path))).toBe(false);
    });

    it('contributes the same two tools to VS Code, only when enabled', () => {
        const { contributes } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(contributes.languageModelTools.map((t: { name: string }) => t.name)).toEqual(['pelican_search', 'pelican_execute']);
        expect(contributes.languageModelTools.every((t: { when: string }) => t.when === 'pelican.aiEnabled')).toBe(true);
    });
});

describe('MCP server', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pel-'));
    const path = pipePath(directory, `tok${process.pid}`);
    const options = { token: 'tok', path, version: '1', call: async (name: string) => ({ text: name, isError: false }) };
    let server: { close(): void };
    beforeAll(async () => {
        server = await startMcpServer(options);
    });
    afterAll(() => {
        server.close();
        rmSync(directory, { recursive: true, force: true });
    });

    function send(body: unknown, headers: Record<string, string> = {}, method = 'POST') {
        return new Promise<{ status: number; body: any }>((resolve, reject) => {
            const options = {
                socketPath: path,
                agent: false,
                path: '/mcp',
                method,
                headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json', ...headers },
            };
            const req = httpRequest(options, (res) => {
                let text = '';
                res.on('data', (c) => (text += c));
                res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : undefined }));
            });
            req.on('error', reject);
            req.end(JSON.stringify(body));
        });
    }
    const rpc = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: 1, method, params });

    it('speaks MCP', async () => {
        expect((await send(rpc('initialize', { protocolVersion: '2025-03-26' }))).body.result.protocolVersion).toBe('2025-03-26');
        expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
        expect((await send(rpc('tools/list'))).body.result.tools.map((t: { name: string }) => t.name)).toEqual(['search', 'execute']);
        expect((await send(rpc('tools/call', { name: 'search', arguments: {} }))).body.result.content[0].text).toBe('search');
        expect((await send(rpc('nope'))).body.error.code).toBe(-32601);
        expect((await send({}, {}, 'GET')).status).toBe(405);
    });

    it('refuses the wrong token and other content types', async () => {
        expect((await send(rpc('ping'), { Authorization: 'Bearer nope' })).status).toBe(401);
        expect((await send(rpc('ping'), { Authorization: '' })).status).toBe(401);
        expect((await send(rpc('ping'), { 'Content-Type': 'text/plain' })).status).toBe(415);
    });

    it.skipIf(process.platform === 'win32')('takes over the socket a crashed window left behind', async () => {
        const stale = join(directory, 'stale.sock');
        const crashed = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(stale)}, () => console.log('up'))`]);
        await new Promise((resolve) => crashed.stdout.once('data', resolve));
        const exited = new Promise((resolve) => crashed.once('exit', resolve));
        crashed.kill('SIGKILL');
        await exited;
        expect(existsSync(stale)).toBe(true);
        (await startMcpServer({ ...options, path: stale })).close();
    });

    it('keeps a Snap setup working across updates', () => {
        expect(stableProgramPath('/snap/code/181/usr/share/code/code')).toBe('/snap/code/current/usr/share/code/code');
        expect(stableProgramPath('/usr/share/code/code')).toBe('/usr/share/code/code');
    });

    it('leaves the pipe to the window that has it', async () => {
        await expect(startMcpServer(options)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    });

    it('is reachable through the bridge, and says so when it is not', async () => {
        copyFileSync(new URL('../bridge/bridge.js', import.meta.url), join(directory, 'bridge.js'));
        const child = spawn(process.execPath, [join(directory, 'bridge.js')]);
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        const ask = async (method: string, params?: unknown) => {
            child.stdin.write(JSON.stringify(rpc(method, params)) + '\n');
            return JSON.parse((await lines.next()).value).result;
        };
        try {
            expect((await ask('tools/call', { name: 'search' })).isError).toBe(true);
            writeFileSync(join(directory, 'ai.json'), JSON.stringify({ path, token: 'tok' }));
            expect((await ask('tools/call', { name: 'search' })).content[0].text).toBe('search');
        } finally {
            child.kill();
        }
    });
});
