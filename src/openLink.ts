// vscode://joanfo.pelican-servers/open links. Any website can create one, so nothing in it is trusted.
// No VS Code imports, so the flow is testable.

import { ApiError, normalizePanelUrl, panelId, ServerInfo } from './api';

export interface OpenLink {
    panelUrl: string;
    server: string;
    code: string;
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
    return { panelUrl, server, code };
}

export interface ServerLookup {
    server(uuid: string): Promise<ServerInfo>;
}

export interface OpenLinkDeps {
    api(panel: string): Promise<ServerLookup | undefined>;
    confirm(panelUrl: string): Promise<boolean>;
    exchange(link: OpenLink): Promise<{ apiKey: string; username: string }>;
    save(panelUrl: string, apiKey: string): Promise<void>;
    open(panel: string, server: ServerInfo, message?: string): Promise<void>;
}

export async function handleOpenLink(link: OpenLink, deps: OpenLinkDeps): Promise<void> {
    const panel = panelId(link.panelUrl);
    const signedIn = await deps.api(panel);
    if (signedIn) {
        try {
            await deps.open(panel, await signedIn.server(link.server));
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
    await deps.save(link.panelUrl, apiKey);
    const api = await deps.api(panel);
    if (!api) {
        throw new Error('The API key could not be stored.');
    }
    await deps.open(panel, await api.server(link.server), `Pelican: signed in as ${username}.`);
}

/** Adding a workspace folder can restart the extension; this remembers what to finish afterwards. */
export interface PendingOpen {
    uri: string;
    at: number;
    message?: string;
}

export const PENDING_LIFETIME_MS = 60_000;

export function shouldResume(pending: PendingOpen | undefined, folders: string[], now: number): boolean {
    return !!pending && now - pending.at < PENDING_LIFETIME_MS && folders.includes(pending.uri);
}
