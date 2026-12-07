import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PelicanApi } from '../src/api';

// The real fetch against a local server, to check what actually goes on the wire.
const seen: { method: string; url: string; auth?: string; type: string; body: Buffer }[] = [];
let limited = false;
let base = '';

const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
        const url = request.url!;
        const body = Buffer.concat(chunks);
        seen.push({ method: request.method!, url, auth: request.headers.authorization, type: request.headers['content-type'] ?? '', body });
        if (url.includes('/files/upload')) {
            response.end(JSON.stringify({ attributes: { url: `${base}/upload/file?token=t` } }));
        } else if (url.includes('/account') && !limited) {
            limited = true;
            response.writeHead(429, { 'Retry-After': '0' }).end();
        } else if (url.includes('/account')) {
            response.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end();
        } else {
            response.writeHead(204).end();
        }
    });
});

beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

describe('over HTTP', () => {
    const bytes = new Uint8Array([0, 13, 10, 255, 32]);

    it('writes bytes unchanged', async () => {
        await new PelicanApi(base, 'key').writeFile('u', '/a b%.bin', bytes);
        const request = seen.at(-1)!;
        expect(new URL(request.url, base).searchParams.get('file')).toBe('/a b%.bin');
        expect([...request.body]).toEqual([...bytes]);
        expect(request.auth).toBe('Bearer key');
    });

    it('uploads a multipart "files" part without the key', async () => {
        await new PelicanApi(base, 'key').uploadFile('u', '/dir', 'f.bin', bytes);
        const request = seen.at(-1)!;
        expect(request.url).toBe('/upload/file?token=t&directory=%2Fdir');
        expect(request.type).toMatch(/^multipart\/form-data; boundary=/);
        expect(request.body.includes('name="files"; filename="f.bin"')).toBe(true);
        expect(request.body.includes(Buffer.from(bytes))).toBe(true);
        expect(request.auth).toBeUndefined();
    });

    it('retries after 429 and refuses redirects', async () => {
        await expect(new PelicanApi(base, 'key').account()).rejects.toThrow('Could not reach the panel');
        expect(seen.filter((r) => r.url.includes('/account'))).toHaveLength(2);
    });
});
