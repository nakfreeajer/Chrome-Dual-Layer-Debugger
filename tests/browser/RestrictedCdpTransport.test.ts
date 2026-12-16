import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { connectOverCDPOptions } from '../../src/browser/ConnectOptions.js';
import {
  createRestrictedCdpTransport, createRestrictedWebSocketConstructor,
  type RestrictedWebSocketConstructor
} from '../../src/browser/RestrictedCdpTransport.js';
import { GasAdapter } from '../../src/gas/GasAdapter.js';

const endpoint = 'http://127.0.0.1:9222';

function versionResponse(wsUrl = 'ws://127.0.0.1:9222/devtools/browser/synthetic') {
  return new Response(JSON.stringify({ webSocketDebuggerUrl: wsUrl }), { status: 200, headers: { 'content-type': 'application/json' } });
}

class FakeWebSocket extends EventEmitter {
  static created: FakeWebSocket[] = [];
  readonly sent: Array<Record<string, unknown>> = [];
  constructor(readonly address: string | URL, readonly protocols?: string | string[], readonly options: Record<string, unknown> = {}) {
    super();
    FakeWebSocket.created.push(this);
    queueMicrotask(() => this.emit('open'));
  }
  send(data: string, callback?: (error?: Error) => void): void {
    const command = JSON.parse(data) as { id: number; method: string };
    this.sent.push(command);
    const result = command.method === 'Browser.getVersion'
      ? { protocolVersion: '1.3', product: 'Chrome/130.0.0.0', revision: 'offline', userAgent: 'HeadlessChrome/130.0.0.0', jsVersion: 'V8' }
      : {};
    queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({ id: command.id, result })), false));
    callback?.();
  }
  close(): void { this.emit('close', 1000, Buffer.alloc(0)); }
  terminate(): void { this.close(); }
}

const FakeSocketConstructor = FakeWebSocket as unknown as RestrictedWebSocketConstructor;

test('TEST transport uses bounded no-redirect version discovery and the actual ws redirect-off options', async () => {
  FakeWebSocket.created = [];
  let requestedUrl = '';
  let requestInit: RequestInit | undefined;
  const transport = await createRestrictedCdpTransport(endpoint, {
    fetchImpl: async (input, init) => { requestedUrl = String(input); requestInit = init; return versionResponse(); },
    WebSocketImpl: FakeSocketConstructor,
    timeoutMs: 700
  });
  assert.equal(requestedUrl, 'http://127.0.0.1:9222/json/version');
  assert.equal(requestInit?.method, 'GET');
  assert.equal(requestInit?.redirect, 'error');
  assert.ok(requestInit?.signal instanceof AbortSignal);
  transport.open?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeWebSocket.created.length, 1);
  assert.equal(String(FakeWebSocket.created[0].address), 'ws://127.0.0.1:9222/devtools/browser/synthetic');
  assert.equal(FakeWebSocket.created[0].options.followRedirects, false);
  assert.equal(FakeWebSocket.created[0].options.maxRedirects, 0);
  assert.equal(FakeWebSocket.created[0].options.handshakeTimeout, 700);
  transport.close();
});

test('remote, hostname, malformed, credential-bearing and mismatched endpoints fail before socket construction', async () => {
  FakeWebSocket.created = [];
  let fetchCount = 0;
  const fetchImpl = async () => { fetchCount += 1; return versionResponse(); };
  for (const unsafe of ['http://localhost:9222', 'http://localhost.example:9222', 'http://192.168.1.4:9222', 'not-a-url']) {
    await assert.rejects(createRestrictedCdpTransport(unsafe, { fetchImpl, WebSocketImpl: FakeSocketConstructor }));
  }
  assert.equal(fetchCount, 0);
  for (const wsUrl of [
    'ws://user:secret@127.0.0.1:9222/devtools/browser/x',
    'ws://remote.example:9222/devtools/browser/x',
    'ws://127.0.0.2:9222/devtools/browser/x',
    'ws://127.0.0.1:9223/devtools/browser/x',
    'wss://127.0.0.1:9222/devtools/browser/x',
    'not-a-url'
  ]) {
    await assert.rejects(createRestrictedCdpTransport(endpoint, {
      fetchImpl: async () => versionResponse(wsUrl), WebSocketImpl: FakeSocketConstructor
    }));
  }
  assert.equal(FakeWebSocket.created.length, 0);
});

test('version endpoint redirects and oversized or malformed metadata are rejected', async () => {
  await assert.rejects(createRestrictedCdpTransport(endpoint, {
    fetchImpl: async (_input, init) => { assert.equal(init?.redirect, 'error'); return new Response('', { status: 302, headers: { location: 'http://192.0.2.1/' } }); },
    WebSocketImpl: FakeSocketConstructor
  }), /CDP_VERSION_RESPONSE_REJECTED/);
  await assert.rejects(createRestrictedCdpTransport(endpoint, {
    fetchImpl: async () => new Response('x'.repeat(64 * 1024 + 1), { status: 200 }), WebSocketImpl: FakeSocketConstructor
  }), /CDP_VERSION_RESPONSE_TOO_LARGE/);
  await assert.rejects(createRestrictedCdpTransport(endpoint, {
    fetchImpl: async () => new Response('{bad', { status: 200 }), WebSocketImpl: FakeSocketConstructor
  }), /CDP_VERSION_RESPONSE_INVALID/);
});

test('redirect response at the WebSocket handshake is rejected and reports one sanitized close', async () => {
  const unsafeConstructor = class extends EventEmitter {
    constructor() { super(); queueMicrotask(() => this.emit('unexpected-response', {}, { statusCode: 302, resume() {} })); }
    send() {}
    close() {}
    terminate() {}
  } as unknown as RestrictedWebSocketConstructor;
  const transport = await createRestrictedCdpTransport(endpoint, {
    fetchImpl: async () => versionResponse(), WebSocketImpl: unsafeConstructor
  });
  const closes: string[] = [];
  transport.onclose = (reason) => { closes.push(reason ?? ''); };
  transport.open?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, ['CDP_WEBSOCKET_REDIRECT_REJECTED']);
});

test('restricted WebSocket constructor validates before constructing and forces redirects off', () => {
  let constructed = 0;
  class RecordingSocket extends FakeWebSocket {
    constructor(address: string | URL, protocols?: string | string[], options: Record<string, unknown> = {}) {
      constructed += 1;
      super(address, protocols, options);
    }
  }
  const Restricted = createRestrictedWebSocketConstructor(endpoint, RecordingSocket as unknown as RestrictedWebSocketConstructor);
  assert.throws(() => new Restricted('ws://203.0.113.1:9222/devtools/browser/unsafe'), /CDP_WEBSOCKET_DESTINATION_REJECTED/);
  assert.equal(constructed, 0);
  const socket = new Restricted('ws://127.0.0.1:9222/devtools/browser/synthetic', [], { followRedirects: true, maxRedirects: 4 });
  assert.equal(constructed, 1);
  assert.equal((socket as unknown as FakeWebSocket).options.followRedirects, false);
  assert.equal((socket as unknown as FakeWebSocket).options.maxRedirects, 0);
  socket.terminate();
});

test('the guarded transport is accepted by Playwright connectOverCDP and closes through its normal connection path', async () => {
  FakeWebSocket.created = [];
  const transport = await createRestrictedCdpTransport(endpoint, {
    fetchImpl: async () => versionResponse(), WebSocketImpl: FakeSocketConstructor
  });
  transport.open?.();
  const browser = await chromium.connectOverCDP(transport, { ...connectOverCDPOptions(endpoint), timeout: 1_000 });
  assert.equal(browser.isConnected(), true);
  assert.ok(FakeWebSocket.created[0].sent.some((message) => message.method === 'Browser.getVersion'));
  assert.ok(FakeWebSocket.created[0].sent.some((message) => message.method === 'Target.setAutoAttach'));
  await browser.close();
  assert.equal(browser.isConnected(), false);
});

test('GAS TEST ownership remains denied before dependency connection without a trusted fixture lifecycle', async () => {
  let connections = 0;
  let optionsSeen: unknown;
  const gas = new GasAdapter({
    connectBrowserCdp: async (options: { host: string; port: number; WebSocketImpl?: RestrictedWebSocketConstructor }) => { connections += 1; optionsSeen = options; throw new Error('must remain unreachable'); }
  } as never);
  await assert.rejects(gas.connectTestTarget(endpoint, {
    mode: 'TEST', scopeKind: 'FRAME', targetId: 'fixture-target', fixtureId: 'fixture', approvalReference: 'audit-label'
  }), /GAS_OOPIF_TEST_OWNERSHIP_UNVERIFIED/);
  assert.equal(connections, 0);
  assert.equal(optionsSeen, undefined);
});
