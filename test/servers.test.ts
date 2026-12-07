import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { preferredFirst, serverContext, serverOfUri } from '../src/servers';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const menu: { command: string; when: string; group: string }[] = manifest.contributes.menus['view/item/context'];

function inline(state: string): string[] {
    const context = serverContext(state);
    return menu
        .filter((entry) => entry.group.startsWith('inline'))
        .filter((entry) => new RegExp(entry.when.match(/viewItem =~ \/(.*)\/$/)![1]!).test(context))
        .map((entry) => entry.command.replace('pelican.', ''));
}

describe('server buttons', () => {
    it('follow the server state', () => {
        const open = ['openFiles', 'openConsole'];
        expect(inline('offline')).toEqual(['start', ...open]);
        expect(inline('running')).toEqual(['restart', 'stop', ...open]);
        expect(inline('starting')).toEqual(['restart', 'stop', ...open]);
        expect(inline('stopping')).toEqual(open);
        expect(inline('unknown')).toEqual(['start', 'restart', 'stop', ...open]);
        expect(inline('suspended')).toEqual(open);
        expect(inline('installing')).toEqual(open);
    });

    it('never put Kill inline', () => {
        expect(menu.filter((e) => e.command === 'pelican.kill').map((e) => e.group)).toEqual(['3_danger@1']);
    });

    it('leave the server commands in the palette', () => {
        const hidden = manifest.contributes.menus.commandPalette.map((e: { command: string }) => e.command.slice(8));
        for (const name of ['start', 'restart', 'stop', 'kill', 'openFiles', 'openConsole', 'power']) {
            expect(hidden).not.toContain(name);
        }
    });
});

describe('current server', () => {
    it('is read from pelican addresses only', () => {
        expect(serverOfUri({ scheme: 'pelican', authority: 'P.example', path: '/abc/dir/file' })).toEqual({
            panel: 'p.example',
            uuid: 'abc',
        });
        expect(serverOfUri({ scheme: 'file', authority: '', path: '/abc' })).toBeUndefined();
        expect(serverOfUri(undefined)).toBeUndefined();
    });

    it('is listed first', () => {
        const a = { panel: 'a', uuid: '1' };
        const b = { panel: 'b', uuid: '2' };
        const c = { panel: 'a', uuid: '2' };
        expect(preferredFirst([a, b, c], { panel: 'a', uuid: '2' })).toEqual([c, a, b]);
        expect(preferredFirst([a, b, c], undefined)).toEqual([a, b, c]);
    });
});
