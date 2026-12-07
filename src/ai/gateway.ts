export interface RawApi {
    raw(method: string, path: string, options: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal }): Promise<unknown>;
}

export interface GatewayDeps {
    panels(): string[];
    api(panel: string): Promise<RawApi | undefined>;
    log(message: string): void;
}

export const MAX_REQUESTS = 100;

/** These would hand a script credentials or access to the account. */
function refusal(method: string, path: string): string | undefined {
    const lower = path.toLowerCase();
    if (/^\/account\/(api-keys|ssh-keys)(\/|$)/.test(lower) || (method !== 'GET' && /^\/account(\/|$)/.test(lower))) {
        return 'Account credentials and sign-in settings are not available to scripts.';
    }
    if (method !== 'GET' && method !== 'DELETE' && /^\/servers\/[^/]+\/users(\/|$)/.test(lower)) {
        return 'Creating or changing a subuser grants access, so it is not available to scripts.';
    }
    if (/\/websocket$|\/files\/(download|upload)$|\/backups\/[^/]+\/download$/.test(lower)) {
        return 'Endpoints that return access tokens are not available. Use pelican.readFile and pelican.writeFile.';
    }
    return undefined;
}

const redact = (text: string) => text.replace(/\bp[a-z]{3}_[A-Za-z0-9]{20,}/g, '[redacted key]');

function scrub(value: unknown): unknown {
    if (typeof value === 'string') {
        return redact(value);
    }
    if (Array.isArray(value)) {
        return value.map(scrub);
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), scrub(v)]));
    }
    return value;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function createGateway(deps: GatewayDeps, signal?: AbortSignal): (name: string, args: unknown[]) => Promise<unknown> {
    let requests = 0;
    return async (name, args) => {
        if (name === 'panels') {
            return deps.panels();
        }
        if (name !== 'request') {
            throw new Error('Unknown operation.');
        }
        const [verb, rawPath, rawOptions] = args;
        const method = String(verb).toUpperCase();
        const options = isObject(rawOptions) ? rawOptions : {};
        if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) {
            throw new Error('The method must be GET, POST, PUT or DELETE.');
        }
        // No encoding, query or dot segments: what is checked is exactly what is requested.
        if (typeof rawPath !== 'string' || !/^\/[A-Za-z0-9_\-./]*$/.test(rawPath) || /\/\/|(^|\/)\.\.?(\/|$)/.test(rawPath)) {
            throw new Error('The path must be a plain API path such as /servers/{uuid}/files/list. Put parameters in query.');
        }
        const path = rawPath.replace(/\/+$/, '');
        const refused = refusal(method, path);
        if (refused) {
            throw new Error(refused);
        }
        const query = isObject(options.query)
            ? Object.fromEntries(Object.entries(options.query).map(([k, v]) => [k, String(v)]))
            : undefined;
        // PHP reads ".method" or " _method" as _method too.
        const overrides = (names: object) => Object.keys(names).some((k) => /^_method/i.test(k.trim().replace(/[ .[]/g, '_')));
        if ((query && overrides(query)) || (isObject(options.body) && overrides(options.body))) {
            throw new Error('_method is not allowed.');
        }
        const panels = deps.panels();
        const panel = typeof options.panel === 'string' ? options.panel : panels.length === 1 ? panels[0] : undefined;
        const api = panel && panels.includes(panel) ? await deps.api(panel) : undefined;
        if (!api) {
            throw new Error(`Name a signed-in panel in options.panel: ${panels.join(', ') || 'none is signed in'}.`);
        }
        if (++requests > MAX_REQUESTS) {
            throw new Error(`A script may make at most ${MAX_REQUESTS} requests.`);
        }
        const where = `${method} ${panel} ${path || '/'}${query ? ` ${JSON.stringify(query)}` : ''}`;
        try {
            const result = await api.raw(method, path, { query, body: options.body, signal });
            deps.log(`AI ${where}`);
            return scrub(result);
        } catch (error) {
            const message = redact((error as Error).message);
            deps.log(`AI ${where} failed: ${message}`);
            throw new Error(message);
        }
    };
}
