// Decides whether SFTP is used, and holds the key it signs in with. Independent of the VS Code API.
import { ApiError, PelicanApi } from '../api';
import { generateKey, SftpSession, SftpTarget } from './session';

export type KeyApi = Pick<PelicanApi, 'account' | 'sftpDetails' | 'sshKeys' | 'addSshKey' | 'removeSshKey'>;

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
    hostKeyChanged(node: string): void;
    log(message: string): void;
    device: string;
    /** How long another window gets to store its key first. */
    settleMs?: number;
}

interface StoredKey {
    privateKey: string;
    fingerprint: string;
    username: string;
    publicKey?: string;
    /** False until the panel has accepted it. */
    registered?: boolean;
}

const DETAILS_MS = 10 * 60_000;
export const HOST_KEYS = 'pelican.sftp.hostKeys';
/** 0.8.0 asked before using SFTP; a stored answer no longer counts. */
const oldChoice = (panelUrl: string) => `pelican.sftp.use:${panelUrl}`;
const MAX_KEY_NAME = 191;
const secret = (panelUrl: string) => `pelican.sshKey:${panelUrl}`;

export class SftpAccess {
    private readonly sessions = new Map<string, SftpSession>();
    private readonly accounts = new WeakMap<KeyApi, Promise<string>>();
    private readonly keys = new Map<string, Promise<StoredKey>>();
    private readonly repairs = new Map<string, Promise<boolean>>();
    private readonly reregistered = new Set<string>();
    private readonly signedOut = new WeakSet<KeyApi>();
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
        // Nothing may create a new key while this one is being removed.
        if (api) {
            this.signedOut.add(api);
        }
        this.closeAll();
        await this.keys.get(panelUrl)?.catch(() => undefined);
        const stored = await this.stored(panelUrl);
        await this.deps.secrets.delete(secret(panelUrl));
        await this.deps.state.update(oldChoice(panelUrl), undefined);
        this.reregistered.delete(panelUrl);
        if (stored && api) {
            await api.removeSshKey(stored.fingerprint).catch((error: ApiError) => {
                if (error.status !== 404) {
                    throw error;
                }
            });
        }
    }

    private async target(panelUrl: string, api: KeyApi, uuid: string): Promise<SftpTarget | undefined> {
        if (this.signedOut.has(api)) {
            return undefined;
        }
        if (!this.deps.enabled()) {
            if (!this.told.has(panelUrl)) {
                this.told.add(panelUrl);
                this.deps.log(`Files of ${panelUrl} use the API (the pelican.fileAccess setting).`);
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
                refused: () => this.refused(panelUrl, api, username, key.fingerprint),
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

    private keyName(): string {
        return `Pelican VS Code extension - SFTP file access (${this.deps.device})`.slice(0, MAX_KEY_NAME);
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

    /** The stored key, which another window may have made. Created and registered when there is none. */
    private key(panelUrl: string, api: KeyApi, username: string): Promise<StoredKey> {
        let key = this.keys.get(panelUrl);
        if (!key) {
            key = this.loadKey(panelUrl, api, username);
            this.keys.set(panelUrl, key);
            const done = () => void this.keys.delete(panelUrl);
            key.then(done, done);
        }
        return key;
    }

    private async loadKey(panelUrl: string, api: KeyApi, username: string): Promise<StoredKey> {
        let key = await this.stored(panelUrl);
        if (key?.username !== username) {
            const pair = generateKey(this.keyName());
            await this.deps.secrets.store(secret(panelUrl), JSON.stringify({ ...pair, username, registered: false }));
            // Windows starting together all take the key stored last.
            await new Promise((resolve) => setTimeout(resolve, this.deps.settleMs ?? 500));
            key = (await this.stored(panelUrl))!;
        }
        if (key.registered === false) {
            await this.register(api, key);
            key = { ...key, registered: true };
            await this.deps.secrets.store(secret(panelUrl), JSON.stringify(key));
        }
        return key;
    }

    private async register(api: KeyApi, key: StoredKey): Promise<void> {
        try {
            await api.addSshKey(this.keyName(), key.publicKey!);
        } catch (error) {
            // Another window may have added the same key.
            if ((error as ApiError).status !== 422 || !(await api.sshKeys()).includes(key.fingerprint)) {
                throw error;
            }
            return;
        }
        this.deps.log(
            `Added the SSH key "${this.keyName()}" to your panel account for file access. Sign Out removes it; set pelican.fileAccess to "api" to not use SFTP.`,
        );
    }

    /** After a refused sign-in: true when there is a new key to try. */
    private refused(panelUrl: string, api: KeyApi, username: string, used: string): Promise<boolean> {
        let repair = this.repairs.get(panelUrl);
        if (!repair) {
            repair = this.repair(panelUrl, api, username, used).catch((error: Error) => {
                this.deps.log(`SFTP key could not be checked (${error.message}).`);
                return false;
            });
            this.repairs.set(panelUrl, repair);
            const done = () => void this.repairs.delete(panelUrl);
            repair.then(done, done);
        }
        return repair;
    }

    private async repair(panelUrl: string, api: KeyApi, username: string, used: string): Promise<boolean> {
        const stored = await this.stored(panelUrl);
        if (stored && stored.fingerprint !== used) {
            return true;
        }
        // Still listed means the refusal has another cause, such as a missing permission.
        if (!stored || this.signedOut.has(api) || this.reregistered.has(panelUrl) || (await api.sshKeys()).includes(used)) {
            return false;
        }
        this.reregistered.add(panelUrl);
        this.deps.log('The SFTP key was removed from your panel account. Adding a new one, once.');
        await this.deps.secrets.delete(secret(panelUrl));
        await this.key(panelUrl, api, username);
        return true;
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
