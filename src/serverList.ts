// The sidebar's server list, which must say something useful while the panel is refusing requests.
import { ServerInfo } from './api';

export interface ListApi {
    listServers(): Promise<ServerInfo[]>;
    readonly limitedUntil: number;
}

export interface ServerListing {
    servers: ServerInfo[];
    /** Why the list may be missing or old. */
    message?: string;
}

const PATIENCE_MS = 1500;

export class ServerList {
    private known: ServerInfo[] = [];
    private loading: Promise<ServerInfo[]> | undefined;

    /** `later` is called when a list that was too slow has arrived or failed. */
    async load(api: ListApi, later: () => void): Promise<ServerListing> {
        if (!this.loading) {
            const loading = api.listServers().then((servers) => (this.known = servers));
            this.loading = loading;
            const done = () => void (this.loading = undefined);
            loading.then(done, done);
        }
        const loading = this.loading;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const slow = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), PATIENCE_MS);
        });
        try {
            const servers = await Promise.race([loading, slow]);
            if (servers) {
                return { servers };
            }
            loading.then(later, later);
            return { servers: this.known, message: waiting(api) ?? 'Loading servers...' };
        } catch (error) {
            return { servers: this.known, message: waiting(api) ?? (error as Error).message };
        } finally {
            clearTimeout(timer);
        }
    }
}

function waiting(api: ListApi): string | undefined {
    const seconds = Math.ceil((api.limitedUntil - Date.now()) / 1000);
    return seconds > 0 ? `Rate limited by the panel, retrying in ${seconds}s...` : undefined;
}
