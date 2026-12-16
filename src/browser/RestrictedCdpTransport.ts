import WebSocket, { type ClientOptions } from 'ws';
import type { ConnectOverCDPTransport } from 'playwright';
import { validateLoopbackTestWebSocket, validateNumericLoopbackTestEndpoint } from '../core/TestSafetyBoundary.js';

const VERSION_RESPONSE_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 3_000;

interface VersionResponse { webSocketDebuggerUrl?: unknown; }

interface SocketLike {
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): this;
  on(event: 'close', listener: (code: number, reason: unknown) => void): this;
  on(event: 'error', listener: (_error: Error) => void): this;
  on(event: 'unexpected-response', listener: (_request: unknown, response: { statusCode?: number; resume(): void }) => void): this;
  send(data: string, callback?: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
}

export type RestrictedWebSocketConstructor = new (
  address: string | URL,
  protocols?: string | string[],
  options?: ClientOptions
) => SocketLike;

export interface RestrictedCdpTransportDependencies {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: RestrictedWebSocketConstructor;
  timeoutMs?: number;
}

/** A URL-checking ws constructor usable by both the Playwright transport and GAS injection hook. */
export function createRestrictedWebSocketConstructor(
  endpoint: string,
  Base: RestrictedWebSocketConstructor = WebSocket as unknown as RestrictedWebSocketConstructor
): RestrictedWebSocketConstructor {
  validateNumericLoopbackTestEndpoint(endpoint);
  return class RestrictedWebSocket extends Base {
    constructor(address: string | URL, protocols?: string | string[], options: ClientOptions = {}) {
      const validated = validateLoopbackTestWebSocket(endpoint, String(address));
      super(validated, protocols, {
        ...options,
        followRedirects: false,
        maxRedirects: 0
      });
    }
  };
}

function timeoutMs(value: number | undefined): number {
  const selected = value ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(selected) || selected < 100 || selected > 10_000) {
    throw new Error('CDP_TRANSPORT_TIMEOUT_INVALID');
  }
  return selected;
}

async function readBoundedJson(response: Response): Promise<VersionResponse> {
  if (response.status !== 200) throw new Error('CDP_VERSION_RESPONSE_REJECTED');
  const headerLength = response.headers.get('content-length');
  if (headerLength && Number(headerLength) > VERSION_RESPONSE_LIMIT) throw new Error('CDP_VERSION_RESPONSE_TOO_LARGE');
  if (!response.body) throw new Error('CDP_VERSION_RESPONSE_INVALID');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > VERSION_RESPONSE_LIMIT) {
        await reader.cancel();
        throw new Error('CDP_VERSION_RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))); }
  catch { throw new Error('CDP_VERSION_RESPONSE_INVALID'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('CDP_VERSION_RESPONSE_INVALID');
  return parsed as VersionResponse;
}

/**
 * Bounded /json/version discovery followed by numeric-loopback WebSocket authority validation.
 * Both discovery and the socket constructor reject redirects; Playwright receives only the
 * resulting message transport and remains responsible for all CDP protocol behavior.
 */
export async function createRestrictedCdpTransport(
  endpoint: string,
  dependencies: RestrictedCdpTransportDependencies = {}
): Promise<ConnectOverCDPTransport> {
  const httpEndpoint = validateNumericLoopbackTestEndpoint(endpoint);
  const limit = timeoutMs(dependencies.timeoutMs);
  const versionUrl = new URL('/json/version', httpEndpoint);
  let response: Response;
  try {
    response = await (dependencies.fetchImpl ?? fetch)(versionUrl, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(limit)
    });
  } catch { throw new Error('CDP_VERSION_DISCOVERY_FAILED'); }
  const version = await readBoundedJson(response);
  if (typeof version.webSocketDebuggerUrl !== 'string' || version.webSocketDebuggerUrl.length > 4096) {
    throw new Error('CDP_WEBSOCKET_ENDPOINT_INVALID');
  }
  const websocketUrl = validateLoopbackTestWebSocket(endpoint, version.webSocketDebuggerUrl);
  // The validated URL is an IP literal at the exact HTTP authority, so DNS cannot redirect the
  // connection. ws defaults to no redirects; set both options explicitly as a regression guard.
  const Socket = createRestrictedWebSocketConstructor(endpoint, dependencies.WebSocketImpl ?? WebSocket as unknown as RestrictedWebSocketConstructor);
  return new RestrictedWebSocketTransport(websocketUrl, Socket, limit);
}

class RestrictedWebSocketTransport implements ConnectOverCDPTransport {
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
  private socket?: SocketLike;
  private readonly pending: object[] = [];
  private opened = false;
  private closed = false;
  private closeNotified = false;

  constructor(
    private readonly endpoint: URL,
    private readonly Socket: RestrictedWebSocketConstructor,
    private readonly timeout: number
  ) {}

  open(): void {
    if (this.closed || this.socket) return;
    try {
      const socket = new this.Socket(this.endpoint, [], {
        followRedirects: false,
        maxRedirects: 0,
        handshakeTimeout: this.timeout,
        perMessageDeflate: false
      });
      this.socket = socket;
      socket.on('open', () => {
        if (this.closed) { socket.close(); return; }
        this.opened = true;
        for (const message of this.pending.splice(0)) this.sendNow(message);
      });
      socket.on('message', (data, isBinary) => {
        if (this.closed) return;
        try {
          const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
          if (isBinary) throw new Error('binary CDP message');
          const message: unknown = JSON.parse(text);
          if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('invalid CDP message');
          this.onmessage?.(message as object);
        } catch { this.fail('CDP_WEBSOCKET_MESSAGE_INVALID'); }
      });
      socket.on('unexpected-response', (_request, response) => {
        const redirect = (response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400;
        response.resume();
        this.fail(redirect ? 'CDP_WEBSOCKET_REDIRECT_REJECTED' : 'CDP_WEBSOCKET_HANDSHAKE_REJECTED');
      });
      socket.on('error', () => this.fail('CDP_WEBSOCKET_CONNECTION_FAILED'));
      socket.on('close', () => this.notifyClose('CDP_WEBSOCKET_CLOSED'));
    } catch { this.fail('CDP_WEBSOCKET_CONNECTION_FAILED'); }
  }

  send(message: object): void {
    if (this.closed) throw new Error('CDP_WEBSOCKET_CLOSED');
    if (!this.opened) { this.pending.push(message); return; }
    this.sendNow(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending.length = 0;
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) { this.notifyClose('CDP_WEBSOCKET_CLOSED'); return; }
    try { socket.close(); } catch { try { socket.terminate(); } catch { /* best-effort socket teardown */ } }
  }

  private sendNow(message: object): void {
    const socket = this.socket;
    if (!socket || this.closed) return;
    try {
      socket.send(JSON.stringify(message), (error) => { if (error) this.fail('CDP_WEBSOCKET_SEND_FAILED'); });
    } catch { this.fail('CDP_WEBSOCKET_SEND_FAILED'); }
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.pending.length = 0;
    const socket = this.socket;
    this.socket = undefined;
    try { socket?.terminate(); } catch { /* best-effort socket teardown */ }
    this.notifyClose(reason);
  }

  private notifyClose(reason: string): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.onclose?.(reason);
  }
}
