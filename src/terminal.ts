import * as vscode from 'vscode';
import { PelicanApi } from './api';
import { ConsoleSession } from './consoleSession';
import { LineEditor, sanitize } from './lineEditor';
import { createSocket } from './socket';

export function openConsole(api: PelicanApi, uuid: string, name: string, onStatus: (state: string) => void): vscode.Terminal {
    const terminal = vscode.window.createTerminal(consoleOptions(api, uuid, name, onStatus));
    terminal.show();
    return terminal;
}

export function consoleOptions(
    api: PelicanApi,
    uuid: string,
    name: string,
    onStatus: (state: string) => void,
): vscode.ExtensionTerminalOptions {
    const written = new vscode.EventEmitter<string>();
    let session: ConsoleSession | undefined;
    const editor = new LineEditor(
        (text) => written.fire(text),
        (line) => {
            if (session?.isStopped) {
                session.start();
            } else if (line) {
                session?.sendCommand(line);
            }
        },
    );

    const pty: vscode.Pseudoterminal = {
        onDidWrite: written.event,
        // VS Code drops output written before open().
        open: (size) => {
            if (size) {
                editor.resize(size.columns);
            }
            session = new ConsoleSession({
                credentials: () => api.websocket(uuid),
                origin: api.origin,
                createSocket,
                handlers: {
                    output: (line) => editor.print(sanitize(line)),
                    notice: (text) => editor.print(`\x1b[36m[Pelican] ${sanitize(text)}`),
                    status: onStatus,
                },
            });
            session.start();
        },
        close: () => {
            session?.dispose();
            written.dispose();
        },
        handleInput: (data) => editor.input(data),
        setDimensions: (size) => editor.resize(size.columns),
    };

    return { name: `Pelican: ${name}`, pty, iconPath: new vscode.ThemeIcon('server'), isTransient: true };
}

export function closedTerminalOptions(): vscode.ExtensionTerminalOptions {
    const closed = new vscode.EventEmitter<number | void>();
    const written = new vscode.EventEmitter<string>();
    return {
        name: 'Pelican Console',
        isTransient: true,
        pty: { onDidWrite: written.event, onDidClose: closed.event, open: () => closed.fire(), close: () => undefined },
    };
}
