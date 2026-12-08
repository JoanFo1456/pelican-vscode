import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { panelId, Panels } from '../panels';
import { GatewayDeps } from './gateway';
import { pipePath, stableProgramPath, startMcpServer } from './mcpServer';
import { callTool, TOOLS } from './tools';

const ENABLED = 'pelican.ai.enabled';
const OLD_PORT = 'pelican.ai.port';
const TOKEN = 'pelican.ai.token';

export function registerAiAccess(context: vscode.ExtensionContext, panels: Panels, log: vscode.LogOutputChannel): void {
    const deps: GatewayDeps = {
        panels: () => panels.urls().map(panelId),
        api: (panel) => panels.api(panel),
        log: (message) => log.info(message),
    };
    let server: { close(): void } | undefined;
    // Outside the extension's folder, so the AI tool's setup survives updates.
    const directory = join(homedir(), '.pelican-vscode');
    const bridge = join(directory, 'bridge.js');
    const connection = join(directory, 'ai.json');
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
        if (tools.length > 0 || !vscode.lm?.registerTool) {
            return;
        }
        tools = ['search', 'execute'].map((name) =>
            vscode.lm.registerTool(`pelican_${name}`, {
                invoke: async (options, token) => {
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
        try {
            await mkdir(directory, { recursive: true, mode: 0o700 });
            await chmod(directory, 0o700);
            await copyFile(context.asAbsolutePath('bridge/bridge.js'), bridge);
            const path = pipePath(directory, token);
            server = await startMcpServer({
                token,
                path,
                version: String(context.extension.packageJSON.version),
                call: (name, args, signal) => callTool(name, args, deps, signal),
            });
            await writeFile(connection, JSON.stringify({ path, token, tools: TOOLS }), { mode: 0o600 });
            log.info('AI access: ready.');
        } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === 'EADDRINUSE') {
                log.info('AI access: another VS Code window is serving it.');
            } else {
                log.warn(`AI access: could not start (${code ?? (error as Error).message}).`);
            }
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
            void vscode.window.showInformationMessage('Pelican: AI access is on. For Claude Code, run "Pelican: Copy Claude Code Setup".');
        }),
        vscode.commands.registerCommand('pelican.disableAi', async () => {
            await context.globalState.update(ENABLED, false);
            await context.secrets.delete(TOKEN);
            await rm(connection, { force: true });
            await apply();
            void vscode.window.showInformationMessage('Pelican: AI access is off.');
        }),
        vscode.commands.registerCommand('pelican.copyClaudeSetup', async () => {
            await apply();
            if (!enabled()) {
                void vscode.window.showErrorMessage('Pelican: run "Pelican: Enable AI Access" first.');
                return;
            }
            await vscode.env.clipboard.writeText(
                `claude mcp add pelican --scope user --env ELECTRON_RUN_AS_NODE=1 -- "${stableProgramPath(process.execPath)}" "${bridge}"`,
            );
            void vscode.window.showInformationMessage('Pelican: setup command copied. Run it in a terminal.');
        }),
    );
    void apply();
    if (context.globalState.get(OLD_PORT) !== undefined) {
        void context.globalState.update(OLD_PORT, undefined);
        if (enabled()) {
            void vscode.window.showWarningMessage(
                'Pelican: AI access no longer uses a port. Remove the old "pelican" entry from your AI tool, then run "Pelican: Copy Claude Code Setup".',
            );
        }
    }
}
