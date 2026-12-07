import { describe, expect, it, vi } from 'vitest';
import { ApiError, exchangeCode, ServerInfo } from '../src/api';
import { handleOpenLink, OpenLinkDeps, parseOpenLink, PENDING_LIFETIME_MS, shouldResume } from '../src/openLink';

const uuid = '0b9c1f2e-1111-4222-8333-944455556666';
const code = 'a'.repeat(48);
const query = (panel: string, server = uuid, secret = code) => `panel=${panel}&server=${server}&code=${secret}`;
const info: ServerInfo = { uuid, identifier: '0b9c1f2e', name: 'Lobby', node: 'n1', status: null, suspended: false };
const link = { panelUrl: 'https://panel.example.com', server: uuid, code };

describe('parseOpenLink', () => {
    it('reads a link, encoded or already decoded', () => {
        expect(parseOpenLink('/open', query('https%3A%2F%2Fpanel.example.com'))).toEqual(link);
        expect(parseOpenLink('/open', query('https://panel.example.com/'))).toEqual(link);
    });

    it('allows plain http only on this computer', () => {
        expect(parseOpenLink('/open', query('http://localhost:8080')).panelUrl).toBe('http://localhost:8080');
        expect(parseOpenLink('/open', query('http://127.0.0.1')).panelUrl).toBe('http://127.0.0.1');
        for (const panel of ['http://panel.example.com', 'http://localhost.example.com', 'http://192.168.1.5']) {
            expect(() => parseOpenLink('/open', query(panel))).toThrow('HTTPS');
        }
    });

    it('rejects anything else that is off', () => {
        for (const panel of ['', 'panel.example.com', 'ftp://x', 'file:///etc', 'https://user:pw@panel.example.com']) {
            expect(() => parseOpenLink('/open', query(panel))).toThrow();
        }
        expect(() => parseOpenLink('/other', query('https://p.example'))).toThrow();
        expect(() => parseOpenLink('/open', query('https://p.example', '../account'))).toThrow('server');
        expect(() => parseOpenLink('/open', query('https://p.example', uuid, 'short'))).toThrow('code');
        expect(() => parseOpenLink('/open', 'panel=https://p.example')).toThrow();
    });
});

function deps(overrides: Partial<OpenLinkDeps> = {}) {
    let stored = false;
    const api = { server: async () => info };
    return {
        api: vi.fn(async () => (stored ? api : undefined)),
        confirm: vi.fn(async () => true),
        exchange: vi.fn(async () => ({ apiKey: 'pacc_secret', username: 'joan' })),
        save: vi.fn(async () => {
            stored = true;
        }),
        open: vi.fn(async () => {}),
        ...overrides,
    };
}

describe('handleOpenLink', () => {
    it('just opens the server when already signed in', async () => {
        const d = deps({ api: vi.fn(async () => ({ server: async () => info })) });
        await handleOpenLink(link, d);
        expect(d.open).toHaveBeenCalledWith('panel.example.com', info);
        expect(d.confirm).not.toHaveBeenCalled();
        expect(d.exchange).not.toHaveBeenCalled();
    });

    it('confirms, exchanges, stores and opens', async () => {
        const d = deps();
        await handleOpenLink(link, d);
        expect(d.confirm).toHaveBeenCalledWith(link.panelUrl);
        expect(d.exchange).toHaveBeenCalledWith(link);
        expect(d.save).toHaveBeenCalledWith(link.panelUrl, 'pacc_secret');
        expect(d.open).toHaveBeenCalledWith('panel.example.com', info, 'Pelican: signed in as joan.');
    });

    it('sends nothing without confirmation', async () => {
        const d = deps({ confirm: vi.fn(async () => false) });
        await handleOpenLink(link, d);
        expect(d.exchange).not.toHaveBeenCalled();
        expect(d.save).not.toHaveBeenCalled();
        expect(d.open).not.toHaveBeenCalled();
    });

    it('offers to sign in again only when the stored key is rejected', async () => {
        const failing = (status: number) =>
            vi.fn(async () => ({
                server: async (): Promise<ServerInfo> => {
                    throw new ApiError('no', status);
                },
            }));
        const forbidden = deps({ api: failing(403) });
        await expect(handleOpenLink(link, forbidden)).rejects.toThrow('no');
        expect(forbidden.confirm).not.toHaveBeenCalled();

        const revoked = deps({ api: failing(401), confirm: vi.fn(async () => false) });
        await handleOpenLink(link, revoked);
        expect(revoked.confirm).toHaveBeenCalled();
    });
});

describe('exchangeCode', () => {
    it('posts the code in the body, never in the address, and refuses redirects', async () => {
        const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ api_key: 'pacc_abc', username: 'joan' }));
        await expect(exchangeCode('https://p.example/panel', uuid, code, fetch)).resolves.toEqual({ apiKey: 'pacc_abc', username: 'joan' });
        const [url, init] = fetch.mock.calls[0]!;
        expect(url).toBe('https://p.example/panel/vscode-open/exchange');
        expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
        expect(JSON.parse(init!.body as string)).toEqual({ server: uuid, code });
    });

    it('explains failures and rejects other kinds of key', async () => {
        const answer = (response: Response) => exchangeCode('https://p.example', uuid, code, async () => response);
        await expect(answer(Response.json({ errors: [{ detail: 'Expired.' }] }, { status: 403 }))).rejects.toThrow('Expired.');
        await expect(answer(new Response('', { status: 404 }))).rejects.toThrow('plugin');
        await expect(answer(Response.json({ api_key: 'papp_abc' }))).rejects.toThrow('did not return');
    });
});

describe('shouldResume', () => {
    const pending = { uri: 'pelican://p/x', at: 1000 };

    it('finishes a recent open only in the window that has the folder', () => {
        expect(shouldResume(pending, ['pelican://p/x'], 2000)).toBe(true);
        expect(shouldResume(pending, [], 2000)).toBe(false);
        expect(shouldResume(pending, ['pelican://p/x'], 1000 + PENDING_LIFETIME_MS)).toBe(false);
        expect(shouldResume(undefined, [], 0)).toBe(false);
    });
});
