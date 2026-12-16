import assert from 'node:assert/strict';
import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { consumeTrustedRuntimeTargetBindingEvidence, TestPageSession } from '../../src/testing/TestPageSession.js';
import { parseSmokeScenario } from '../../src/testing/SmokeScenarioParser.js';
import { PlaywrightBrowserDiscovery, type RunnerOwnedPageReceipt } from '../../src/browser/PlaywrightBrowserDiscovery.js';
import type { GasAdapter } from '../../src/gas/GasAdapter.js';
import type { Page, Frame } from 'playwright';
import { SessionIds } from '../../src/core/SessionIds.js';
import { fixtureRuntimeIdentitySha256, type FixtureLifecycleEvidence, type FixtureLifecycleJournal, type FixtureRuntimeTargetIdentity, type SyntheticFixtureDriver, type SyntheticFixtureLease } from '../../src/testing/FixtureLifecycle.js';
import { Timeline } from '../../src/trace/Timeline.js';
import { runSmokeScenario } from '../../src/testing/SmokeRunner.js';

function scenario(kind: 'PAGE' | 'FRAME' = 'PAGE', pageUrl = 'http://127.0.0.1/outer', frameUrl = 'http://localhost/child') {
  return parseSmokeScenario({ schemaVersion: 1, scenarioId: 'session-fixture', target: {
    pageUrl, scope: kind === 'PAGE' ? { kind } : { kind, url: frameUrl }
  }, steps: [{ stepId: 'ready', kind: 'action', operation: 'ready' }] });
}

function setup(targetScenario = scenario()) {
  const pageUrl = targetScenario.target.pageUrl;
  const frameUrl = targetScenario.target.scope.kind === 'FRAME' ? targetScenario.target.scope.url : 'http://localhost/child';
  const events: string[] = [];
  const nativeIdentities: FixtureRuntimeTargetIdentity[] = [];
  let ownerPage: Page;
  const fakeFrame = { url: () => frameUrl, page: () => ownerPage, parentFrame: () => mainFrame,
    async waitForLoadState(state: string) { events.push(`frame:${state}`); } } as unknown as Frame;
  const mainFrame = { url: () => pageUrl } as unknown as Frame;
  const pageHandlers = new Map<string, Set<(event: any) => void>>();
  const ownedPage = { url: () => pageUrl, mainFrame: () => mainFrame, frames: () => [mainFrame, fakeFrame], isClosed: () => false,
    locator(selector: string) { return { async fill(value: string) { events.push(`fill:${selector}:${value}`); } }; },
    on(event: string, handler: (event: any) => void) { const handlers = pageHandlers.get(event) ?? new Set(); handlers.add(handler); pageHandlers.set(event, handlers); },
    off(event: string, handler: (event: any) => void) { pageHandlers.get(event)?.delete(handler); },
    async close() { events.push('owned:close'); } } as unknown as Page;
  ownerPage = ownedPage;
  const existingPage = { isClosed: () => false, async close() { events.push('existing:close'); } } as unknown as Page;
  const discovered = { pageId: 'PAGE-0001', contextId: 'CONTEXT-0001', url: pageUrl, mode: 'BROWSER_ONLY', frames: [
    { frameId: 'FRAME-0001', protocolFrameId: 'p1', url: pageUrl, children: [] },
    { frameId: 'FRAME-0002', protocolFrameId: 'p2', url: frameUrl, children: [] }
  ], executionContextIds: [] };
  const ownerReceipt = Object.freeze({}) as RunnerOwnedPageReceipt;
  const discovery = Object.create(PlaywrightBrowserDiscovery.prototype) as PlaywrightBrowserDiscovery;
  const ownerContext = { pages: () => [ownedPage] } as unknown as import('playwright').BrowserContext;
  const discoveryState = discovery as unknown as {
    browser: import('playwright').Browser;
    ids: { forContext(value: object): string; forPage(value: object): string };
    runnerOwnedPages: Set<Page>;
    runnerOwnedPageReceipts: Map<RunnerOwnedPageReceipt, { leaseId: string; page: Page; context: import('playwright').BrowserContext; contextId: string; pageId: string }>;
    runnerOwnedFixtureLeases: Set<string>;
  };
  discoveryState.browser = { contexts: () => [ownerContext] } as unknown as import('playwright').Browser;
  discoveryState.ids = { forContext: () => 'CONTEXT-0001', forPage: () => 'PAGE-0001' };
  discoveryState.runnerOwnedPages = new Set([ownedPage]);
  discoveryState.runnerOwnedPageReceipts = new Map([[ownerReceipt, { leaseId: 'lease-1', page: ownedPage, context: ownerContext,
    contextId: 'CONTEXT-0001', pageId: 'PAGE-0001' }]]);
  discoveryState.runnerOwnedFixtureLeases = new Set(['lease-1']);
  Object.assign(discovery, {
    async createRunnerOwnedPage(_url: string, intent: { mode: string; fixtureId: string; approvalReference: string }, leaseId?: string) {
      events.push(`create:owned:${intent.mode}`);
      return { page: ownedPage, pageId: 'PAGE-0001', discovered, ...(leaseId ? { ownerReceipt } : {}) };
    },
    async selectRunnerOwnedFrame(_page: Page, url: string) {
      events.push(`select:${url}`);
      await fakeFrame.waitForLoadState('load');
      return { frame: fakeFrame, frameId: 'FRAME-0002' };
    },
    async observeRunnerOwnedOopifFrame(_page: Page, _frame: Frame) {
      events.push('native-frame:observed');
      return { pageFrameId: 'HOST-FRAME', frameId: 'F-1' };
    },
    async closeRunnerOwnedPage(page: Page) { events.push(page === ownedPage ? 'owned:close' : 'existing:close'); },
    async disconnect() { events.push('playwright:disconnect'); }
  });
  const consumeOwnerReceipt = discovery.consumeRunnerOwnedPageReceipt.bind(discovery);
  (discovery as unknown as { consumeRunnerOwnedPageReceipt: (...args: Parameters<typeof consumeOwnerReceipt>) => ReturnType<typeof consumeOwnerReceipt> })
    .consumeRunnerOwnedPageReceipt = (...args) => {
      const proof = consumeOwnerReceipt(...args);
      events.push(proof ? 'owner:receipt-verified' : 'owner:receipt-rejected');
      return proof;
    };
  const gasCalls: Array<{ endpoint: string; targetId: string; fixtureId: string }> = [];
  const gas = {
    async connectTestTarget(endpoint: string, authorization: { targetId: string; fixtureId: string }) {
      gasCalls.push({ endpoint, targetId: authorization.targetId, fixtureId: authorization.fixtureId });
      events.push('gas:attach');
      return [{ targetId: authorization.targetId, sessionId: 'SESSION-1', executionContextId: 31, frameId: 'F-1', defaultWorld: true, parentFrameId: 'HOST-FRAME' }];
    },
    authorizeTestTargetBinding(_lifecycle: unknown, _identity: FixtureRuntimeTargetIdentity) { events.push('gas:binding-verified'); },
    async disconnect() { events.push('gas:disconnect'); }
  } as unknown as GasAdapter;
  const result = { events, nativeIdentities, fakeFrame, mainFrame, pageHandlers, ownedPage, existingPage, discovery, gas, gasCalls };
  testSetups.set(discovery, result);
  return result;
}

const testSetups = new WeakMap<object, ReturnType<typeof setup>>();

test('PLAYWRIGHT binds to the runner-owned page and never selects or closes an existing page', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas });
  assert.equal(session.selectedScope, f.ownedPage);
  assert.equal(session.backend.targetId, 'PAGE-0001');
  assert.equal(session.authorization.targetId, 'PAGE-0001');
  await session.close();
  await session.close();
  assert.equal(f.events.filter((item) => item === 'owned:close').length, 1);
  assert.equal(f.events.includes('existing:close'), false);
  assert.ok(f.events.includes('playwright:disconnect'));
});

function lifecycleDriver(f: ReturnType<typeof setup>, overrides: Partial<SyntheticFixtureDriver> = {}, expectedIdentity: FixtureRuntimeTargetIdentity =
  { backend: 'PLAYWRIGHT', scopeKind: 'PAGE', contextId: 'CONTEXT-0001', pageId: 'PAGE-0001' }): SyntheticFixtureDriver {
  const target = scenario(expectedIdentity.scopeKind).target;
  const lease: SyntheticFixtureLease = { schemaVersion: 1, kind: 'CDLD_SYNTHETIC_FIXTURE_LEASE', ownership: 'CDLD_SYNTHETIC',
    fixtureId: 'session-fixture', driverId: 'session-driver', leaseId: 'lease-1', target, ownedResourceIds: ['owned-fixture'] };
  return { driverId: 'session-driver', async setup() {
      assert.equal(f.events.some((item) => item.startsWith('create:owned')), false, 'fixture resource lease precedes runner page creation');
      f.events.push('fixture:setup'); return lease;
    },
    async verifyOwnership() { f.events.push('fixture:verify-ownership'); return true; }, async reset() { f.events.push('fixture:reset'); },
    async verifyReset() { f.events.push('fixture:verify-reset'); return true; },
    async attestTargetBinding(actualLease: SyntheticFixtureLease, identity: FixtureRuntimeTargetIdentity, challenge: string) {
      f.events.push('fixture:attest-target');
      f.nativeIdentities.push(identity);
      if (!consumeTrustedRuntimeTargetBindingEvidence(identity, actualLease.fixtureId, actualLease.leaseId)) return null;
      const runtimeCreated = expectedIdentity.backend === 'PLAYWRIGHT' ? f.events.includes('create:owned:TEST') : f.events.includes('gas:attach');
      if (!runtimeCreated || actualLease.leaseId !== lease.leaseId || fixtureRuntimeIdentitySha256(identity) !== fixtureRuntimeIdentitySha256(expectedIdentity)) return null;
      return { schemaVersion: 1, kind: 'CDLD_FIXTURE_TARGET_ATTESTATION', driverId: 'session-driver', leaseId: actualLease.leaseId,
        challenge, attestationId: 'attestation-1', runtimeIdentitySha256: fixtureRuntimeIdentitySha256(identity) };
    },
    async teardown() { f.events.push('fixture:teardown'); },
    async verifyCleanup() { f.events.push('fixture:verify-cleanup'); return true; }, ...overrides };
}

function lifecycleJournal(): FixtureLifecycleJournal {
  return { async record(_entry: FixtureLifecycleEvidence) {}, async close() {} };
}

function inertHttpServer(index: number) {
  let address: { address: string; family: string; port: number } | null = null;
  return {
    listening: false,
    once() { return this; },
    off() { return this; },
    listen(options: { host: string }, callback: () => void) {
      address = { address: options.host, family: options.host === '::1' ? 'IPv6' : 'IPv4', port: 49000 + index };
      this.listening = true;
      queueMicrotask(callback);
    },
    address() { return address; },
    close(callback: (error?: Error) => void) { this.listening = false; address = null; callback(); },
  };
}

async function openTestSession(options: Parameters<typeof TestPageSession.open>[0]) {
  if (!options.fixtureLifecycle) {
    const fixture = options.discovery ? testSetups.get(options.discovery) : undefined;
    if (!fixture) throw new Error('test fixture is unavailable');
    const scopeKind = options.scenario?.target.scope.kind ?? options.target?.scope.kind ?? 'PAGE';
    const expectedIdentity: FixtureRuntimeTargetIdentity = options.backend === 'GAS_OOPIF'
      ? { backend: 'GAS_OOPIF', scopeKind: 'FRAME', targetId: 'F-1', sessionId: 'SESSION-1', executionContextId: 31, frameId: 'F-1',
        pageFrameId: 'HOST-FRAME', playwrightFrameId: 'F-1', parentFrameId: 'HOST-FRAME' }
      : scopeKind === 'PAGE'
        ? { backend: 'PLAYWRIGHT', scopeKind, contextId: 'CONTEXT-0001', pageId: 'PAGE-0001' }
        : { backend: 'PLAYWRIGHT', scopeKind, contextId: 'CONTEXT-0001', pageId: 'PAGE-0001', frameId: 'FRAME-0002', protocolFrameId: 'p2' };
    options = { ...options, fixtureLifecycle: { driver: lifecycleDriver(fixture, {}, expectedIdentity), runId: 'test-owned-fixture', journal: lifecycleJournal() } };
  }
  return TestPageSession.open(options);
}

test('direct PLAYWRIGHT TEST session without trusted fixture ownership fails before connection or page creation', async () => {
  const f = setup();
  await assert.rejects(TestPageSession.open({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT',
    approvalReference: 'caller-label-only', fixtureId: 'caller-fixture', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas }),
  /TEST_FIXTURE_OWNERSHIP_REQUIRED/);
  assert.equal(f.events.some((event) => event.startsWith('create:owned')), false);
  assert.equal(f.events.includes('playwright:disconnect'), false);
});

test('opt-in fixture lifecycle setup and reset verification precede runner-owned page creation', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas,
    fixtureLifecycle: { driver: lifecycleDriver(f), runId: 'session-run', journal: lifecycleJournal() } });
  assert.ok(f.events.indexOf('fixture:setup') < f.events.indexOf('create:owned:TEST'));
  assert.ok(f.events.indexOf('fixture:reset') < f.events.indexOf('create:owned:TEST'));
  assert.ok(f.events.indexOf('create:owned:TEST') < f.events.indexOf('fixture:attest-target'));
  assert.ok(f.events.indexOf('owner:receipt-verified') < f.events.indexOf('fixture:attest-target'));
  f.events.push('fixture:run-start');
  await session.beginFixtureRun();
  const scenarioWithMutation = parseSmokeScenario({ schemaVersion: 1, scenarioId: 'session-fixture',
    target: { pageUrl: 'http://127.0.0.1/outer', scope: { kind: 'PAGE' } },
    steps: [{ stepId: 'owned-fill', kind: 'action', operation: 'fill', selector: '#synthetic', value: 'bounded' }] });
  const result = await runSmokeScenario({ backend: session.backend, scenario: scenarioWithMutation, timeline: new Timeline({ runId: 'owned-page-test' }),
    authorization: session.authorization, assertTargetEnvelope: () => session.assertTargetEnvelope() });
  assert.equal(result.status, 'PASS');
  assert.ok(f.events.includes('fill:css=#synthetic:bounded'), 'a verified runner-owned fixture page reaches the existing action backend');
  assert.equal(f.events.indexOf('fixture:attest-target') < f.events.indexOf('fill:css=#synthetic:bounded'), true);
  await session.finishFixtureRun('PASS');
  assert.ok(f.events.indexOf('fixture:attest-target') < f.events.indexOf('fixture:run-start'));
  const summary = await session.close();
  assert.equal(summary?.overallStatus, 'PASS');
  assert.ok(f.events.indexOf('owned:close') < f.events.indexOf('fixture:teardown'));
  assert.ok(f.events.includes('fixture:verify-cleanup'));
  assert.equal(f.events.includes('existing:close'), false);
});

test('setup/reset verification failure prevents page creation and closes only connected owned sessions', async () => {
  const f = setup();
  const driver = lifecycleDriver(f, { async verifyReset() { f.events.push('fixture:verify-reset'); return false; } });
  await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas,
    fixtureLifecycle: { driver, runId: 'session-failed-run', journal: lifecycleJournal() } }), /TEST_FIXTURE_LIFECYCLE_OPEN_FAILED/);
  assert.equal(f.events.some((item) => item.startsWith('create:owned')), false);
  assert.equal(f.events.includes('owned:close'), false);
  assert.equal(f.events.includes('existing:close'), false);
  assert.ok(f.events.includes('gas:disconnect'));
  assert.ok(f.events.includes('playwright:disconnect'));
  assert.equal(f.events.includes('fixture:teardown'), true, 'a lease with verified ownership is cleaned after reset verification failure');
});

test('fixture lease with wrong target is rejected before page creation and foreign targets are untouched', async () => {
  const f = setup();
  const wrong = { ...scenario().target, pageUrl: 'http://127.0.0.1/other' };
  const driver = lifecycleDriver(f, { async setup() { f.events.push('fixture:setup'); return { schemaVersion: 1, kind: 'CDLD_SYNTHETIC_FIXTURE_LEASE', ownership: 'CDLD_SYNTHETIC',
    fixtureId: 'session-fixture', driverId: 'session-driver', leaseId: 'lease-1', target: wrong, ownedResourceIds: ['foreign-page'] }; } });
  await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas,
    fixtureLifecycle: { driver, runId: 'session-wrong-target', journal: lifecycleJournal() } }), /TEST_FIXTURE_LIFECYCLE_OPEN_FAILED/);
  assert.equal(f.events.some((item) => item.startsWith('create:owned')), false);
  assert.equal(f.events.includes('existing:close'), false);
  assert.equal(f.events.includes('fixture:teardown'), false, 'unverified lease must never be torn down');
});

test('same URL and scope cannot make a foreign or pre-existing runtime page attestable', async () => {
  const f = setup();
  const driver = lifecycleDriver(f, { async attestTargetBinding() { f.events.push('fixture:attest-target'); return null; } });
  let caught: (Error & { fixtureLifecycle?: { targetBindingStatus: string } }) | undefined;
  try {
    await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery,
      gasAdapter: f.gas, fixtureLifecycle: { driver, runId: 'session-foreign-page', journal: lifecycleJournal() } });
  } catch (error) { caught = error as Error & { fixtureLifecycle?: { targetBindingStatus: string } }; }
  assert.equal(caught?.message, 'TEST_FIXTURE_LIFECYCLE_OPEN_FAILED');
  assert.equal(caught?.fixtureLifecycle?.targetBindingStatus, 'FAILED');
  assert.ok(f.events.includes('owned:close'), 'the runner-owned page is closed during failed setup cleanup');
  assert.equal(f.events.includes('existing:close'), false);
  assert.equal(f.events.includes('fixture:run-start'), false);
});

test('missing or rejected owner receipt blocks driver attestation and closes only the runner-owned page', async () => {
  for (const mode of ['missing', 'rejected'] as const) {
    const f = setup();
    if (mode === 'missing') {
      const discovery = f.discovery as unknown as { createRunnerOwnedPage: (...args: unknown[]) => Promise<Record<string, unknown>> };
      const create = discovery.createRunnerOwnedPage.bind(f.discovery);
      discovery.createRunnerOwnedPage = async (...args) => {
        const created = await create(...args);
        delete created.ownerReceipt;
        return created;
      };
    } else {
      (f.discovery as unknown as { consumeRunnerOwnedPageReceipt: (...args: unknown[]) => null }).consumeRunnerOwnedPageReceipt = () => null;
    }
    const driver = lifecycleDriver(f, { async attestTargetBinding() { f.events.push('fixture:attest-target'); return null; } });
    let caught: (Error & { fixtureLifecycle?: { targetBindingStatus: string } }) | undefined;
    try {
      await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(),
        discovery: f.discovery, gasAdapter: f.gas, fixtureLifecycle: { driver, runId: `receipt-${mode}`, journal: lifecycleJournal() } });
    } catch (error) { caught = error as Error & { fixtureLifecycle?: { targetBindingStatus: string } }; }
    assert.equal(caught?.message, 'TEST_FIXTURE_LIFECYCLE_OPEN_FAILED');
    assert.equal(caught?.fixtureLifecycle?.targetBindingStatus, 'FAILED');
    assert.equal(f.events.includes('fixture:attest-target'), false);
    assert.equal(f.events.includes('owned:close'), true);
    assert.equal(f.events.includes('existing:close'), false);
    assert.equal(f.events.includes('fixture:run-start'), false);
  }
});

test('fixture lifecycle rejects GAS_OOPIF but can attest a runner-owned Playwright frame', async () => {
  const f = setup();
  const driver = lifecycleDriver(f);
  await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'GAS_OOPIF', approvalReference: 'approved', scenario: scenario(),
    discovery: f.discovery, gasAdapter: f.gas, fixtureLifecycle: { driver, runId: 'gas-session-run', journal: lifecycleJournal() } }), /FIXTURE_LIFECYCLE_SCOPE_UNSUPPORTED/);
  const frameDriver = lifecycleDriver(f, {}, { backend: 'PLAYWRIGHT', scopeKind: 'FRAME', contextId: 'CONTEXT-0001', pageId: 'PAGE-0001', frameId: 'FRAME-0002', protocolFrameId: 'p2' });
  const frame = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'),
    discovery: f.discovery, gasAdapter: f.gas, fixtureLifecycle: { driver: frameDriver, runId: 'frame-session-run', journal: lifecycleJournal() } });
  assert.equal(frame.selectedTargetId, 'FRAME-0002');
  assert.ok(f.events.indexOf('owner:receipt-verified') < f.events.indexOf('fixture:attest-target'));
  await frame.close();
  assert.ok(f.events.some((item) => item.startsWith('fixture:')));
  assert.ok(f.events.some((item) => item.startsWith('create:owned')));
  assert.equal(f.events.includes('gas:attach'), false);
});

test('target envelope guard accepts the authorized page/frame origins and rejects navigation or detached frames', async () => {
  const pageFixture = setup();
  const pageSession = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: pageFixture.discovery, gasAdapter: pageFixture.gas });
  await pageSession.assertTargetEnvelope();
  (pageFixture.ownedPage as unknown as { url(): string }).url = () => 'http://127.0.0.2/escaped';
  await assert.rejects(pageSession.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await pageSession.close();
  assert.equal(pageFixture.pageHandlers.get('framenavigated')?.size, 0);
  assert.equal(pageFixture.pageHandlers.get('framedetached')?.size, 0);

  const frameFixture = setup();
  const frameSession = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: frameFixture.discovery, gasAdapter: frameFixture.gas });
  await frameSession.assertTargetEnvelope();
  (frameFixture.fakeFrame as unknown as { url(): string }).url = () => 'http://attacker.invalid/escaped';
  await assert.rejects(frameSession.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await frameSession.close();
});

test('failure diagnostics use the session envelope guard and never inspect an already-violated PAGE or FRAME', async () => {
  for (const scopeKind of ['PAGE', 'FRAME'] as const) {
    const f = setup();
    const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(scopeKind), discovery: f.discovery, gasAdapter: f.gas });
    let locatorCalls = 0, runtimeCalls = 0, screenshotCalls = 0;
    const guardedPage = f.ownedPage as unknown as Record<string, any>;
    guardedPage.locator = () => { locatorCalls++; return { first() { return this; }, async evaluate() { return {}; } }; };
    guardedPage.evaluate = async () => { runtimeCalls++; return 'complete'; };
    guardedPage.screenshot = async () => { screenshotCalls++; return Buffer.from('synthetic'); };
    if (scopeKind === 'PAGE') guardedPage.url = () => 'http://127.0.0.2/escaped';
    else guardedPage.frames = () => [f.mainFrame];

    const result = await session.captureFailureDiagnostics('#private', true);
    assert.equal(result.dom.status, 'OMITTED_TARGET_ENVELOPE');
    assert.equal(result.runtime.status, 'OMITTED_TARGET_ENVELOPE');
    assert.equal(result.runtime.envelopeSafe, false);
    assert.equal(result.runtime.targetContentEvaluation, 'NOT_RUN');
    assert.equal(result.screenshot.status, 'OMITTED_TARGET_ENVELOPE');
    assert.deepEqual({ locatorCalls, runtimeCalls, screenshotCalls }, { locatorCalls: 0, runtimeCalls: 0, screenshotCalls: 0 });
    await session.close();
  }
});

test('navigation/detach event latch fails closed before a subsequent action can begin', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: f.discovery, gasAdapter: f.gas });
  (f.fakeFrame as unknown as { url(): string }).url = () => 'http://attacker.invalid/escape';
  for (const handler of f.pageHandlers.get('framenavigated') ?? []) handler(f.fakeFrame);
  (f.fakeFrame as unknown as { url(): string }).url = () => 'http://localhost/child';
  await assert.rejects(session.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await session.close();
  assert.equal(f.pageHandlers.get('framenavigated')?.size, 0);
  assert.equal(f.pageHandlers.get('framedetached')?.size, 0);
});

test('out-of-origin navigation request is latched before the destination commits', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: f.discovery, gasAdapter: f.gas });
  const request = { isNavigationRequest: () => true, frame: () => f.fakeFrame, url: () => 'http://attacker.invalid/escape' };
  for (const handler of f.pageHandlers.get('request') ?? []) handler(request);
  await assert.rejects(session.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await session.close();
  assert.equal(f.pageHandlers.get('request')?.size, 0);
});

test('FRAME scope independently latches an out-of-origin top-level navigation request before commit', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: f.discovery, gasAdapter: f.gas });
  const request = { isNavigationRequest: () => true, frame: () => f.mainFrame, url: () => 'http://attacker.invalid/top-level-escape' };
  for (const handler of f.pageHandlers.get('request') ?? []) handler(request);
  await assert.rejects(session.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await session.close();
  assert.equal(f.pageHandlers.get('request')?.size, 0);
});

test('target envelope guard fails closed for a closed PAGE and a detached selected FRAME', async () => {
  const pageFixture = setup();
  const pageSession = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: pageFixture.discovery, gasAdapter: pageFixture.gas });
  (pageFixture.ownedPage as unknown as { isClosed(): boolean }).isClosed = () => true;
  await assert.rejects(pageSession.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await pageSession.close();

  const frameFixture = setup();
  const frameSession = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: frameFixture.discovery, gasAdapter: frameFixture.gas });
  (frameFixture.ownedPage as unknown as { frames(): Frame[] }).frames = () => [];
  await assert.rejects(frameSession.assertTargetEnvelope(), /TARGET_ENVELOPE_VIOLATION/);
  await frameSession.close();
});

test('PLAYWRIGHT binds FRAME scope to the one exact URL match', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: f.discovery, gasAdapter: f.gas });
  assert.equal(session.selectedScope, f.fakeFrame);
  assert.equal(session.authorization.targetId, 'FRAME-0002');
  assert.equal(session.backend.targetId, 'FRAME-0002');
  assert.ok(f.events.includes('frame:load'));
  await session.close();
});

test('PLAYWRIGHT fails closed when a frame fixture cannot be bound to a protocol FrameId', async () => {
  const f = setup();
  const withoutRemoteFrame = { ...f.discovery } as unknown as PlaywrightBrowserDiscovery;
  testSetups.set(withoutRemoteFrame, f);
  (withoutRemoteFrame as unknown as { selectRunnerOwnedFrame: () => { frame: Frame; frameId: string } }).selectRunnerOwnedFrame = () => ({ frame: f.fakeFrame, frameId: 'PLAYWRIGHT-FRAME-0001' });
  await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario('FRAME'), discovery: withoutRemoteFrame, gasAdapter: f.gas }),
    (error: Error & { cause?: Error }) => error.message === 'TEST_FIXTURE_LIFECYCLE_OPEN_FAILED'
      && error.cause?.message === 'FIXTURE_TARGET_PROTOCOL_IDENTITY_UNAVAILABLE');
  assert.ok(f.events.includes('owned:close'));
  assert.equal(f.events.includes('fixture:run-start'), false);
});

test('missing, malformed and unsupported TEST authorization preconditions fail before page creation', async () => {
  for (const approvalReference of [undefined, '', '   ', 'bad\0reference', 'x'.repeat(513)]) {
    const f = setup();
    await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'PLAYWRIGHT', approvalReference: approvalReference as string, scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas }), /TEST approval reference/);
    assert.equal(f.events.some((item) => item.startsWith('create:owned')), false);
    assert.equal(f.events.some((item) => item === 'owned:close'), false);
    assert.equal(f.events.includes('gas:attach'), false);
  }
  const f = setup();
  await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'INVALID' as 'PLAYWRIGHT', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas }), /supported TEST backend/);
  assert.equal(f.events.some((item) => item.startsWith('create:owned')), false);
});

test('public runner-page creation requires TEST intent before connecting or navigating', async () => {
  const discovery = new PlaywrightBrowserDiscovery('http://127.0.0.1:1');
  const create = discovery.createRunnerOwnedPage.bind(discovery) as (url: string, intent?: unknown) => Promise<unknown>;
  await assert.rejects(create('https://example.invalid/', undefined), /TEST authorization intent/);
  await assert.rejects(create('https://example.invalid/', { mode: 'OBSERVE', fixtureId: 'fixture', approvalReference: 'approval' }), /TEST authorization intent/);
});

test('exact frame identity preserves normalized IDs and assigns stable local OOPIF IDs without inventing protocol IDs', async () => {
  const discovery = Object.create(PlaywrightBrowserDiscovery.prototype) as PlaywrightBrowserDiscovery;
  const pageFrame = { url: () => 'http://127.0.0.1/outer', async waitForLoadState() {} } as unknown as Frame;
  const normalizedFrame = { url: () => 'http://localhost/child', async waitForLoadState() {} } as unknown as Frame;
  const remoteOnlyFrame = { url: () => 'http://localhost/remote-child', async waitForLoadState() {} } as unknown as Frame;
  const page = { frames: () => [pageFrame, normalizedFrame, remoteOnlyFrame] } as unknown as Page;
  const state = discovery as unknown as { runnerOwnedPages: Set<Page>; runnerOwnedPageReceipts: Map<object, unknown>; runnerOwnedFixtureLeases: Set<string>;
    playwrightFrameIds: WeakMap<Frame, string>; nextPlaywrightFrameId: number; sessions: Map<Page, unknown>; executionContextIds: Map<Page, Set<number>>; ids: SessionIds };
  state.runnerOwnedPages = new Set([page]);
  state.runnerOwnedPageReceipts = new Map();
  state.runnerOwnedFixtureLeases = new Set();
  state.playwrightFrameIds = new WeakMap();
  state.nextPlaywrightFrameId = 0;
  state.sessions = new Map();
  state.executionContextIds = new Map();
  state.ids = new SessionIds();
  const discovered = { frames: [
    { frameId: 'FRAME-0001', protocolFrameId: 'native-frame-1', url: 'http://127.0.0.1/outer', children: [] },
    { frameId: 'FRAME-0002', protocolFrameId: 'native-frame-2', url: 'http://localhost/child', children: [] }
  ] } as never;
  const native = await discovery.selectRunnerOwnedFrame(page, 'http://localhost/child', discovered);
  assert.equal(native.frame, normalizedFrame);
  assert.equal(native.frameId, 'FRAME-0002');
  const local = await discovery.selectRunnerOwnedFrame(page, 'http://localhost/remote-child', discovered);
  assert.equal(local.frame, remoteOnlyFrame);
  assert.equal(local.frameId, 'PLAYWRIGHT-FRAME-0001');
  assert.equal((await discovery.selectRunnerOwnedFrame(page, 'http://localhost/remote-child', discovered)).frameId, local.frameId);
  assert.notEqual(local.frameId, 'PAGE-0001');
  assert.notEqual(local.frameId, 'FRAME-0001');
  const secondFrame = { url: () => 'http://localhost/another-remote-child', async waitForLoadState() {} } as unknown as Frame;
  const pageWithSecondFrame = { frames: () => [pageFrame, remoteOnlyFrame, secondFrame] } as unknown as Page;
  state.runnerOwnedPages.add(pageWithSecondFrame);
  assert.equal((await discovery.selectRunnerOwnedFrame(pageWithSecondFrame, 'http://localhost/another-remote-child', discovered)).frameId, 'PLAYWRIGHT-FRAME-0002');
  await discovery.disconnect();
  assert.equal(state.nextPlaywrightFrameId, 0);
  assert.equal(state.runnerOwnedPages.size, 0);
  state.runnerOwnedPages.add(page);
  assert.equal((await discovery.selectRunnerOwnedFrame(page, 'http://localhost/remote-child', discovered)).frameId, 'PLAYWRIGHT-FRAME-0001');
});

test('GAS_OOPIF TEST without a trusted fixture driver is rejected before target discovery or page creation', async () => {
  const f = setup();
  let fetchCount = 0;
  await assert.rejects(TestPageSession.open({ endpoint: 'http://127.0.0.1:9444', backend: 'GAS_OOPIF', approvalReference: 'approved', scenario: scenario(), discovery: f.discovery, gasAdapter: f.gas,
    async fetchTargets() { fetchCount += 1; return [{ id: 'native-target', type: 'page', url: 'http://127.0.0.1/outer' }]; }
  }), /TEST_FIXTURE_OWNERSHIP_REQUIRED/);
  assert.equal(fetchCount, 0);
  assert.deepEqual(f.events, []);
});

test('GAS PAGE target cannot opt into dynamic FRAME resolution without an explicitly Human-managed trusted driver capability', async () => {
  const f = setup(scenario('PAGE', 'https://script.google.com/macros/s/authorized/exec'));
  const driver = lifecycleDriver(f);
  await assert.rejects(TestPageSession.open({ endpoint: 'http://127.0.0.1:9444', backend: 'GAS_OOPIF',
    approvalReference: 'audit-label', scenario: scenario('PAGE', 'https://script.google.com/macros/s/authorized/exec'),
    discovery: f.discovery, gasAdapter: f.gas, fixtureLifecycle: { driver, runId: 'gas-parent-opt-in-denied', journal: lifecycleJournal() } }),
    /FIXTURE_LIFECYCLE_SCOPE_UNSUPPORTED/);
  assert.equal(f.events.some((event) => event.startsWith('create:owned')), false);
  assert.equal(f.events.includes('fixture:verify-ownership'), false);
});

test('GAS_OOPIF FRAME binds exact dependency identity through trusted fixture attestation before run actions', async () => {
  const f = setup();
  const session = await openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'GAS_OOPIF', approvalReference: 'audit-label',
    scenario: scenario('FRAME'), discovery: f.discovery, gasAdapter: f.gas,
    async fetchTargets() { return [{ id: 'F-1', type: 'iframe', url: 'http://localhost/child' }]; } });
  assert.equal(session.backend.backend, 'GAS_OOPIF');
  assert.equal(session.backend.targetId, 'F-1');
  assert.ok(f.events.indexOf('fixture:verify-reset') < f.events.indexOf('create:owned:TEST'));
  assert.ok(f.events.indexOf('native-frame:observed') < f.events.indexOf('gas:attach'));
  assert.ok(f.events.indexOf('gas:attach') < f.events.indexOf('fixture:attest-target'));
  assert.ok(f.events.indexOf('fixture:attest-target') < f.events.indexOf('gas:binding-verified'));
  await session.beginFixtureRun();
  await session.finishFixtureRun('PASS');
  const summary = await session.close();
  assert.equal(summary?.overallStatus, 'PASS');
  assert.ok(f.events.includes('gas:disconnect'));
  assert.ok(f.events.includes('owned:close'));
});

test('trusted 1N owner handle and one-use native identity evidence bind through the 1R driver without sockets', async (t) => {
  let serverIndex = 0;
  (t as unknown as { mock: { method(object: object, method: string, implementation: () => object): unknown } })
    .mock.method(http, 'createServer', () => inertHttpServer(serverIndex++));
  const fixtureModule = await import(pathToFileURL(resolve('.agent-work/validation/CDLD.CORE04.OUTCOME_B.CONSUMER.FIXTURE.1N/consumer-fixture.mjs')).href);
  const adapterModule = await import(pathToFileURL(resolve('.agent-work/validation/CDLD.CORE04.GASFRAME.TRUSTED.FIXTURE.1R/consumer-fixture-driver.mjs')).href);
  const fixture = await fixtureModule.createConsumerOwnedFixture();
  const baseDriver = adapterModule.createTrustedFixtureDriver(fixture);
  const observed: FixtureRuntimeTargetIdentity[] = [];
  let leaseId = '';
  const driver: SyntheticFixtureDriver = {
    driverId: baseDriver.driverId,
    async setup(request) {
      const lease = await baseDriver.setup(request);
      leaseId = lease.leaseId;
      const receiptMap = (f.discovery as unknown as { runnerOwnedPageReceipts: Map<object, { leaseId: string }> }).runnerOwnedPageReceipts;
      for (const record of receiptMap.values()) record.leaseId = leaseId;
      return lease;
    },
    verifyOwnership: (lease) => baseDriver.verifyOwnership(lease),
    reset: (lease) => baseDriver.reset(lease),
    verifyReset: (lease) => baseDriver.verifyReset(lease),
    async attestTargetBinding(lease, identity, challenge) {
      f.events.push('fixture:attest-target');
      observed.push(identity);
      return baseDriver.attestTargetBinding(lease, identity, challenge);
    },
    teardown: (lease) => baseDriver.teardown(lease),
    verifyCleanup: (lease) => baseDriver.verifyCleanup(lease),
  };
  const f = setup(fixture.scenario as ReturnType<typeof scenario>);
  const session = await TestPageSession.open({ endpoint: 'http://127.0.0.1:9444', backend: 'GAS_OOPIF',
    approvalReference: 'offline-test-only', scenario: fixture.scenario as ReturnType<typeof scenario>, fixtureId: fixture.fixtureId,
    discovery: f.discovery, gasAdapter: f.gas,
    async fetchTargets() { return [{ id: 'F-1', type: 'iframe', url: fixture.childUrl }]; },
    fixtureLifecycle: { driver, runId: 'fixture-proof-test', journal: lifecycleJournal() },
  });
  assert.equal(f.events.includes('fixture:attest-target'), true);
  assert.equal(observed.length, 1);
  assert.equal(consumeTrustedRuntimeTargetBindingEvidence(observed[0], fixture.fixtureId, leaseId), false,
    'the driver consumes runtime binding evidence once; subsequent use is replay');
  await session.beginFixtureRun();
  await session.finishFixtureRun('PASS');
  const summary = await session.close();
  assert.equal(summary?.overallStatus, 'PASS');
  assert.equal(serverIndex, 2, 'factory used two in-memory server doubles only');
  assert.ok(f.events.includes('owned:close'));
});

test('GAS_OOPIF rejects a native OOPIF parent mismatch before fixture attestation or actions', async () => {
  const f = setup();
  const gas = f.gas as unknown as { connectTestTarget: (...args: unknown[]) => Promise<unknown[]> };
  gas.connectTestTarget = async () => [{ targetId: 'F-1', sessionId: 'SESSION-1', executionContextId: 31,
    frameId: 'F-1', defaultWorld: true, parentFrameId: 'FOREIGN-PARENT-FRAME' }];
  await assert.rejects(openTestSession({ endpoint: 'http://127.0.0.1:9444', backend: 'GAS_OOPIF', approvalReference: 'audit-label',
    scenario: scenario('FRAME'), discovery: f.discovery, gasAdapter: f.gas,
    async fetchTargets() { return [{ id: 'F-1', type: 'iframe', url: 'http://localhost/child' }]; } }),
    (error: unknown) => error instanceof Error && (error.cause as Error | undefined)?.message === 'GAS_NATIVE_FRAME_BINDING_MISMATCH');
  assert.equal(f.events.includes('fixture:attest-target'), false);
  assert.equal(f.events.includes('gas:binding-verified'), false);
  assert.equal(f.events.some((event) => event.startsWith('action:')), false);
  assert.ok(f.events.includes('owned:close'));
});
