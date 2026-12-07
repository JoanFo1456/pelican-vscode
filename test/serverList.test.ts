import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, PelicanApi, ServerInfo } from '../src/api';
import { ServerList } from '../src/serverList';

const server = { uuid: 'u', identifier: 'u', name: 'Lobby', node: 'n', status: null, suspended: false } as ServerInfo;

beforeEach(() => {
    vi.useFakeTimers();
});
afterEach(() => {
    vi.useRealTimers();
});

describe('server list while rate limited', () => {
    it('says it is retrying instead of showing nothing, and asks the panel once', async () => {
        let answer!: (servers: ServerInfo[]) => void;
        const listServers = vi.fn(() => new Promise<ServerInfo[]>((resolve) => (answer = resolve)));
        const api = { listServers, limitedUntil: Date.now() + 30_000 };
        const list = new ServerList();
        const later = vi.fn();
        const first = list.load(api, later);
        const second = list.load(api, () => {});
        await vi.advanceTimersByTimeAsync(2000);
        expect((await first).message).toBe('Rate limited by the panel, retrying in 29s...');
        await second;
        expect(listServers).toHaveBeenCalledTimes(1);
        answer([server]);
        await vi.advanceTimersByTimeAsync(0);
        expect(later).toHaveBeenCalled();
    });

    it('keeps the servers it knows when a refresh fails', async () => {
        const list = new ServerList();
        await list.load({ listServers: async () => [server], limitedUntil: 0 }, () => {});
        const failed = await list.load(
            { listServers: async () => Promise.reject(new ApiError('Rate limited, try again shortly.', 429)), limitedUntil: 0 },
            () => {},
        );
        expect(failed).toEqual({ servers: [server], message: 'Rate limited, try again shortly.' });
    });

    it('does not turn a refused admin listing into an empty list', async () => {
        const api = new PelicanApi('https://p.example', 'pacc_x', {
            sleep: async () => {},
            fetch: async (url) =>
                String(url).includes('admin-all')
                    ? new Response('{}', { status: 429, headers: { 'Retry-After': '120' } })
                    : Response.json({ data: [] }),
        });
        await expect(api.listServers()).rejects.toMatchObject({ status: 429 });
    });

    it('offers the welcome text only once the panel has answered with no servers', async () => {
        const { readFileSync } = await import('node:fs');
        const { contributes } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        const welcome = contributes.viewsWelcome.find((w: { contents: string }) => w.contents.startsWith('No servers'));
        expect(welcome.when).toContain('pelican.noServers');
    });
});
