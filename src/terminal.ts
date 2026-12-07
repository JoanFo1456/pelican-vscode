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
        // Output written before open() is dropped by VS Code, so connect here.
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

    // Transient: a console cannot be revived after a reload, so VS Code should not restore an empty one.
    return { name: `Pelican: ${name}`, pty, iconPath: new vscode.ThemeIcon('server'), isTransient: true };
}

/** For a terminal VS Code insists on creating although the user backed out: it closes at once. */
export function closedTerminalOptions(): vscode.ExtensionTerminalOptions {
    const closed = new vscode.EventEmitter<number | void>();
    const written = new vscode.EventEmitter<string>();
    return {
        name: 'Pelican Console',
        isTransient: true,
        pty: { onDidWrite: written.event, onDidClose: closed.event, open: () => closed.fire(), close: () => undefined },
    };
}
