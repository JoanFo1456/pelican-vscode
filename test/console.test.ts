import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { ApiError } from '../src/api';
import { ConsoleSession, Socket } from '../src/consoleSession';
import { LineEditor, sanitize } from '../src/lineEditor';
import { createSocket } from '../src/socket';

class FakeSocket extends EventEmitter {
    sent: { event: string; args: string[] }[] = [];
    pings = 0;
    closed = false;
    terminated = false;
    send(data: string) {
        this.sent.push(JSON.parse(data));
    }
    ping() {
        this.pings++;
    }
    close() {
        this.closed = true;
    }
    terminate() {
        this.terminated = true;
        this.emit('close', 1006);
    }
    receive(event: string, ...args: string[]) {
        this.emit('message', JSON.stringify({ event, args }));
    }
    events() {
        return this.sent.map((m) => m.event);
    }
}

function setup() {
    const sockets: FakeSocket[] = [];
    const output: string[] = [];
    const notices: string[] = [];
    let tokens = 0;
    const credentials = vi.fn(async () => ({ token: `token${++tokens}`, socket: 'ws://node/ws' }));
    const origins: string[] = [];
    const session = new ConsoleSession({
        credentials,
        origin: 'http://panel',
        createSocket: (_, origin) => {
            origins.push(origin);
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket as unknown as Socket;
        },
        handlers: { output: (l) => output.push(l), notice: (n) => notices.push(n), status: () => undefined },
    });
    const connect = async () => {
        session.start();
        await vi.advanceTimersByTimeAsync(0);
        sockets[0]!.emit('open');
        sockets[0]!.receive('auth success');
        return sockets[0]!;
    };
    return { session, sockets, output, notices, credentials, origins, connect };
}

describe('ConsoleSession', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it('authenticates, requests logs once and streams output', async () => {
        const t = setup();
        const socket = await t.connect();
        socket.receive('auth success');
        socket.receive('console output', 'hello');
        socket.emit('message', 'not json');
        expect(socket.events()).toEqual(['auth', 'send logs']);
        expect(socket.sent[0]!.args).toEqual(['token1']);
        expect(t.origins).toEqual(['http://panel']);
        expect(t.output).toEqual(['hello']);
        expect(t.notices).toEqual([]);
    });

    it('prints only problems, without repeating them on each retry', async () => {
        const t = setup();
        const socket = await t.connect();
        socket.receive('status', 'starting');
        socket.receive('install started');
        socket.receive('install completed');
        socket.receive('status', 'running');
        expect(t.notices).toEqual([]);
        socket.emit('close', 1006);
        for (let i = 1; i < 12; i++) {
            await vi.advanceTimersByTimeAsync(30_000);
            t.sockets[i]?.emit('error', new Error('refused'));
            t.sockets[i]?.emit('close', 1006);
        }
        expect(t.notices).toEqual(['Disconnected.', 'Connection error (refused).', 'Not connected. Press Enter to try again.']);
    });

    it('refreshes the token on the same socket', async () => {
        const t = setup();
        const socket = await t.connect();
        socket.receive('token expiring');
        socket.receive('token expiring');
        await vi.advanceTimersByTimeAsync(0);
        socket.receive('auth success');
        expect(socket.sent.slice(2)).toEqual([{ event: 'auth', args: ['token2'] }]);
        socket.receive('jwt error', 'jwt: exp claim is invalid');
        await vi.advanceTimersByTimeAsync(0);
        expect(socket.sent.at(-1)).toEqual({ event: 'auth', args: ['token3'] });
        expect(t.sockets).toHaveLength(1);
    });

    it('drops a socket that keeps rejecting tokens', async () => {
        const t = setup();
        const socket = await t.connect();
        for (let i = 0; i < 4; i++) {
            socket.receive('jwt error', 'jwt: created too far in past (denylist)');
            await vi.advanceTimersByTimeAsync(0);
        }
        expect(socket.closed).toBe(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(t.sockets).toHaveLength(2);
    });

    it('sends commands, pacing them to the Wings limit', async () => {
        const t = setup();
        const socket = await t.connect();
        for (let i = 0; i < 12; i++) {
            t.session.sendCommand(`say ${i}`);
        }
        const commands = () => socket.sent.filter((m) => m.event === 'send command');
        expect(commands()).toHaveLength(10);
        await vi.advanceTimersByTimeAsync(2000);
        expect(commands().map((c) => c.args[0]).slice(10)).toEqual(['say 10', 'say 11']);
        t.session.sendCommand('x'.repeat(5000));
        socket.receive('status', 'offline');
        t.session.sendCommand('say');
        expect(commands()).toHaveLength(12);
    });

    it('reconnects with growing delays and then gives up', async () => {
        const t = setup();
        const socket = await t.connect();
        socket.emit('close', 1006);
        await vi.advanceTimersByTimeAsync(999);
        expect(t.sockets).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(t.sockets).toHaveLength(2);
        t.sockets[1]!.emit('close', 1006);
        await vi.advanceTimersByTimeAsync(1999);
        expect(t.sockets).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        for (let i = 2; i < 12 && t.sockets[i]; i++) {
            t.sockets[i]!.emit('close', 1006);
            await vi.advanceTimersByTimeAsync(30_000);
        }
        expect(t.session.isStopped).toBe(true);
        expect(t.sockets).toHaveLength(9);
        t.session.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(t.sockets).toHaveLength(10);
    });

    it('stops on suspension and on permission errors', async () => {
        const t = setup();
        (await t.connect()).emit('close', 4409);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.sockets).toHaveLength(1);
        t.credentials.mockRejectedValueOnce(new ApiError('Permission denied.', 403));
        t.session.start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.session.isStopped).toBe(true);
        expect(t.sockets).toHaveLength(1);
    });

    it('waits for Retry-After before reconnecting', async () => {
        const t = setup();
        t.credentials.mockRejectedValueOnce(new ApiError('Rate limited.', 429, 45));
        t.session.start();
        await vi.advanceTimersByTimeAsync(44_000);
        expect(t.sockets).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(t.sockets).toHaveLength(1);
    });

    it('terminates a silent connection', async () => {
        const t = setup();
        const socket = await t.connect();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(socket.pings).toBe(1);
        expect(socket.terminated).toBe(true);
    });

    it('stays closed after dispose', async () => {
        const t = setup();
        const socket = await t.connect();
        t.session.dispose();
        socket.emit('close', 1000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(socket.closed).toBe(true);
        expect(t.sockets).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('real websocket', () => {
    it('sends the panel Origin and completes the handshake', async () => {
        const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
        await new Promise((resolve) => server.once('listening', resolve));
        const origin = new Promise<string | undefined>((resolve) => {
            server.on('connection', (socket, request) => {
                resolve(request.headers.origin);
                socket.on('message', (data) => {
                    const { event } = JSON.parse(data.toString()) as { event: string };
                    const reply = event === 'auth' ? { event: 'auth success' } : { event: 'console output', args: ['line'] };
                    socket.send(JSON.stringify(reply));
                });
            });
        });
        const { port } = server.address() as { port: number };
        let session!: ConsoleSession;
        const line = new Promise<string>((resolve) => {
            session = new ConsoleSession({
                credentials: async () => ({ token: 't', socket: `ws://127.0.0.1:${port}` }),
                origin: 'https://panel.example',
                createSocket,
                handlers: { output: resolve, notice: () => undefined, status: () => undefined },
            });
        });
        session.start();
        expect(await origin).toBe('https://panel.example');
        expect(await line).toBe('line');
        session.dispose();
        server.close();
    });
});

describe('terminal input and output', () => {
    function editor() {
        const lines: string[] = [];
        let screen = '';
        const e = new LineEditor((t) => (screen += t), (l) => lines.push(l));
        return { e, lines, screen: () => screen };
    }

    it('edits a line, keeps history and handles pastes', () => {
        const { e, lines } = editor();
        e.input('sya\x1b[D\x7f');
        e.input('\x1b[Cy\r');
        e.input('one\r\ntwo\r');
        e.input('\x1b[A\x1b[A\r');
        e.input('junk\x03ok\r');
        expect(lines).toEqual(['say', 'one', 'two', 'one', 'ok']);
    });

    it('redraws the input below printed output', () => {
        const { e, screen } = editor();
        e.input('half');
        e.print('server says');
        expect(screen().endsWith('server says\x1b[0m\r\n\r\x1b[2K> half')).toBe(true);
    });

    it('keeps colours and strips other control sequences', () => {
        expect(sanitize('\x1b[31mred\x1b[0m')).toBe('\x1b[31mred\x1b[0m');
        expect(sanitize('a\x1b]52;c;ZXZpbA==\x07b\x1b[2Jc\x1bcd\x9be\x07\tf')).toBe('abcde\tf');
        expect(sanitize('x\x1b]0;unterminated')).toBe('x');
        expect(sanitize('x\x1b')).toBe('x');
    });
});
