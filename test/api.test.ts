import { describe, expect, it, vi } from 'vitest';
import { ApiError, isInsecureRemote, normalizePanelUrl, PelicanApi } from '../src/api';

const KEY = 'pacc_secret';

function setup(...responses: (Response | Error)[]) {
    const calls: { url: URL; init: RequestInit }[] = [];
    const sleep = vi.fn(async () => undefined);
    const api = new PelicanApi('https://panel.example/sub', KEY, {
        sleep,
        fetch: (async (url: URL, init: RequestInit) => {
            calls.push({ url: new URL(url), init });
            const next = responses.shift()!;
            if (next instanceof Error) {
                throw next;
            }
            return next;
        }) as typeof fetch,
    });
    return { api, calls, sleep };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string> | undefined)?.[name];

describe('panel URL', () => {
    it('normalizes input', () => {
        expect(normalizePanelUrl(' panel.example/ ')).toBe('https://panel.example');
        expect(normalizePanelUrl('http://localhost:18080/api/client/')).toBe('http://localhost:18080');
        expect(() => normalizePanelUrl('ftp://x')).toThrow();
        expect(() => normalizePanelUrl('https://a:b@x')).toThrow();
    });

    it('flags plain http only for remote hosts', () => {
        expect(isInsecureRemote('http://panel.example')).toBe(true);
        expect(isInsecureRemote('http://127.example.com')).toBe(true);
        for (const url of ['http://localhost:1', 'http://127.0.0.1', 'http://[::1]:8', 'https://panel.example']) {
            expect(isInsecureRemote(url)).toBe(false);
        }
    });
});

describe('PelicanApi', () => {
    it('follows pagination and authenticates against the configured panel', async () => {
        const page = (uuid: string) => json({ data: [{ attributes: { uuid, name: uuid } }], meta: { pagination: { total_pages: 2 } } });
        const { api, calls } = setup(page('a'), page('b'));
        expect((await api.listServers()).map((s) => s.uuid)).toEqual(['a', 'b']);
        expect(calls[1]!.url.href).toBe('https://panel.example/sub/api/client?per_page=100&page=2');
        expect(header(calls[0]!.init, 'Authorization')).toBe(`Bearer ${KEY}`);
        expect(calls[0]!.init.redirect).toBe('error');
    });

    it('waits for Retry-After on 429', async () => {
        const { api, sleep } = setup(json({}, 429, { 'Retry-After': '7' }), json({ attributes: { username: 'u' } }));
        expect(await api.account()).toEqual({ username: 'u' });
        expect(sleep).toHaveBeenCalledWith(7000);
    });

    it('gives up on a long Retry-After', async () => {
        const { api, sleep } = setup(json({}, 429, { 'Retry-After': '600' }));
        await expect(api.account()).rejects.toMatchObject({ status: 429, retryAfter: 600 });
        expect(sleep).not.toHaveBeenCalled();
    });

    it('explains permission errors', async () => {
        const { api } = setup(json({ errors: [{ detail: 'This action is unauthorized.' }] }, 403));
        await expect(api.deleteFiles('u', '/', ['x'])).rejects.toThrow('Permission denied: This action is unauthorized.');
    });

    it('does not leak URLs or keys in network errors', async () => {
        const failure = new TypeError(`fetch failed for https://x/?token=abc ${KEY}`, { cause: { code: 'ECONNREFUSED' } });
        const { api } = setup(failure);
        const error = await api.account().catch((e: ApiError) => e);
        expect((error as ApiError).message).toBe('Could not reach the panel (ECONNREFUSED).');
    });

    it('downloads without sending the API key to the node, and protects "%"', async () => {
        const { api, calls } = setup(json({ attributes: { url: 'https://node:8080/download/file?token=t' } }), new Response(new Uint8Array([0, 255])));
        expect([...(await api.downloadFile('u', '/a%41.bin'))]).toEqual([0, 255]);
        expect(calls[0]!.url.searchParams.get('file')).toBe('/a%2541.bin');
        expect(header(calls[1]!.init, 'Authorization')).toBeUndefined();
    });

    it('uploads as multipart with the target directory', async () => {
        const { api, calls } = setup(json({ attributes: { url: 'https://node:8080/upload/file?token=t' } }), new Response(null));
        await api.uploadFile('u', '/a b', 'f.bin', new Uint8Array(3));
        expect(calls[1]!.url.searchParams.get('directory')).toBe('/a b');
        expect(calls[1]!.url.searchParams.get('token')).toBe('t');
        const file = (calls[1]!.init.body as FormData).get('files') as File;
        expect([file.name, file.size]).toEqual(['f.bin', 3]);
    });

    it('refuses unencrypted node addresses from an https panel', async () => {
        const { api } = setup(json({ data: { token: 't', socket: 'ws://node/ws' } }));
        await expect(api.websocket('u')).rejects.toThrow('unencrypted');
    });

    it('writes raw bytes', async () => {
        const { api, calls } = setup(new Response(null, { status: 204 }));
        await api.writeFile('u', '/x y', new Uint8Array([1, 2]));
        expect(calls[0]!.url.searchParams.get('file')).toBe('/x y');
        expect(header(calls[0]!.init, 'Content-Type')).toBe('application/octet-stream');
        expect([...(calls[0]!.init.body as Uint8Array)]).toEqual([1, 2]);
    });
});
