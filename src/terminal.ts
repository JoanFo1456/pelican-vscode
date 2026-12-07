import * as vscode from 'vscode';
import { PelicanApi } from './api';
import { ConsoleSession } from './consoleSession';
import { LineEditor, sanitize } from './lineEditor';
import { createSocket } from './socket';

export function openConsole(api: PelicanApi, uuid: string, name: string, onStatus: (state: string) => void): vscode.Terminal {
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
            editor.print(`\x1b[36m[Pelican] Console of ${sanitize(name)}. Input goes to the game server, not to a shell.`);
            session.start();
        },
        close: () => {
            session?.dispose();
            written.dispose();
        },
        handleInput: (data) => editor.input(data),
        setDimensions: (size) => editor.resize(size.columns),
    };

    const terminal = vscode.window.createTerminal({ name: `Pelican: ${name}`, pty, iconPath: new vscode.ThemeIcon('server') });
    terminal.show();
    return terminal;
}
