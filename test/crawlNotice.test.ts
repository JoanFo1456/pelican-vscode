import { describe, expect, it, vi } from 'vitest';
import { crawlNotice, NoticeDeps } from '../src/crawlNotice';

function setup(answer?: string, cause = true, state = new Map<string, unknown>()) {
    const ask = vi.fn(async (_message: string, ..._buttons: string[]) => answer);
    const showExtension = vi.fn(async (_query: string) => {});
    const deps: NoticeDeps = {
        likelyCause: () => cause,
        ask,
        showExtension,
        state: { get: <T>(k: string) => state.get(k) as T | undefined, update: async (k, v) => void state.set(k, v) },
    };
    return { notice: crawlNotice(deps), ask, showExtension, state };
}

describe('crawl notice', () => {
    it('names the cause, offers three choices, once a window', async () => {
        const t = setup('Keep It');
        await t.notice();
        await t.notice();
        expect(t.ask).toHaveBeenCalledTimes(1);
        expect(t.ask.mock.calls[0]![0]).toContain('JS/TS Chat Features');
        expect(t.ask.mock.calls[0]!.slice(1)).toEqual(['Open to Disable (Workspace)', 'Keep It', "Don't Ask Again"]);
        expect(t.ask.mock.calls[0]![0]).toContain('"Disable (Workspace)"');
        expect(t.showExtension).not.toHaveBeenCalled();
    });

    it('shows the built-in extension on request', async () => {
        const t = setup('Open to Disable (Workspace)');
        await t.notice();
        expect(t.showExtension).toHaveBeenCalledWith('@builtin jsts-chat-features');
    });

    it('remembers not to ask again across windows', async () => {
        const first = setup("Don't Ask Again");
        await first.notice();
        const second = setup('Keep It', true, first.state);
        await second.notice();
        expect(second.ask).not.toHaveBeenCalled();
    });

    it('says nothing when that is not the likely cause', async () => {
        const t = setup('Keep It', false);
        await t.notice();
        expect(t.ask).not.toHaveBeenCalled();
    });
});
