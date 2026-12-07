import WebSocket from 'ws';
import { SocketFactory } from './consoleSession';

export const createSocket: SocketFactory = (url, origin) =>
    new WebSocket(url, { origin, handshakeTimeout: 15_000, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false });
