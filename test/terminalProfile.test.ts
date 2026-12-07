import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { chooseConsole, ProfileDeps } from '../src/terminalProfile';

const a = { panel: 'p', uuid: 'a', name: 'A' };
const deps = (over: Partial<ProfileDeps> = {}): ProfileDeps => ({
    signedIn: () => true,
    offerSignIn: vi.fn(async () => {}),
    current: () => undefined,
    pick: vi.fn(async () => a),
    ...over,
});

describe('Pelican Console profile', () => {
    it('opens the current server without asking', async () => {
        const d = deps({ current: () => a });
        expect(await chooseConsole(d)).toBe(a);
        expect(d.pick).not.toHaveBeenCalled();
    });

    it('asks otherwise, and accepts a cancel', async () => {
        expect(await chooseConsole(deps())).toBe(a);
        expect(await chooseConsole(deps({ pick: async () => undefined }))).toBeUndefined();
    });

    it('offers to sign in first, and stops if that is declined', async () => {
        const declined = deps({ signedIn: () => false });
        expect(await chooseConsole(declined)).toBeUndefined();
        expect(declined.offerSignIn).toHaveBeenCalled();
        expect(declined.pick).not.toHaveBeenCalled();

        let signedIn = false;
        const accepted = deps({
            signedIn: () => signedIn,
            offerSignIn: async () => {
                signedIn = true;
            },
        });
        expect(await chooseConsole(accepted)).toBe(a);
    });

    it('is contributed and activates the extension', () => {
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(manifest.contributes.terminal.profiles).toEqual([{ id: 'pelican.console', title: 'Pelican Console', icon: 'server' }]);
        expect(manifest.activationEvents).toContain('onTerminalProfile:pelican.console');
    });
});
