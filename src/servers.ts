export interface ServerRef {
    panel: string;
    uuid: string;
}

export interface ServerTarget extends ServerRef {
    name: string;
}

const KNOWN_STATES = ['offline', 'starting', 'running', 'stopping'];
const BLOCKED_STATES = ['suspended', 'installing', 'install_failed', 'reinstall_failed', 'restoring_backup'];

/** The inline power buttons in package.json depend on these values. */
export function serverContext(state: string): string {
    if (BLOCKED_STATES.includes(state)) {
        return 'server.blocked';
    }
    return `server.${KNOWN_STATES.includes(state) ? state : 'unknown'}`;
}

export function serverOfUri(uri: { scheme: string; authority: string; path: string } | undefined): ServerRef | undefined {
    const uuid = uri?.scheme === 'pelican' ? uri.path.split('/')[1] : undefined;
    return uri && uuid ? { panel: uri.authority.toLowerCase(), uuid } : undefined;
}

export function sameServer(a: ServerRef, b: ServerRef): boolean {
    return a.panel === b.panel && a.uuid === b.uuid;
}

export function preferredFirst<T extends ServerRef>(targets: T[], preferred: ServerRef | undefined): T[] {
    if (!preferred) {
        return targets;
    }
    return [...targets].sort((a, b) => Number(sameServer(b, preferred)) - Number(sameServer(a, preferred)));
}

export function statusTarget(
    folders: ServerTarget[],
    file: ServerRef | undefined,
    console: ServerTarget | undefined,
    consoleWasLast: boolean,
): ServerTarget | undefined {
    const fromFile = file && folders.find((f) => sameServer(f, file));
    const chosen = consoleWasLast ? (console ?? fromFile) : (fromFile ?? console);
    return chosen ?? (folders.length === 1 ? folders[0] : undefined);
}
