import * as vscode from 'vscode';
import { PelicanApi } from './api';

const STORE = 'pelican.panels';

/** The URI authority that identifies a panel in pelican:// addresses. */
export function panelId(panelUrl: string): string {
    const url = new URL(panelUrl);
    return (url.host + url.pathname.replace(/\/+$/, '').replaceAll('/', '+')).toLowerCase();
}

/** Signed-in panels. URLs live in global state, API keys only in SecretStorage. */
export class Panels {
    private readonly apis = new Map<string, Promise<PelicanApi | undefined>>();
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChange = this.changed.event;

    constructor(private readonly context: vscode.ExtensionContext) {
        context.subscriptions.push(
            this.changed,
            context.secrets.onDidChange(() => {
                this.apis.clear();
                this.changed.fire();
            }),
        );
    }

    urls(): string[] {
        return this.context.globalState.get<string[]>(STORE, []);
    }

    api(id: string): Promise<PelicanApi | undefined> {
        let api = this.apis.get(id);
        if (!api) {
            api = this.load(id);
            this.apis.set(id, api);
        }
        return api;
    }

    async add(url: string, apiKey: string): Promise<void> {
        const id = panelId(url);
        const urls = this.urls().filter((u) => panelId(u) !== id);
        await this.context.globalState.update(STORE, [...urls, url]);
        await this.context.secrets.store(secretName(url), apiKey);
        this.apis.delete(id);
        this.changed.fire();
    }

    async remove(url: string): Promise<void> {
        await this.context.globalState.update(
            STORE,
            this.urls().filter((u) => u !== url),
        );
        await this.context.secrets.delete(secretName(url));
        this.apis.delete(panelId(url));
        this.changed.fire();
    }

    private async load(id: string): Promise<PelicanApi | undefined> {
        const url = this.urls().find((u) => panelId(u) === id);
        const key = url ? await this.context.secrets.get(secretName(url)) : undefined;
        return url && key ? new PelicanApi(url, key) : undefined;
    }
}

function secretName(url: string): string {
    return `pelican.apiKey:${url}`;
}
