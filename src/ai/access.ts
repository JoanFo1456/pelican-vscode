// VS Code side of AI access: off until the user enables it.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { panelId, Panels } from '../panels';
import { GatewayDeps } from './gateway';
import { startMcpServer } from './mcpServer';
import { callTool } from './tools';

const ENABLED = 'pelican.ai.enabled';
const PORT = 'pelican.ai.port';
const TOKEN = 'pelican.ai.token';

export function registerAiAccess(context: vscode.ExtensionContext, panels: Panels, log: vscode.LogOutputChannel): void {
    const deps: GatewayDeps = {
        panels: () => panels.urls().map(panelId),
        api: (panel) => panels.api(panel),
        log: (message) => log.info(message),
    };
    let server: { port: number; close(): void } | undefined;
    let tools: vscode.Disposable[] = [];
    let starting: Promise<void> | undefined;

    const enabled = () => context.globalState.get<boolean>(ENABLED, false);

    const stop = () => {
        server?.close();
        server = undefined;
        tools.forEach((t) => t.dispose());
        tools = [];
    };

    const registerTools = () => {
        // Copilot and other chat features.
        if (tools.length > 0 || !vscode.lm?.registerTool) {
            return;
        }
        tools = ['search', 'execute'].map((name) =>
            vscode.lm.registerTool(`pelican_${name}`, {
                invoke: async (options, token) => {
                    // The token is gone as soon as any window disables access.
                    if (!enabled() || !(await context.secrets.get(TOKEN))) {
                        throw new Error('Pelican AI access is disabled.');
                    }
                    const abort = new AbortController();
                    token.onCancellationRequested(() => abort.abort());
                    const outcome = await callTool(name, options.input, deps, abort.signal);
                    return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(outcome.text)]);
                },
            }),
        );
    };

    const listen = async () => {
        const token = await context.secrets.get(TOKEN);
        if (server || !enabled() || !token) {
            return;
        }
        const configured = vscode.workspace.getConfiguration('pelican').get<number>('ai.port', 0);
        const port = configured || context.globalState.get<number>(PORT, 0);
        try {
            server = await startMcpServer({
                token,
                port,
                version: String(context.extension.packageJSON.version),
                call: (name, args, signal) => callTool(name, args, deps, signal),
            });
            await context.globalState.update(PORT, server.port);
            log.info(`AI access: MCP server on http://127.0.0.1:${server.port}/mcp`);
        } catch (error) {
            // Usually another VS Code window already serves this port.
            log.warn(`AI access: port ${port} is not available (${(error as { code?: string }).code ?? (error as Error).message}).`);
        }
    };
    const start = () => (starting ??= listen().finally(() => (starting = undefined)));

    const apply = async () => {
        await vscode.commands.executeCommand('setContext', 'pelican.aiEnabled', enabled());
        if (enabled()) {
            registerTools();
            await start();
        } else {
            stop();
        }
    };

    context.subscriptions.push(
        { dispose: stop },
        // Takes over when the window that was serving has closed, and notices Disable from another window.
        vscode.window.onDidChangeWindowState((state) => {
            if (state.focused) {
                void apply();
            }
        }),
        context.secrets.onDidChange((event) => {
            if (event.key === TOKEN) {
                server?.close();
                server = undefined;
                void apply();
            }
        }),
        vscode.commands.registerCommand('pelican.enableAi', async () => {
            const answer = await vscode.window.showWarningMessage(
                'Enable AI access to your Pelican panels?',
                {
                    modal: true,
                    detail: 'AI tools you connect act as your account: they can read, change and delete whatever your API key can, without asking again here. File contents and other results are sent to your AI provider.',
                },
                'Enable',
            );
            if (answer !== 'Enable') {
                return;
            }
            await context.globalState.update(ENABLED, true);
            if (!(await context.secrets.get(TOKEN))) {
                await context.secrets.store(TOKEN, randomBytes(32).toString('base64url'));
            }
            await apply();
            void vscode.window.showInformationMessage(
                server
                    ? 'Pelican: AI access is on. For Claude Code, run "Pelican: Copy Claude Code Setup".'
                    : 'Pelican: AI access is on, but the local server could not start. See the Pelican output.',
            );
        }),
        vscode.commands.registerCommand('pelican.disableAi', async () => {
            await context.globalState.update(ENABLED, false);
            // A new token next time, so earlier setups stop working.
            await context.secrets.delete(TOKEN);
            await apply();
            void vscode.window.showInformationMessage('Pelican: AI access is off.');
        }),
        vscode.commands.registerCommand('pelican.copyClaudeSetup', async () => {
            await apply();
            const token = await context.secrets.get(TOKEN);
            const port = server?.port ?? context.globalState.get<number>(PORT, 0);
            if (!enabled() || !token || !port) {
                void vscode.window.showErrorMessage('Pelican: run "Pelican: Enable AI Access" first.');
                return;
            }
            await vscode.env.clipboard.writeText(
                `claude mcp add --transport http pelican http://127.0.0.1:${port}/mcp --header "Authorization: Bearer ${token}"`,
            );
            void vscode.window.showInformationMessage('Pelican: setup command copied. It contains a secret token.');
        }),
    );
    void apply();
}
