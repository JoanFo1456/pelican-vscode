import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api';
import { POLL_MS, StateMonitor } from '../src/monitor';
import { statusTarget } from '../src/servers';

const a = { panel: 'p', uuid: 'a', name: 'A' };
const b = { panel: 'p', uuid: 'b', name: 'B' };

function setup() {
    const changes: string[] = [];
    const window = { focused: true };
    const fetch = vi.fn(async (_server: unknown) => 'running');
    const monitor = new StateMonitor({ fetch, changed: (s, state) => changes.push(`${s.uuid}:${state}`), active: () => window.focused });
    return { monitor, fetch, changes, window };
}

describe('StateMonitor', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it('polls open servers and stops when there are none', async () => {
        const t = setup();
        await vi.advanceTimersByTimeAsync(POLL_MS * 3);
        expect(t.fetch).not.toHaveBeenCalled();

        t.monitor.setTargets([a]);
        await vi.advanceTimersByTimeAsync(0);
        expect(t.monitor.state(a)).toBe('running');
        await vi.advanceTimersByTimeAsync(POLL_MS * 2);
        expect(t.fetch).toHaveBeenCalledTimes(3);

        t.monitor.setTargets([]);
        await vi.advanceTimersByTimeAsync(POLL_MS * 3);
        expect(t.fetch).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not poll again just because the window state changed', async () => {
        const t = setup();
        t.monitor.setTargets([a]);
        for (let i = 0; i < 20; i++) {
            await vi.advanceTimersByTimeAsync(1000);
            await t.monitor.refresh();
        }
        expect(t.fetch).toHaveBeenCalledTimes(1);
    });

    it('does not poll in the background', async () => {
        const t = setup();
        t.window.focused = false;
        t.monitor.setTargets([a]);
        await vi.advanceTimersByTimeAsync(POLL_MS * 3);
        expect(t.fetch).not.toHaveBeenCalled();
    });

    it('waits when rate limited and shows other failures as unknown', async () => {
        const t = setup();
        t.fetch.mockRejectedValueOnce(new ApiError('slow down', 429, 90));
        t.monitor.setTargets([a, b]);
        await vi.advanceTimersByTimeAsync(80_000);
        expect(t.fetch).toHaveBeenCalledTimes(1);
        t.fetch.mockRejectedValueOnce(new ApiError('no', 403));
        await vi.advanceTimersByTimeAsync(20_000);
        expect(t.changes).toEqual(['a:unknown', 'b:running']);
    });

    it('does not let a cached value undo a live one', async () => {
        const t = setup();
        t.monitor.report(a, 'stopping');
        t.monitor.setTargets([a]);
        await vi.advanceTimersByTimeAsync(0);
        expect(t.monitor.state(a)).toBe('stopping');
        await vi.advanceTimersByTimeAsync(POLL_MS);
        expect(t.monitor.state(a)).toBe('running');
        t.monitor.dispose();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('status bar server', () => {
    it('follows the console or file used last', () => {
        expect(statusTarget([a, b], b, a, true)).toBe(a);
        expect(statusTarget([a, b], b, a, false)).toBe(b);
        expect(statusTarget([], undefined, a, false)).toBe(a);
    });

    it('uses the only folder, and asks when there are several', () => {
        expect(statusTarget([a], undefined, undefined, false)).toBe(a);
        expect(statusTarget([a, b], undefined, undefined, false)).toBeUndefined();
    });
});

describe('file menus', () => {
    const { menus } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).contributes;

    it('puts power buttons on pelican editors only, without Kill', () => {
        expect(menus['editor/title'].map((e: { command: string }) => e.command)).toEqual(['pelican.start', 'pelican.restart', 'pelican.stop']);
        for (const entry of menus['editor/title']) {
            expect(entry.when).toMatch(/^resourceScheme == pelican && /);
        }
    });

    it('offers every action on pelican files in the Explorer', () => {
        expect(menus['explorer/context']).toEqual([{ submenu: 'pelican.server', when: 'resourceScheme == pelican', group: '7_pelican' }]);
        expect(menus['pelican.server'].map((e: { command: string }) => e.command.slice(8))).toEqual(
            expect.arrayContaining(['kill', 'openConsole', 'restart', 'start', 'stop']),
        );
    });
});
