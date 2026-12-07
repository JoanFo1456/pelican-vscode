// Decides whether SFTP is used, and holds the key it signs in with. Independent of the VS Code API.
import { ApiError, PelicanApi } from '../api';
import { generateKey, SftpSession, SftpTarget } from './session';

export type KeyApi = Pick<PelicanApi, 'account' | 'sftpDetails' | 'addSshKey' | 'removeSshKey'>;

export interface Store {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): PromiseLike<void>;
}

export interface Secrets {
    get(key: string): PromiseLike<string | undefined>;
    store(key: string, value: string): PromiseLike<void>;
    delete(key: string): PromiseLike<void>;
}

export interface AccessDeps {
    state: Store;
    secrets: Secrets;
    /** False when the setting asks for the API only. */
    enabled(): boolean;
    /** True to use SFTP, false to keep to the API, undefined when not answered. */
    ask(panelUrl: string, keyName: string): PromiseLike<boolean | undefined>;
    hostKeyChanged(node: string): void;
    log(message: string): void;
    device: string;
}

interface StoredKey {
    privateKey: string;
    fingerprint: string;
    username: string;
}

const DETAILS_MS = 10 * 60_000;
export const HOST_KEYS = 'pelican.sftp.hostKeys';
const choice = (panelUrl: string) => `pelican.sftp.use:${panelUrl}`;
const secret = (panelUrl: string) => `pelican.sshKey:${panelUrl}`;

export class SftpAccess {
    private readonly sessions = new Map<string, SftpSession>();
    private readonly accounts = new WeakMap<KeyApi, Promise<string>>();
    private readonly keys = new Map<string, Promise<StoredKey>>();
    private readonly asked = new Set<string>();
    private readonly details = new Map<string, { at: number; value: ReturnType<KeyApi['sftpDetails']> }>();
    private readonly told = new Set<string>();

    constructor(private readonly deps: AccessDeps) {}

    session(panelUrl: string, api: KeyApi, uuid: string): SftpSession {
        const id = `${panelUrl} ${uuid}`;
        let session = this.sessions.get(id);
        if (!session) {
            session = new SftpSession({
                target: () => this.target(panelUrl, api, uuid),
                log: this.deps.log,
            });
            this.sessions.set(id, session);
        }
        return session;
    }

    closeAll(): void {
        for (const session of this.sessions.values()) {
            session.close();
        }
        this.sessions.clear();
    }

    /** Removes the key from the account, while the API key still works. */
    async signOut(panelUrl: string, api: KeyApi | undefined): Promise<void> {
        this.closeAll();
        this.asked.delete(panelUrl);
        this.keys.delete(panelUrl);
        const stored = await this.stored(panelUrl);
        await this.deps.secrets.delete(secret(panelUrl));
        await this.deps.state.update(choice(panelUrl), undefined);
        if (stored && api) {
            await api.removeSshKey(stored.fingerprint).catch((error: ApiError) => {
                if (error.status !== 404) {
                    throw error;
                }
            });
        }
    }

    private async target(panelUrl: string, api: KeyApi, uuid: string): Promise<SftpTarget | undefined> {
        const why = !this.deps.enabled() ? 'the pelican.fileAccess setting' : !this.allowed(panelUrl) ? 'SFTP not accepted' : undefined;
        if (why) {
            if (!this.told.has(`${panelUrl} ${why}`)) {
                this.told.add(`${panelUrl} ${why}`);
                this.deps.log(`Files of ${panelUrl} use the API (${why}).`);
            }
            return undefined;
        }
        try {
            const username = await this.account(api);
            const key = await this.key(panelUrl, api, username);
            const { host, port, identifier } = await this.where(`${panelUrl} ${uuid}`, api, uuid);
            const node = `${host}:${port}`.toLowerCase();
            return {
                host,
                port,
                username: `${username}.${identifier}`,
                privateKey: key.privateKey,
                trust: (print) => this.trust(node, print),
            };
        } catch (error) {
            this.deps.log(`SFTP could not be set up (${(error as Error).message}); using the API.`);
            throw error;
        }
    }

    /** Remembered a while, so reconnecting after a pause costs no panel request. */
    private where(id: string, api: KeyApi, uuid: string): ReturnType<KeyApi['sftpDetails']> {
        let known = this.details.get(id);
        if (!known || Date.now() - known.at > DETAILS_MS) {
            known = { at: Date.now(), value: api.sftpDetails(uuid) };
            this.details.set(id, known);
            known.value.catch(() => this.details.delete(id));
        }
        return known.value;
    }

    /** Asks once, without holding up the file that is waiting. */
    private allowed(panelUrl: string): boolean {
        const chosen = this.deps.state.get<boolean>(choice(panelUrl));
        if (chosen === undefined && !this.asked.has(panelUrl)) {
            this.asked.add(panelUrl);
            void this.deps.ask(panelUrl, this.keyName()).then((answer) => {
                if (answer !== undefined) {
                    void this.deps.state.update(choice(panelUrl), answer);
                }
            });
        }
        return chosen === true;
    }

    private keyName(): string {
        return `VS Code (${this.deps.device})`;
    }

    private account(api: KeyApi): Promise<string> {
        let username = this.accounts.get(api);
        if (!username) {
            username = api.account().then((a) => a.username);
            this.accounts.set(api, username);
            username.catch(() => this.accounts.delete(api));
        }
        return username;
    }

    private async key(panelUrl: string, api: KeyApi, username: string): Promise<StoredKey> {
        let key = this.keys.get(panelUrl);
        if (!key || (await key.catch(() => undefined))?.username !== username) {
            key = this.loadKey(panelUrl, api, username);
            this.keys.set(panelUrl, key);
            key.catch(() => this.keys.delete(panelUrl));
        }
        return key;
    }

    private async loadKey(panelUrl: string, api: KeyApi, username: string): Promise<StoredKey> {
        const stored = await this.stored(panelUrl);
        if (stored?.username === username) {
            return stored;
        }
        const pair = generateKey(this.keyName());
        await api.addSshKey(this.keyName(), pair.publicKey);
        const key = { privateKey: pair.privateKey, fingerprint: pair.fingerprint, username };
        await this.deps.secrets.store(secret(panelUrl), JSON.stringify(key));
        this.deps.log(`Added the SSH key "${this.keyName()}" to your panel account.`);
        return key;
    }

    private async stored(panelUrl: string): Promise<StoredKey | undefined> {
        const text = await this.deps.secrets.get(secret(panelUrl));
        return text ? (JSON.parse(text) as StoredKey) : undefined;
    }

    /** Trusts a node's key the first time and only that key afterwards. */
    private trust(node: string, print: string): boolean {
        const known = this.deps.state.get<Record<string, string>>(HOST_KEYS) ?? {};
        if (!known[node]) {
            void this.deps.state.update(HOST_KEYS, { ...known, [node]: print });
            this.deps.log(`SFTP: trusting ${node} with host key SHA256:${print}`);
            return true;
        }
        if (known[node] !== print) {
            this.deps.hostKeyChanged(node);
            return false;
        }
        return true;
    }
}
