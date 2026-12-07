// Wings console websocket protocol. Tokens are never written to the output.
import { ApiError, WebsocketCredentials } from './api';

export interface Socket {
    send(data: string): void;
    ping(): void;
    close(): void;
    terminate(): void;
    on(event: 'open' | 'pong', listener: () => void): unknown;
    on(event: 'message', listener: (data: { toString(): string }) => void): unknown;
    on(event: 'close', listener: (code: number) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
}

export type SocketFactory = (url: string, origin: string) => Socket;

export interface ConsoleHandlers {
    /** Text produced by the server. May contain escape sequences. */
    output(line: string): void;
    /** Problems reported by the extension or Wings. */
    notice(text: string): void;
    status(state: string): void;
}

export interface ConsoleOptions {
    credentials: () => Promise<WebsocketCredentials>;
    origin: string;
    createSocket: SocketFactory;
    handlers: ConsoleHandlers;
    pingMs?: number;
}

/** Wings drops frames over 4096 bytes and closes the connection. */
export const MAX_COMMAND_BYTES = 3500;
// Wings accepts a burst of 10 commands and then one per second.
const COMMAND_BURST = 10;
const COMMAND_REFILL_MS = 1000;
const MAX_FAILURES = 8;
const MAX_JWT_ERRORS = 3;

export class ConsoleSession {
    private socket?: Socket;
    private authenticated = false;
    private disposed = false;
    private stopped = false;
    private connecting = false;
    private refreshing = false;
    private failures = 0;
    private jwtErrors = 0;
    private state = '';
    /** Connection problems already shown, so retries do not repeat them. */
    private readonly reported = new Set<string>();
    private reconnectTimer?: ReturnType<typeof setTimeout>;
    private pingTimer?: ReturnType<typeof setInterval>;
    private commandTimer?: ReturnType<typeof setTimeout>;
    private readonly queue: string[] = [];
    private allowance = COMMAND_BURST;
    private refilled = Date.now();

    constructor(private readonly options: ConsoleOptions) {}

    /** True once reconnecting has been given up; `start` tries again. */
    get isStopped(): boolean {
        return this.stopped;
    }

    start(): void {
        if (this.disposed) {
            return;
        }
        this.stopped = false;
        this.failures = 0;
        this.reported.clear();
        void this.connect();
    }

    sendCommand(command: string): void {
        if (!this.authenticated) {
            this.notice('Not connected; the command was not sent.');
        } else if (this.state === 'offline') {
            this.notice('The server is offline; the command was not sent.');
        } else if (Buffer.byteLength(JSON.stringify(command)) > MAX_COMMAND_BYTES) {
            this.notice('The command is too long; it was not sent.');
        } else {
            this.queue.push(command);
            this.drain();
        }
    }

    dispose(): void {
        this.disposed = true;
        clearTimeout(this.reconnectTimer);
        this.dropSocket()?.close();
    }

    private async connect(): Promise<void> {
        if (this.connecting || this.socket || this.disposed) {
            return;
        }
        clearTimeout(this.reconnectTimer);
        this.connecting = true;
        try {
            const { token, socket: url } = await this.options.credentials();
            if (this.disposed) {
                return;
            }
            this.open(url, token);
        } catch (error) {
            this.problem((error as Error).message);
            const status = error instanceof ApiError ? error.status : 0;
            if (status === 401 || status === 403 || status === 404) {
                this.giveUp();
            } else {
                this.scheduleReconnect(error instanceof ApiError ? error.retryAfter : undefined);
            }
        } finally {
            this.connecting = false;
        }
    }

    private open(url: string, token: string): void {
        const socket = this.options.createSocket(url, this.options.origin);
        this.socket = socket;
        let alive = true;
        // Listeners of a replaced socket must not affect the current one.
        const current = () => this.socket === socket;

        socket.on('open', () => {
            if (!current()) {
                return;
            }
            this.send('auth', token);
            this.pingTimer = setInterval(() => {
                if (!alive) {
                    socket.terminate();
                    return;
                }
                alive = false;
                socket.ping();
            }, this.options.pingMs ?? 30_000);
        });
        socket.on('pong', () => {
            alive = true;
        });
        socket.on('message', (data) => {
            if (current()) {
                alive = true;
                this.receive(data.toString());
            }
        });
        socket.on('error', (error) => {
            if (!current()) {
                return;
            }
            if (/response: 403/.test(error.message)) {
                this.problem(`Wings refused the connection. Its panel URL or allowed_origins must include ${this.options.origin}.`);
            } else {
                // The socket URL is left out of messages on purpose.
                this.problem(`Connection error (${(error as { code?: string }).code ?? error.message}).`);
            }
        });
        socket.on('close', (code) => {
            if (!current()) {
                return;
            }
            const wasConnected = this.authenticated;
            this.dropSocket();
            if (code === 4409) {
                this.notice('The server is suspended.');
                this.giveUp();
            } else {
                if (wasConnected) {
                    this.notice('Disconnected.');
                }
                this.scheduleReconnect();
            }
        });
    }

    private receive(raw: string): void {
        let event: string;
        let args: string[];
        try {
            const message = JSON.parse(raw) as { event?: unknown; args?: unknown };
            event = String(message.event);
            args = Array.isArray(message.args) ? message.args.map(String) : [];
        } catch {
            return;
        }
        const text = args.join('');
        switch (event) {
            case 'auth success':
                this.jwtErrors = 0;
                if (!this.authenticated) {
                    this.authenticated = true;
                    this.failures = 0;
                    this.reported.clear();
                    this.send('send logs');
                }
                break;
            case 'console output':
            case 'install output':
            case 'transfer logs':
                this.options.handlers.output(text);
                break;
            case 'daemon message':
                this.options.handlers.output(`[daemon] ${text}`);
                break;
            case 'status':
                if (text !== this.state) {
                    this.state = text;
                    this.options.handlers.status(text);
                }
                break;
            case 'token expiring':
            case 'token expired':
                void this.refresh();
                break;
            case 'jwt error':
                this.jwtError(text);
                break;
            case 'daemon error':
                this.notice(text);
                break;
            case 'throttled':
                this.notice(`Wings is throttling "${text}" messages.`);
                break;
        }
    }

    private jwtError(text: string): void {
        if (/connect permission/i.test(text)) {
            this.notice('You are not allowed to use this console.');
            this.dropSocket()?.close();
            this.giveUp();
            return;
        }
        // Wings reports an expired token this way too. A new token normally fixes it.
        if (++this.jwtErrors > MAX_JWT_ERRORS) {
            this.notice('Wings keeps rejecting the token.');
            this.dropSocket()?.close();
            this.scheduleReconnect();
            return;
        }
        void this.refresh();
    }

    private async refresh(): Promise<void> {
        const socket = this.socket;
        if (this.refreshing || !socket) {
            return;
        }
        this.refreshing = true;
        try {
            const { token } = await this.options.credentials();
            if (this.socket === socket) {
                this.send('auth', token);
            }
        } catch (error) {
            // Wings repeats the expiry notice, and closing leads to a reconnect.
            this.notice(`Could not renew the console token. ${(error as Error).message}`);
        } finally {
            this.refreshing = false;
        }
    }

    private send(event: string, ...args: string[]): void {
        this.socket?.send(JSON.stringify({ event, args }));
    }

    private drain(): void {
        if (this.commandTimer) {
            return;
        }
        const earned = Math.floor((Date.now() - this.refilled) / COMMAND_REFILL_MS);
        if (earned > 0) {
            this.allowance = Math.min(COMMAND_BURST, this.allowance + earned);
            this.refilled = Date.now();
        }
        while (this.queue.length > 0 && this.allowance > 0) {
            this.allowance--;
            this.send('send command', this.queue.shift()!);
        }
        if (this.queue.length > 0) {
            this.commandTimer = setTimeout(() => {
                this.commandTimer = undefined;
                this.drain();
            }, COMMAND_REFILL_MS);
        }
    }

    private dropSocket(): Socket | undefined {
        const socket = this.socket;
        this.socket = undefined;
        this.authenticated = false;
        this.jwtErrors = 0;
        this.state = '';
        this.queue.length = 0;
        clearInterval(this.pingTimer);
        clearTimeout(this.commandTimer);
        this.commandTimer = undefined;
        return socket;
    }

    private scheduleReconnect(retryAfter?: number): void {
        if (this.disposed) {
            return;
        }
        if (++this.failures > MAX_FAILURES) {
            this.giveUp();
            return;
        }
        const backoff = Math.min(30, 2 ** (this.failures - 1));
        const seconds = Math.max(backoff, retryAfter ?? 0);
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => void this.connect(), seconds * 1000);
    }

    private giveUp(): void {
        this.stopped = true;
        clearTimeout(this.reconnectTimer);
        this.notice('Not connected. Press Enter to try again.');
    }

    private problem(text: string): void {
        if (!this.reported.has(text)) {
            this.reported.add(text);
            this.notice(text);
        }
    }

    private notice(text: string): void {
        if (!this.disposed) {
            this.options.handlers.notice(text);
        }
    }
}
