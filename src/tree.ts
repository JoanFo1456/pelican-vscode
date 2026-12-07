import * as vscode from 'vscode';
import { ServerInfo } from './api';
import { panelId, Panels } from './panels';
import { ServerList } from './serverList';
import { serverContext } from './servers';

export interface PanelNode {
    kind: 'panel';
    url: string;
}

export interface ServerNode {
    kind: 'server';
    panel: string;
    server: ServerInfo;
    state?: string;
}

export interface MessageNode {
    kind: 'message';
    text: string;
}

export type Node = PanelNode | ServerNode | MessageNode;

const STATE_MS = 60_000;

export class ServerTree implements vscode.TreeDataProvider<Node> {
    private readonly changed = new vscode.EventEmitter<Node | undefined>();
    readonly onDidChangeTreeData = this.changed.event;
    private nodes: ServerNode[] = [];
    /** Recently seen states, so a redrawn tree does not ask for every server again. */
    private readonly states = new Map<string, { state: string; at: number }>();

    private readonly lists = new Map<string, ServerList>();

    constructor(private readonly panels: Panels) {
        panels.onDidChange(() => this.refresh());
    }

    refresh(): void {
        this.changed.fire(undefined);
    }

    setState(panel: string, uuid: string, state: string): void {
        this.states.set(`${panel}/${uuid}`, { state, at: Date.now() });
        for (const node of this.nodes) {
            if (node.panel === panel && node.server.uuid === uuid) {
                node.state = state;
                this.changed.fire(node);
            }
        }
    }

    async getChildren(parent?: Node): Promise<Node[]> {
        if (!parent) {
            const urls = this.panels.urls();
            this.nodes = [];
            if (urls.length > 1) {
                return urls.map((url) => ({ kind: 'panel', url }));
            }
            return urls[0] ? this.servers(urls[0]) : [];
        }
        return parent.kind === 'panel' ? this.servers(parent.url) : [];
    }

    getTreeItem(node: Node): vscode.TreeItem {
        if (node.kind === 'panel') {
            const item = new vscode.TreeItem(node.url, vscode.TreeItemCollapsibleState.Expanded);
            item.iconPath = new vscode.ThemeIcon('globe');
            return item;
        }
        if (node.kind === 'message') {
            const item = new vscode.TreeItem(node.text);
            item.iconPath = new vscode.ThemeIcon('warning');
            item.tooltip = node.text;
            return item;
        }
        const state = node.server.suspended ? 'suspended' : (node.server.status ?? node.state ?? 'unknown');
        const item = new vscode.TreeItem(node.server.name);
        item.id = `${node.panel}/${node.server.uuid}`;
        item.contextValue = serverContext(state);
        item.description = state;
        item.tooltip = `${node.server.name}\n${node.server.identifier} on ${node.server.node}\n${state}`;
        const color = state === 'running' ? 'testing.iconPassed' : state === 'starting' || state === 'stopping' ? 'charts.yellow' : undefined;
        item.iconPath = new vscode.ThemeIcon(color ? 'circle-filled' : 'circle-outline', color ? new vscode.ThemeColor(color) : undefined);
        return item;
    }

    private async servers(url: string): Promise<Node[]> {
        const panel = panelId(url);
        try {
            const api = await this.panels.api(panel);
            if (!api) {
                return [{ kind: 'message', text: 'No API key stored. Sign in again.' }];
            }
            let list = this.lists.get(url);
            if (!list) {
                list = new ServerList();
                this.lists.set(url, list);
            }
            const { servers, message } = await list.load(api, () => this.refresh());
            const nodes = servers.map(
                (server): ServerNode => ({ kind: 'server', panel, server, state: this.states.get(`${panel}/${server.uuid}`)?.state }),
            );
            this.nodes.push(...nodes);
            // The welcome text "no servers" is only true after the panel has said so.
            void vscode.commands.executeCommand('setContext', 'pelican.noServers', !message && nodes.length === 0);
            if (message) {
                return [{ kind: 'message', text: message }, ...nodes];
            }
            void this.loadStates(nodes);
            return nodes;
        } catch (error) {
            return [{ kind: 'message', text: (error as Error).message }];
        }
    }

    /** A few at a time: each state is one request against the rate limit. */
    private async loadStates(nodes: ServerNode[]): Promise<void> {
        const stale = (n: ServerNode) => Date.now() - (this.states.get(`${n.panel}/${n.server.uuid}`)?.at ?? 0) > STATE_MS;
        const queue = nodes.filter((n) => !n.server.suspended && !n.server.status && stale(n));
        const worker = async () => {
            for (let node = queue.shift(); node; node = queue.shift()) {
                try {
                    const api = await this.panels.api(node.panel);
                    if (api?.busy) {
                        return;
                    }
                    if (api) {
                        this.setState(node.panel, node.server.uuid, await api.serverState(node.server.uuid));
                    }
                } catch {
                    this.setState(node.panel, node.server.uuid, 'unknown');
                }
            }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
    }
}
