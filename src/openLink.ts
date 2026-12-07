// vscode://joanfo.pelican-servers/open links. Any website can create one, so nothing in it is trusted.
// No VS Code imports, so the flow is testable.

import { ApiError, normalizePanelUrl, panelId, plainText, ServerInfo } from './api';

export interface OpenLink {
    panelUrl: string;
    server: string;
    code: string;
    /** A file to open, or a folder to show, inside the server. */
    target?: LinkTarget;
}

export interface LinkTarget {
    path: string;
    isFile: boolean;
}

/** A base64url path, relative to the server root and unable to leave it. */
function decodePath(encoded: string): string {
    let path = '';
    try {
        if (/^[A-Za-z0-9_-]{1,5500}$/.test(encoded)) {
            path = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64url'));
        }
    } catch {
        // Not UTF-8.
    }
    const unsafe = /[\p{Cc}\p{Cf}\\]/u.test(path) || path.split('/').some((part) => part === '' || part === '.' || part === '..');
    if (unsafe || path.length > 4096) {
        throw new Error('The link has no valid path.');
    }
    return path;
}

export function parseOpenLink(path: string, query: string): OpenLink {
    if (path !== '/open') {
        throw new Error('Unknown Pelican link.');
    }
    const params = new URLSearchParams(query);
    const panel = params.get('panel') ?? '';
    const server = (params.get('server') ?? '').toLowerCase();
    const code = params.get('code') ?? '';
    if (!/^https?:\/\/[^?#\\\s]+$/i.test(panel)) {
        throw new Error('The link has no valid panel address.');
    }
    const panelUrl = normalizePanelUrl(panel);
    const url = new URL(panelUrl);
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
        throw new Error(`Refusing the link: ${url.host} does not use HTTPS.`);
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(server)) {
        throw new Error('The link has no valid server.');
    }
    if (!/^[A-Za-z0-9]{32,128}$/.test(code)) {
        throw new Error('The link has no valid code.');
    }
    const file = params.get('file');
    const folder = params.get('folder');
    if (file !== null) {
        return { panelUrl, server, code, target: { path: decodePath(file), isFile: true } };
    }
    if (folder !== null) {
        return { panelUrl, server, code, target: { path: decodePath(folder), isFile: false } };
    }
    return { panelUrl, server, code };
}

export interface LinkClient {
    readonly keyIdentifier: string;
    server(uuid: string): Promise<ServerInfo>;
    revokeKey(identifier: string): Promise<void>;
}

export interface OpenLinkDeps {
    /** The client of an already signed-in panel. */
    api(panel: string): Promise<LinkClient | undefined>;
    confirm(panelUrl: string): Promise<boolean>;
    exchange(link: OpenLink): Promise<{ apiKey: string; username: string }>;
    connect(panelUrl: string, apiKey: string): LinkClient;
    confirmAccount(panelUrl: string, username: string, serverName: string): Promise<boolean>;
    /** Identifier of the key an earlier link created for this device. */
    linkKey(panel: string): string | undefined;
    save(panelUrl: string, apiKey: string): Promise<void>;
    open(panel: string, server: ServerInfo, message?: string, target?: LinkTarget): Promise<void>;
}

export async function handleOpenLink(link: OpenLink, deps: OpenLinkDeps): Promise<void> {
    const panel = panelId(link.panelUrl);
    const signedIn = await deps.api(panel);
    if (signedIn) {
        try {
            await deps.open(panel, await signedIn.server(link.server), undefined, link.target);
            return;
        } catch (error) {
            // A revoked key would otherwise leave no way in, so offer to sign in again.
            if (!(error instanceof ApiError && error.status === 401)) {
                throw error;
            }
        }
    }
    if (!(await deps.confirm(link.panelUrl))) {
        return;
    }
    const { apiKey, username } = await deps.exchange(link);
    const client = deps.connect(link.panelUrl, apiKey);
    const previous = deps.linkKey(panel);
    // The link may carry someone else's code, so the account is shown before anything is kept.
    let server: ServerInfo;
    let accepted = false;
    try {
        server = await client.server(link.server);
        accepted = await deps.confirmAccount(link.panelUrl, plainText(username), plainText(server.name));
        if (accepted) {
            await deps.save(link.panelUrl, apiKey);
        }
    } catch (error) {
        await discard(client);
        throw error;
    }
    if (!accepted) {
        await discard(client);
        return;
    }
    if (previous && previous !== client.keyIdentifier) {
        // Already deleted, or another account's: nothing to do either way.
        await client.revokeKey(previous).catch(() => undefined);
    }
    await deps.open(panel, server, `Pelican: signed in as ${plainText(username)}.`, link.target);
}

async function discard(client: LinkClient): Promise<void> {
    try {
        await client.revokeKey(client.keyIdentifier);
    } catch {
        throw new Error('The new API key could not be deleted. Remove it under API Keys in your panel profile.');
    }
}

/** Adding a workspace folder can restart the extension; this remembers what to finish afterwards. */
export interface PendingOpen {
    uri: string;
    at: number;
    message?: string;
    target?: LinkTarget;
}

export const PENDING_LIFETIME_MS = 60_000;

export function shouldResume(pending: PendingOpen | undefined, folders: string[], now: number): boolean {
    return !!pending && now - pending.at < PENDING_LIFETIME_MS && folders.includes(pending.uri);
}
