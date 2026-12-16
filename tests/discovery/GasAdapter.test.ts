import assert from 'node:assert/strict';
import test from 'node:test';
import { GasAdapter, redactGasSecrets, type GasRemoteDebugApi } from '../../src/gas/GasAdapter.js';
import type { DiscoveredPage } from '../../src/browser/BrowserDiscovery.js';
import { PlaywrightBrowserDiscovery, type RunnerOwnedPageIdentity, type RunnerOwnedPageReceipt } from '../../src/browser/PlaywrightBrowserDiscovery.js';
import { FixtureLifecycleController, fixtureRuntimeIdentitySha256, type FixtureLifecycleJournal, type FixtureRuntimeTargetIdentity, type SyntheticFixtureDriver, type SyntheticFixtureLease } from '../../src/testing/FixtureLifecycle.js';
import type { SmokeTarget } from '../../src/testing/SmokeScenario.js';

function makeFixture() {
  const calls = { connect: 0, discover: 0, attach: 0, wait: 0, list: 0, disconnect: 0, pageClose: 0, browserClose: 0, expectedPort: 9222 };
  const url = 'https://script.google.com/macros/s/example/exec';
  const page = {
    pageId: 'PAGE-0001', contextId: 'CONTEXT-0001', url, mode: 'BROWSER_PLUS_GAS' as const,
    frames: [], executionContextIds: [],
    close: () => { calls.pageClose += 1; },
    browser: { close: () => { calls.browserClose += 1; } }
  } as unknown as DiscoveredPage;
  const state = {
    registries: {
      targets: new Map([
        ['target-native', { targetId: 'target-native', type: 'page', url }],
        ['iframe-native', { targetId: 'iframe-native', type: 'iframe', parentFrameId: 'parent-frame-native', parentId: 'target-native', url: 'https://sandbox.googleusercontent.test/userCodeAppPanel', title: 'userCodeAppPanel' }]
      ]),
      sessions: new Map([
        ['session-native', { sessionId: 'session-native', targetId: 'target-native', parentSessionId: '', detached: false }],
        ['iframe-session-native', { sessionId: 'iframe-session-native', targetId: 'iframe-native', parentSessionId: 'session-native', detached: false }]
      ]),
      frames: new Map([['frame-native', { frameId: 'frame-native', sessionId: 'session-native', parentFrameId: '', url }]]),
      contexts: new Map([['session-native:77', {
        targetId: 'target-native', sessionId: 'session-native', executionContextId: 77,
        frameId: 'frame-native', defaultWorld: true, alive: true
      }]])
    }
  };
  const contexts = [{
    targetId: 'target-native', sessionId: 'session-native', executionContextId: 77,
    frameId: 'frame-native', origin: 'https://script.google.com', name: 'app',
    defaultWorld: true, ignored: false, alive: true
  }];
  const targetInfos = [
    { targetId: 'target-native', type: 'page', url },
    { targetId: 'iframe-native', type: 'iframe', parentFrameId: 'parent-frame-native', parentId: 'target-native', title: 'userCodeAppPanel', url: 'https://sandbox.googleusercontent.test/userCodeAppPanel' }
  ];
  const api: GasRemoteDebugApi = {
    async connectBrowserCdp(options) { calls.connect += 1; assert.deepEqual(options, { host: '127.0.0.1', port: calls.expectedPort }); return state as never; },
    async discoverTargets() { calls.discover += 1; return targetInfos; },
    async attachRecursive(_state, options) {
      calls.attach += 1;
      const selected = targetInfos.find(options.targetSelector);
      assert.ok(selected);
      const targetId = String(selected.targetId);
      return { targetInfo: selected, sessionId: targetId === 'target-native' ? 'session-native' : 'iframe-session-native' };
    },
    async waitForDefaultContexts(_state, options) {
      calls.wait += 1;
      const selected = options.predicate?.(contexts);
      return selected === false || selected === undefined ? contexts : selected;
    },
    listRuntimeContexts() { calls.list += 1; return contexts; },
    async disconnect() { calls.disconnect += 1; },
    redactSecrets(value) { return value; },
    findRuntimeContext: async () => null,
    genericGasProfile: {
      name: 'generic-gas',
      targetSelector: (target, options = {}) => (!options.targetType || target.type === options.targetType)
        && (target.title === 'userCodeAppPanel' || target.url === url),
      buildProbeExpression: () => '({globals:{}})',
      contextPredicate: () => false
    }
  };
  return { calls, page, api, contexts };
}

/** Exercise the real one-use host-page receipt verifier without starting a browser. */
function runnerOwnedPageProof(leaseId: string, identity: RunnerOwnedPageIdentity) {
  const discovery = Object.create(PlaywrightBrowserDiscovery.prototype) as PlaywrightBrowserDiscovery;
  const page = { isClosed: () => false, async close() {} } as unknown as import('playwright').Page;
  const context = { pages: () => [page] } as unknown as import('playwright').BrowserContext;
  const receipt = Object.freeze({}) as RunnerOwnedPageReceipt;
  const state = discovery as unknown as {
    browser: import('playwright').Browser;
    ids: { forContext(value: object): string; forPage(value: object): string };
    runnerOwnedPages: Set<import('playwright').Page>;
    runnerOwnedPageReceipts: Map<RunnerOwnedPageReceipt, { leaseId: string; page: import('playwright').Page;
      context: import('playwright').BrowserContext; contextId: string; pageId: string }>;
    runnerOwnedFixtureLeases: Set<string>;
  };
  state.browser = { contexts: () => [context] } as unknown as import('playwright').Browser;
  state.ids = { forContext: () => identity.contextId, forPage: () => identity.pageId };
  state.runnerOwnedPages = new Set([page]);
  state.runnerOwnedPageReceipts = new Map([[receipt, { leaseId, page, context,
    contextId: identity.contextId, pageId: identity.pageId }]]);
  state.runnerOwnedFixtureLeases = new Set([leaseId]);
  const verification = discovery.consumeRunnerOwnedPageReceipt(receipt, leaseId, page, identity);
  assert.ok(verification, 'created host PAGE must have a valid one-use ownership receipt');
  return { page, verification };
}

test('GasAdapter stays inactive unless the exact URL prefix selects GAS', async () => {
  const { calls, page, api } = makeFixture();
  const adapter = new GasAdapter(api);
  const ordinary = await adapter.discover({ ...page, url: 'https://example.test/?next=https://script.google.com/macros/', mode: 'BROWSER_PLUS_GAS' }, 'http://127.0.0.1:9222');
  assert.deepEqual(ordinary, { active: false, reason: 'BROWSER_ONLY' });
  assert.equal(calls.connect, 0);
  assert.equal(calls.attach, 0);
});

test('GAS redaction handles known Apps Script URL layouts and URL privacy fields', () => {
  const cases = [
    ['https://script.google.com/macros/s/CDLD_PATH_A1/exec', 'CDLD_PATH_A1'],
    ['https://SCRIPT.GOOGLE.COM/MACROS/S/CDLD_PATH_B2/EXEC', 'CDLD_PATH_B2'],
    ['https://script.google.com/a/macros/CDLD_DOMAIN_C3/s/CDLD_PATH_C4/exec', 'CDLD_DOMAIN_C3'],
    ['https://script.google.com/a/macros/CDLD_DOMAIN_C3/s/CDLD_PATH_C4/exec', 'CDLD_PATH_C4'],
    ['https://script.google.com/macros/d/CDLD_PATH_D4/usercodeapp', 'CDLD_PATH_D4'],
    ['/macros/s/CDLD_PATH_E5/exec?x=private#CDLD_TEST_FRAGMENT_E', 'CDLD_PATH_E5'],
    ['prefix https://user:pass@script.google.com/macros/s/CDLD_PATH_F6/exec?x=private#CDLD_TEST_FRAGMENT_F suffix', 'CDLD_PATH_F6']
  ] as const;

  for (const [input, secret] of cases) {
    const output = redactGasSecrets(input);
    assert.equal(output.includes(secret), false, 'known route identifier is removed');
  }
  const absolute = redactGasSecrets('https://user:CDLD_CREDENTIAL_G@script.google.com/macros/s/id/exec?ordinary=CDLD_QUERY_G#CDLD_FRAGMENT_G');
  for (const secret of ['CDLD_CREDENTIAL_G', 'CDLD_QUERY_G', 'CDLD_FRAGMENT_G', 'user']) {
    assert.equal(absolute.includes(secret), false, 'URL credential, query and fragment data are removed');
  }
  assert.match(absolute, /script\.google\.com/);
  const nonSecretFragment = redactGasSecrets('https://example.test/safe/path#section-name');
  assert.equal(nonSecretFragment.includes('section-name'), false);
  const wholeWss = redactGasSecrets('wss://user:pass@example.test/socket?ordinary=CDLD_Q1#CDLD_F1');
  for (const sensitive of ['user', 'pass', 'CDLD_Q1', 'CDLD_F1']) {
    assert.equal(wholeWss.includes(sensitive), false, 'whole-input wss URL privacy fields are removed');
  }
  assert.match(wholeWss, /^wss:\/\/example\.test\/socket\?ordinary=%5BREDACTED%5D#\[REDACTED\]$/);
  const wholeHttps = redactGasSecrets('https://user:pass@example.test/socket?ordinary=CDLD_Q2#CDLD_F2');
  for (const sensitive of ['user', 'pass', 'CDLD_Q2', 'CDLD_F2']) {
    assert.equal(wholeHttps.includes(sensitive), false, 'whole-input https URL privacy fields are removed');
  }
});

test('GAS redaction handles embedded and malformed URL-like strings without broad path masking', () => {
  const embedded = redactGasSecrets('seen at https://script.google.com/macros/s/CDLD_PATH_I9/exec.');
  assert.equal(embedded.includes('CDLD_PATH_I9'), false);
  const malformed = redactGasSecrets('bad https://[invalid/macros/s/CDLD_PATH_K1/exec#CDLD_FRAGMENT_K1');
  assert.equal(malformed.includes('CDLD_PATH_K1'), false);
  assert.equal(malformed.includes('CDLD_FRAGMENT_K1'), false);
  const unrelated = redactGasSecrets('https://example.test/macros/s/CDLD_PATH_U1/other');
  assert.equal(unrelated.includes('CDLD_PATH_U1'), true);
  const unrelatedPath = redactGasSecrets('https://example.test/safe/macros/value?token=private#section');
  assert.match(unrelatedPath, /^https:\/\/example\.test\/safe\/macros\/value\?token=%5BREDACTED%5D#\[REDACTED\]$/);
  assert.equal(redactGasSecrets('plain macros text /safe/s/value'), 'plain macros text /safe/s/value');
  const alreadyRedacted = redactGasSecrets('https://script.google.com/macros/s/[REDACTED]/exec#%5BREDACTED%5D');
  assert.equal(redactGasSecrets(alreadyRedacted), alreadyRedacted);
  const ordinaryHash = redactGasSecrets('diagnostic item #123 remains visible');
  assert.equal(ordinaryHash, 'diagnostic item #123 remains visible');
  const relativeFragment = redactGasSecrets('/macros/s/relative-id/exec#CDLD_TEST_RELATIVE_FRAGMENT_I');
  assert.equal(relativeFragment.includes('CDLD_TEST_RELATIVE_FRAGMENT_I'), false);
});

test('GAS redaction is idempotent and keeps structural URL shape', () => {
  const once = redactGasSecrets('https://script.google.com/a/macros/tenant-x/s/deployment-y/exec?x=1#fragment');
  assert.equal(redactGasSecrets(once), once);
  assert.match(once, /\/a\/macros\/\[REDACTED\]\/s\/\[REDACTED\]\/exec/);
  assert.match(once, /\?x=%5BREDACTED%5D/);
  assert.match(once, /#\[REDACTED\]$/);
});

test('GasAdapter applies hardened redaction to returned target, frame and context evidence', async () => {
  const { api, page, contexts } = makeFixture();
  const originalConnect = api.connectBrowserCdp;
  let capturedState: unknown;
  api.connectBrowserCdp = async (options) => {
    const state = await originalConnect(options);
    capturedState = state;
    return state;
  };
  api.discoverTargets = async () => [
    { targetId: 'target-native', type: 'page', url: page.url },
    { targetId: 'iframe-native', type: 'iframe', parentFrameId: 'parent-frame-native', parentId: 'target-native', url: 'https://sandbox.googleusercontent.test/userCodeAppPanel' }
  ];
  const adapter = new GasAdapter(api);
  const result = await adapter.discover(page, 'http://127.0.0.1:9222');
  assert.equal(result.active, true);
  if (!result.active || !capturedState) return;
  const state = capturedState as { registries: { targets: Map<string, Record<string, unknown>>; frames: Map<string, Record<string, unknown>>; contexts: Map<string, Record<string, unknown>> } };
  state.registries.targets.get('target-native')!.url = 'https://script.google.com/macros/s/CDLD_PATH_T1/exec';
  state.registries.frames.get('frame-native')!.url = 'https://script.google.com/macros/d/CDLD_PATH_F1/usercodeapp';
  contexts[0].origin = 'https://script.google.com/a/macros/CDLD_DOMAIN_J2/s/CDLD_ORIGIN_J3/exec';
  api.listRuntimeContexts = () => contexts;
  // Re-run with the fake dependency state populated with privacy-sensitive evidence.
  await adapter.disconnect();
  const populated = await adapter.discover(page, 'http://127.0.0.1:9222');
  assert.equal(populated.active, true);
  if (!populated.active) return;
  const serialized = JSON.stringify({ targets: populated.targets, frames: populated.frames, contexts: populated.contexts });
  for (const secret of ['CDLD_PATH_T1', 'CDLD_PATH_F1', 'CDLD_DOMAIN_J2', 'CDLD_ORIGIN_J3']) {
    assert.equal(serialized.includes(secret), false, 'returned GAS evidence does not retain route identifiers');
  }
  await adapter.disconnect();
});

test('GasAdapter delegates recursive discovery and preserves dependency-native IDs, then disconnects only', async () => {
  const { calls, page, api } = makeFixture();
  const adapter = new GasAdapter(api);
  const result = await adapter.discover(page, 'http://127.0.0.1:9222');
  assert.equal(result.active, true);
  if (!result.active) return;
  assert.equal(result.selectedTargetId, 'target-native');
  assert.equal(result.attachedSessionId, 'session-native');
  assert.deepEqual(result.attachedTargets, [
    { targetId: 'target-native', sessionId: 'session-native' },
    { targetId: 'iframe-native', sessionId: 'iframe-session-native' }
  ]);
  assert.deepEqual(result.frames.map((frame) => frame.frameId), ['frame-native']);
  assert.deepEqual(result.contexts.map((context) => context.executionContextId), [77]);
  assert.equal(calls.connect, 1);
  assert.equal(calls.discover, 1);
  assert.equal(calls.attach, 2);
  assert.equal(calls.wait, 1);
  assert.equal(calls.list, 1);
  await adapter.disconnect();
  assert.equal(calls.disconnect, 1);
  assert.equal(calls.pageClose, 0);
  assert.equal(calls.browserClose, 0);
});

test('TEST GAS attachment and scoped commands fail closed when downstream ownership is unverified', async () => {
  const { calls, api } = makeFixture();
  const adapter = new GasAdapter(api);
  await assert.rejects(adapter.connectTestTarget('http://127.0.0.1:9444', {
    mode: 'TEST', scopeKind: 'FRAME', targetId: 'target-native', fixtureId: 'synthetic-fixture', approvalReference: 'caller-supplied-label'
  }), /GAS_OOPIF_TEST_OWNERSHIP_UNVERIFIED/);
  assert.equal(calls.connect, 0);
  await assert.rejects(adapter.connectTestTarget('http://remote.example:9444', {
    mode: 'TEST', scopeKind: 'FRAME', targetId: 'target-native', fixtureId: 'synthetic-fixture', approvalReference: 'caller-supplied-label'
  }), /CDP_ENDPOINT_LOOPBACK_REQUIRED/);
  assert.equal(calls.connect, 0);
  await assert.rejects(adapter.sendScopedCommand({ mode: 'TEST', targetId: 'target-native', sessionId: 'session-native', method: 'Runtime.evaluate' } as never), /GAS_OOPIF_TEST_OWNERSHIP_UNVERIFIED/);
  assert.equal(calls.connect, 0);
});

test('GAS TEST uses dependency-native FRAME identity only after trusted fixture attestation and run start', async () => {
  const target: SmokeTarget = { pageUrl: 'http://127.0.0.1/host', scope: { kind: 'FRAME', url: 'http://127.0.0.1/child' } };
  const identity: FixtureRuntimeTargetIdentity = { backend: 'GAS_OOPIF', scopeKind: 'FRAME', targetId: 'child-frame',
    sessionId: 'iframe-session', executionContextId: 77, frameId: 'child-frame', pageFrameId: 'parent-frame-native',
    playwrightFrameId: 'child-frame', parentFrameId: 'parent-frame-native' };
  const lease: SyntheticFixtureLease = { schemaVersion: 1, kind: 'CDLD_SYNTHETIC_FIXTURE_LEASE', ownership: 'CDLD_SYNTHETIC',
    fixtureId: 'gas-fixture', driverId: 'gas-driver', leaseId: 'gas-lease', target, ownedResourceIds: ['fixture-resource'] };
  const driver: SyntheticFixtureDriver = { driverId: 'gas-driver', async setup() { return lease; }, async verifyOwnership() { return true; },
    async reset() {}, async verifyReset() { return true; }, async attestTargetBinding(actualLease, actual, challenge) {
      if (actualLease.leaseId !== lease.leaseId || fixtureRuntimeIdentitySha256(actual) !== fixtureRuntimeIdentitySha256(identity)) return null;
      return { schemaVersion: 1, kind: 'CDLD_FIXTURE_TARGET_ATTESTATION', driverId: 'gas-driver', leaseId: lease.leaseId,
        challenge, attestationId: 'gas-attestation', runtimeIdentitySha256: fixtureRuntimeIdentitySha256(actual) };
    }, async teardown() {}, async verifyCleanup() { return true; } };
  const journal: FixtureLifecycleJournal = { async record() {}, async close() {} };
  const lifecycle = new FixtureLifecycleController({ driver, request: { fixtureId: lease.fixtureId, target }, runId: 'gas-test-run', journal });
  await lifecycle.prepare();
  const targetRecord = { targetId: identity.targetId, type: 'iframe', parentFrameId: identity.parentFrameId,
    url: target.scope.kind === 'FRAME' ? target.scope.url : '' };
  const state = { connected: true, timeoutMs: 1000, router: { connected: true }, registries: {
    targets: new Map([[identity.targetId, { ...targetRecord, destroyed: false }]]),
    sessions: new Map([[identity.sessionId, { sessionId: identity.sessionId, targetId: identity.targetId, detached: false }]]),
    frames: new Map([[identity.frameId, { frameId: identity.frameId, sessionId: identity.sessionId, detached: false }]]),
    contexts: new Map([[`${identity.sessionId}:${identity.executionContextId}`, { ...identity, alive: true, defaultWorld: true }]])
  } };
  const calls: string[] = [];
  const api = { async connectBrowserCdp(options: { WebSocketImpl?: unknown }) { assert.ok(options.WebSocketImpl); calls.push('connect'); return state; },
    async discoverTargets() { return [targetRecord]; }, async attachRecursive() { return { targetInfo: targetRecord, sessionId: identity.sessionId }; },
    async waitForDefaultContexts(_state: unknown, options: { predicate?: (items: unknown[]) => unknown }) {
      const contexts = [{ ...identity, defaultWorld: true, alive: true }]; return options.predicate?.(contexts) || contexts;
    }, async disconnect() { calls.push('disconnect'); }, async sendScopedCdpCommand(_state: unknown, request: { method: string }) { calls.push(`send:${request.method}`); return { ok: true }; },
    redactSecrets(value: string) { return value; }, findRuntimeContext: async () => null,
    genericGasProfile: { name: 'generic-gas', targetSelector: () => false, buildProbeExpression: () => '', contextPredicate: () => false } } as unknown as GasRemoteDebugApi;
  const adapter = new GasAdapter(api);
  const contexts = await adapter.connectTestTarget('http://127.0.0.1:9444', { mode: 'TEST', scopeKind: 'FRAME', targetId: identity.targetId,
    fixtureId: lease.fixtureId, approvalReference: 'audit-only' }, lifecycle);
  assert.deepEqual(contexts, [{ targetId: identity.targetId, sessionId: identity.sessionId, executionContextId: identity.executionContextId,
    frameId: identity.frameId, defaultWorld: true, parentFrameId: identity.parentFrameId }]);
  await assert.rejects(adapter.sendScopedCommand({ targetId: identity.targetId, sessionId: identity.sessionId, method: 'Runtime.evaluate',
    executionContextId: identity.executionContextId, params: { contextId: identity.executionContextId },
    testAuthorization: { mode: 'TEST', targetId: identity.targetId, fixtureId: lease.fixtureId } }), /GAS_OOPIF_TEST_OWNERSHIP_UNVERIFIED/);
  const hostPageIdentity: RunnerOwnedPageIdentity = { backend: 'PLAYWRIGHT', scopeKind: 'PAGE', contextId: 'HOST-CONTEXT-1', pageId: 'HOST-PAGE-1' };
  const hostPage = runnerOwnedPageProof(lease.leaseId, hostPageIdentity);
  await lifecycle.bindTarget({ fixtureId: lease.fixtureId, target, runtimeIdentity: identity,
    ownerVerification: hostPage.verification, ownerIdentity: hostPageIdentity, page: hostPage.page });
  adapter.authorizeTestTargetBinding(lifecycle, identity);
  await assert.rejects(adapter.sendScopedCommand({ targetId: identity.targetId, sessionId: identity.sessionId, method: 'Runtime.evaluate',
    executionContextId: identity.executionContextId, params: { contextId: identity.executionContextId },
    testAuthorization: { mode: 'TEST', targetId: identity.targetId, fixtureId: lease.fixtureId } }), /FIXTURE_PRECONDITIONS_NOT_VERIFIED/);
  await lifecycle.startRun();
  assert.deepEqual(await adapter.sendScopedCommand({ targetId: identity.targetId, sessionId: identity.sessionId, method: 'Runtime.evaluate',
    executionContextId: identity.executionContextId, params: { contextId: identity.executionContextId },
    testAuthorization: { mode: 'TEST', targetId: identity.targetId, fixtureId: lease.fixtureId } }), { ok: true });
  targetRecord.parentFrameId = 'different-parent-frame';
  await assert.rejects(adapter.sendScopedCommand({ targetId: identity.targetId, sessionId: identity.sessionId, method: 'Runtime.evaluate',
    executionContextId: identity.executionContextId, params: { contextId: identity.executionContextId },
    testAuthorization: { mode: 'TEST', targetId: identity.targetId, fixtureId: lease.fixtureId } }), /GAS_TEST_NATIVE_PARENT_BINDING_STALE/);
  targetRecord.parentFrameId = identity.parentFrameId;
  await assert.rejects(adapter.sendScopedCommand({ targetId: identity.targetId, sessionId: 'foreign-session', method: 'Runtime.evaluate',
    executionContextId: identity.executionContextId, params: { contextId: identity.executionContextId },
    testAuthorization: { mode: 'TEST', targetId: identity.targetId, fixtureId: lease.fixtureId } }), /GAS_OOPIF_TEST_OWNERSHIP_UNVERIFIED/);
  state.registries.frames.get(identity.frameId)!.detached = true;
  await assert.rejects(adapter.sendScopedCommand({ targetId: identity.targetId, sessionId: identity.sessionId, method: 'Runtime.evaluate',
    executionContextId: identity.executionContextId, params: { contextId: identity.executionContextId },
    testAuthorization: { mode: 'TEST', targetId: identity.targetId, fixtureId: lease.fixtureId } }), /GAS_TEST_RUNTIME_IDENTITY_STALE/);
  assert.deepEqual(calls, ['connect', 'send:Runtime.evaluate']);
  await adapter.disconnect();
  assert.equal(calls.at(-1), 'disconnect');
  await lifecycle.finishRun('FAIL');
  assert.equal((await lifecycle.finish('VERIFIED')).overallStatus, 'FAIL');
});
