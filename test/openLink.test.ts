import { describe, expect, it, vi } from 'vitest';
import { ApiError, deviceLabel, exchangeCode, PelicanApi, plainText, ServerInfo } from '../src/api';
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

const NEW_KEY = 'pacc_NEWNEWNEWNEsecret';
const OLD_ID = 'pacc_OLDOLDOLDOL';

function client(keyIdentifier: string) {
    return { keyIdentifier, server: vi.fn(async () => info), revokeKey: vi.fn(async (_identifier: string) => {}) };
}

function deps(overrides: Partial<OpenLinkDeps> = {}) {
    const fresh = client('pacc_NEWNEWNEWNE');
    const events: string[] = [];
    return {
        fresh,
        events,
        api: vi.fn(async (): Promise<ReturnType<typeof client> | undefined> => undefined),
        confirm: vi.fn(async () => true),
        exchange: vi.fn(async () => ({ apiKey: NEW_KEY, username: 'joan' })),
        connect: vi.fn(() => fresh),
        confirmAccount: vi.fn(async (_url: string, _user: string, _server: string) => {
            events.push('asked');
            return true;
        }),
        linkKey: vi.fn((): string | undefined => undefined),
        save: vi.fn(async () => {
            events.push('saved');
        }),
        open: vi.fn(async () => {}),
        ...overrides,
    };
}

describe('handleOpenLink', () => {
    it('just opens the server when already signed in', async () => {
        const d = deps({ api: vi.fn(async () => client(OLD_ID)) });
        await handleOpenLink(link, d);
        expect(d.open).toHaveBeenCalledWith('panel.example.com', info, undefined, undefined);
        expect(d.confirm).not.toHaveBeenCalled();
        expect(d.exchange).not.toHaveBeenCalled();
    });

    it('asks which account before saving the key', async () => {
        const d = deps();
        await handleOpenLink(link, d);
        expect(d.connect).toHaveBeenCalledWith(link.panelUrl, NEW_KEY);
        expect(d.confirmAccount).toHaveBeenCalledWith(link.panelUrl, 'joan', 'Lobby');
        expect(d.events).toEqual(['asked', 'saved']);
        expect(d.save).toHaveBeenCalledWith(link.panelUrl, NEW_KEY);
        expect(d.open).toHaveBeenCalledWith('panel.example.com', info, 'Pelican: signed in as joan.', undefined);
        expect(d.fresh.revokeKey).not.toHaveBeenCalled();
    });

    it('revokes the new key and saves nothing when the account is declined', async () => {
        const d = deps({ confirmAccount: vi.fn(async () => false) });
        await handleOpenLink(link, d);
        expect(d.fresh.revokeKey).toHaveBeenCalledWith('pacc_NEWNEWNEWNE');
        expect(d.save).not.toHaveBeenCalled();
        expect(d.open).not.toHaveBeenCalled();
    });

    it('revokes the new key when anything fails before it is saved', async () => {
        const d = deps();
        d.fresh.server.mockRejectedValueOnce(new ApiError('Not found.', 404));
        await expect(handleOpenLink(link, d)).rejects.toThrow('Not found.');
        expect(d.fresh.revokeKey).toHaveBeenCalled();
        expect(d.save).not.toHaveBeenCalled();
    });

    it('says so when a declined key cannot be revoked', async () => {
        const d = deps({ confirmAccount: vi.fn(async () => false) });
        d.fresh.revokeKey.mockRejectedValueOnce(new ApiError('offline', 0));
        await expect(handleOpenLink(link, d)).rejects.toThrow('API Keys');
    });

    it('sends nothing without the first confirmation', async () => {
        const d = deps({ confirm: vi.fn(async () => false) });
        await handleOpenLink(link, d);
        expect(d.exchange).not.toHaveBeenCalled();
        expect(d.save).not.toHaveBeenCalled();
        expect(d.open).not.toHaveBeenCalled();
    });

    const stale = (status: number) => {
        const old = client(OLD_ID);
        old.server.mockRejectedValue(new ApiError('no', status));
        return old;
    };

    it('offers to sign in again only when the stored key is rejected', async () => {
        const forbidden = deps({ api: vi.fn(async () => stale(403)) });
        await expect(handleOpenLink(link, forbidden)).rejects.toThrow('no');
        expect(forbidden.confirm).not.toHaveBeenCalled();

        const revoked = deps({ api: vi.fn(async () => stale(401)), confirm: vi.fn(async () => false) });
        await handleOpenLink(link, revoked);
        expect(revoked.confirm).toHaveBeenCalled();
    });

    it('revokes the key an earlier link left on this device', async () => {
        const d = deps({ linkKey: vi.fn(() => OLD_ID) });
        await handleOpenLink(link, d);
        expect(d.linkKey).toHaveBeenCalledWith('panel.example.com');
        expect(d.fresh.revokeKey).toHaveBeenCalledWith(OLD_ID);

        const gone = deps({ linkKey: vi.fn(() => OLD_ID) });
        gone.fresh.revokeKey.mockRejectedValueOnce(new ApiError('Not found.', 404));
        await handleOpenLink(link, gone);
        expect(gone.open).toHaveBeenCalled();
    });
});

describe('file and folder links', () => {
    const parse = (extra: string) => parseOpenLink('/open', `${query('https://panel.example.com')}&${extra}`).target;
    const encoded = (path: string) => Buffer.from(path).toString('base64url');

    it('carries a relative path with any ordinary characters', () => {
        expect(parse(`file=${encoded('config/a & b+c?.yml')}`)).toEqual({ path: 'config/a & b+c?.yml', isFile: true });
        expect(parse(`folder=${encoded('plugins/Essentials')}`)).toEqual({ path: 'plugins/Essentials', isFile: false });
    });

    it('rejects paths that could leave the server folder', () => {
        for (const path of ['/etc/passwd', '../x', 'a/../../x', 'a/./b', 'a//b', 'a/', 'a\\..\\b', 'a\nb', 'a\u202eb']) {
            expect(() => parse(`file=${encoded(path)}`), JSON.stringify(path)).toThrow('path');
        }
        expect(() => parse('file=%2e%2e')).toThrow('path');
        expect(() => parse('file=')).toThrow('path');
        expect(() => parse(`folder=${Buffer.from([0xff, 0xfe]).toString('base64url')}`)).toThrow('path');
    });

    it('is passed on after signing in', async () => {
        const target = { path: 'server.properties', isFile: true };
        const d = deps();
        await handleOpenLink({ ...link, target }, d);
        expect(d.open).toHaveBeenCalledWith('panel.example.com', info, 'Pelican: signed in as joan.', target);
    });
});

describe('panel text', () => {
    it('cannot form links or carry control characters, and is capped', () => {
        expect(plainText('[Click](command:x)\n\u202eevil\x07')).toBe('Clickcommand:x evil');
        expect(plainText('a'.repeat(500))).toHaveLength(100);
        expect(plainText('a'.repeat(500), 20)).toHaveLength(20);
    });

    it('is cleaned in error details', async () => {
        const detail = { errors: [{ detail: '[x](https://evil.example)' }] };
        const api = new PelicanApi('https://p.example', 'k', { fetch: async () => Response.json(detail, { status: 403 }) });
        await expect(api.account()).rejects.toThrow('Permission denied: xhttps://evil.example');
        await expect(exchangeCode('https://p.example', uuid, code, 'pc', async () => Response.json(detail, { status: 403 }))).rejects.toThrow(
            /^xhttps:\/\/evil\.example$/,
        );
    });

    it('builds a device label the panel accepts, from the machine name only', () => {
        expect(deviceLabel('DESKTOP-1.corp.example.com')).toBe('DESKTOP-1');
        expect(deviceLabel("Ann's <PC>")).toBe('Anns PC');
        expect(deviceLabel('x'.repeat(200))).toHaveLength(64);
        expect(deviceLabel('\u30d1\u30bd')).toBe('unknown device');
    });
});

describe('revokeKey', () => {
    it('deletes the key by identifier', async () => {
        const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(null, { status: 204 }));
        const api = new PelicanApi('https://p.example', NEW_KEY, { fetch });
        expect(api.keyIdentifier).toBe('pacc_NEWNEWNEWNE');
        await api.revokeKey(api.keyIdentifier);
        expect(String(fetch.mock.calls[0]![0])).toBe('https://p.example/api/client/account/api-keys/pacc_NEWNEWNEWNE');
        expect(fetch.mock.calls[0]![1]).toMatchObject({ method: 'DELETE' });
    });
});

describe('exchangeCode', () => {
    it('posts the code in the body, never in the address, and refuses redirects', async () => {
        const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ api_key: 'pacc_abc', username: 'joan' }));
        await expect(exchangeCode('https://p.example/panel', uuid, code, 'DESKTOP-1', fetch)).resolves.toEqual({ apiKey: 'pacc_abc', username: 'joan' });
        const [url, init] = fetch.mock.calls[0]!;
        expect(url).toBe('https://p.example/panel/vscode-open/exchange');
        expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
        expect(JSON.parse(init!.body as string)).toEqual({ server: uuid, code, device: 'DESKTOP-1' });
    });

    it('explains failures and rejects other kinds of key', async () => {
        const answer = (response: Response) => exchangeCode('https://p.example', uuid, code, 'pc', async () => response);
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
