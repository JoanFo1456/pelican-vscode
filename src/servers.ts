// Which server a command is about, and what can be done with it. No VS Code imports, so it is testable.

export interface ServerRef {
    panel: string;
    uuid: string;
}

export interface ServerTarget extends ServerRef {
    name: string;
}

const KNOWN_STATES = ['offline', 'starting', 'running', 'stopping'];
const BLOCKED_STATES = ['suspended', 'installing', 'install_failed', 'reinstall_failed', 'restoring_backup'];

/** Tree item context value; the inline power buttons in package.json depend on it. */
export function serverContext(state: string): string {
    if (BLOCKED_STATES.includes(state)) {
        return 'server.blocked';
    }
    return `server.${KNOWN_STATES.includes(state) ? state : 'unknown'}`;
}

/** The server of a pelican:// address, if it is one. */
export function serverOfUri(uri: { scheme: string; authority: string; path: string } | undefined): ServerRef | undefined {
    const uuid = uri?.scheme === 'pelican' ? uri.path.split('/')[1] : undefined;
    return uri && uuid ? { panel: uri.authority.toLowerCase(), uuid } : undefined;
}

export function sameServer(a: ServerRef, b: ServerRef): boolean {
    return a.panel === b.panel && a.uuid === b.uuid;
}

/** The current server goes first, which is the entry a QuickPick highlights. */
export function preferredFirst<T extends ServerRef>(targets: T[], preferred: ServerRef | undefined): T[] {
    if (!preferred) {
        return targets;
    }
    return [...targets].sort((a, b) => Number(sameServer(b, preferred)) - Number(sameServer(a, preferred)));
}

/**
 * The server the status bar is about: the focused console or the active file, else the only
 * open server folder. Undefined with several folders means "ask".
 */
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
