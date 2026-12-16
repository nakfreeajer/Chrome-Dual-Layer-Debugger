import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeRunnerOwnedPageVerification, PlaywrightBrowserDiscovery, type RunnerOwnedPageIdentity, type RunnerOwnedPageReceipt } from '../../src/browser/PlaywrightBrowserDiscovery.js';
import type { Browser, BrowserContext, Page } from 'playwright';

const intent = { mode: 'TEST' as const, fixtureId: 'receipt-fixture', approvalReference: 'approved synthetic fixture' };

function createDiscovery() {
  const discovery = new PlaywrightBrowserDiscovery('http://127.0.0.1:9444');
  const pages: Page[] = [];
  const pageRecords = new WeakMap<Page, { url: string; closed: boolean; bringToFrontCalls: number; activationError?: Error }>();
  const context = {
    pages: () => pages,
    async newPage() {
      const record: { url: string; closed: boolean; bringToFrontCalls: number; activationError?: Error } = {
        url: 'about:blank', closed: false, bringToFrontCalls: 0
      };
      const page = {
        context: () => context,
        isClosed: () => record.closed,
        url: () => record.url,
        async goto(url: string) { record.url = url; },
        async bringToFront() {
          record.bringToFrontCalls += 1;
          if (record.activationError) throw record.activationError;
        },
        async close() { record.closed = true; }
      } as unknown as Page;
      pageRecords.set(page, record);
      pages.push(page);
      return page;
    }
  } as unknown as BrowserContext;
  const browser = { isConnected: () => true, contexts: () => [context] } as unknown as Browser;
  const internal = discovery as unknown as {
    browser: Browser;
    browserConnectionMode: 'OBSERVE' | 'TEST';
    ids: { forContext(context: object): string; forPage(page: object): string };
    sessions: Map<Page, import('playwright').CDPSession>;
    discoverPage(page: Page, context: BrowserContext): Promise<unknown>;
  };
  internal.browser = browser;
  internal.browserConnectionMode = 'TEST';
  internal.discoverPage = async (page, ownerContext) => ({
    pageId: internal.ids.forPage(page), contextId: internal.ids.forContext(ownerContext), url: page.url(), mode: 'BROWSER_ONLY', frames: [], executionContextIds: []
  });
  const connection = browser as unknown as { setConnected(value: boolean): void };
  let connected = true;
  connection.setConnected = (value: boolean) => { connected = value; };
  (browser as unknown as { isConnected(): boolean }).isConnected = () => connected;
  const originalDiscoverPage = internal.discoverPage;
  internal.discoverPage = async (page, ownerContext) => {
    internal.sessions.set(page, {} as import('playwright').CDPSession);
    return originalDiscoverPage(page, ownerContext);
  };

  async function create(leaseId: string) {
    const result = await discovery.createRunnerOwnedPage('http://127.0.0.1:4567/fixture', intent, leaseId);
    return { ...result, identity: { backend: 'PLAYWRIGHT', scopeKind: 'PAGE', contextId: result.discovered.contextId, pageId: result.pageId } as RunnerOwnedPageIdentity,
      isClosed: () => pageRecords.get(result.page)?.closed === true,
      bringToFrontCalls: () => pageRecords.get(result.page)?.bringToFrontCalls ?? 0,
      setActivationError: (error: Error) => { const record = pageRecords.get(result.page); if (record) record.activationError = error; } };
  }
  return { discovery, pages, create, setConnected: (value: boolean) => connection.setConnected(value), sessions: internal.sessions };
}

test('activation brings only an exact live runner-owned page forward and returns bounded identity', async () => {
  const f = createDiscovery();
  const created = await f.create('lease-activate');
  const activated = await f.discovery.activateRunnerOwnedPage(created.page);
  assert.deepEqual(activated, { pageId: created.pageId, url: 'http://127.0.0.1:4567/fixture' });
  assert.equal(created.bringToFrontCalls(), 1);
});

test('activation rejects a foreign page before any activation side effect', async () => {
  const f = createDiscovery();
  let called = 0;
  const foreign = { bringToFront: async () => { called += 1; } } as unknown as Page;
  await assert.rejects(f.discovery.activateRunnerOwnedPage(foreign), /Page is not owned by this TEST runner/);
  assert.equal(called, 0);
});

test('activation rejects closed pages and disconnected browser connections', async () => {
  const f = createDiscovery();
  const closed = await f.create('lease-activation-closed');
  await closed.page.close();
  await assert.rejects(f.discovery.activateRunnerOwnedPage(closed.page), /Runner-owned page is closed/);
  assert.equal(closed.bringToFrontCalls(), 0);

  const disconnected = await f.create('lease-activation-disconnected');
  f.setConnected(false);
  await assert.rejects(f.discovery.activateRunnerOwnedPage(disconnected.page), /browser connection is unavailable/);
  assert.equal(disconnected.bringToFrontCalls(), 0);
});

test('activation rejects stale target and missing page-session associations', async () => {
  const f = createDiscovery();
  const stale = await f.create('lease-activation-stale');
  f.pages.splice(f.pages.indexOf(stale.page), 1);
  await assert.rejects(f.discovery.activateRunnerOwnedPage(stale.page), /target or session is stale/);
  assert.equal(stale.bringToFrontCalls(), 0);

  const missingSession = await f.create('lease-activation-session');
  f.sessions.delete(missingSession.page);
  await assert.rejects(f.discovery.activateRunnerOwnedPage(missingSession.page), /target or session is stale/);
  assert.equal(missingSession.bringToFrontCalls(), 0);
});

test('activation failures are propagated without reporting activation success', async () => {
  const f = createDiscovery();
  const created = await f.create('lease-activation-error');
  const activationError = new Error('activation rejected by browser');
  created.setActivationError(activationError);
  await assert.rejects(f.discovery.activateRunnerOwnedPage(created.page), (error: unknown) => error === activationError);
  assert.equal(created.bringToFrontCalls(), 1);
});

test('owner receipt is private, lease-bound, tied to exact Page and IDs, and consumed once', async () => {
  const f = createDiscovery();
  const created = await f.create('lease-A');
  assert.equal(Object.keys(created.ownerReceipt as object).length, 0, 'receipt carries no enumerable ID or metadata');
  const verification = f.discovery.consumeRunnerOwnedPageReceipt(created.ownerReceipt, 'lease-A', created.page, created.identity);
  assert.ok(verification, 'valid owner receipt mints an opaque verification capability');
  assert.equal(consumeRunnerOwnedPageVerification(verification, 'lease-A', created.page, created.identity), true);
  assert.equal(consumeRunnerOwnedPageVerification(verification, 'lease-A', created.page, created.identity), false, 'verification capability is one-use');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(created.ownerReceipt, 'lease-A', created.page, created.identity), null, 'replay is rejected');
  assert.equal(created.isClosed(), false);
  const pageCount = f.pages.length;
  await assert.rejects(f.discovery.createRunnerOwnedPage('http://127.0.0.1:4567/fixture', intent, 'lease-A'), /receipt lease is invalid or already registered/);
  assert.equal(f.pages.length, pageCount, 'consumed lease cannot register an ambiguous second page');
});

test('verification capability cannot be caller-forged and wrong lease, page, or identity consumes it', async () => {
  const f = createDiscovery();
  const created = await f.create('lease-bound');
  const proof = f.discovery.consumeRunnerOwnedPageReceipt(created.ownerReceipt, 'lease-bound', created.page, created.identity);
  assert.ok(proof);
  assert.equal(consumeRunnerOwnedPageVerification({}, 'lease-bound', created.page, created.identity), false,
    'arbitrary object is not a capability');
  assert.equal(consumeRunnerOwnedPageVerification(proof, 'wrong-lease', created.page, created.identity), false);
  assert.equal(consumeRunnerOwnedPageVerification(proof, 'lease-bound', created.page, created.identity), false,
    'failed use burns the one-use capability');

  const other = await f.create('lease-page-bound');
  const pageBoundProof = f.discovery.consumeRunnerOwnedPageReceipt(other.ownerReceipt, 'lease-page-bound', other.page, other.identity);
  assert.ok(pageBoundProof);
  assert.equal(consumeRunnerOwnedPageVerification(pageBoundProof, 'lease-page-bound', created.page, other.identity), false);
  assert.equal(consumeRunnerOwnedPageVerification(pageBoundProof, 'lease-page-bound', other.page,
    { ...other.identity, pageId: 'PAGE-FORGED' }), false);
});

test('wrong lease and wrong identity attempts burn the receipt and cannot attest a matching-URL foreign page', async () => {
  const f = createDiscovery();
  const owned = await f.create('lease-A');
  const foreign = await f.create('lease-B');
  assert.equal(owned.page.url(), foreign.page.url(), 'the synthetic pages deliberately have identical URLs');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(owned.ownerReceipt, 'lease-A', foreign.page, owned.identity), null,
    'matching URL cannot substitute for exact runner-owned Page object');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(owned.ownerReceipt, 'lease-A', owned.page, owned.identity), null, 'wrong-page attempt consumed the one-use receipt');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(owned.ownerReceipt, 'lease-B', owned.page, owned.identity), null);
  const wrongLease = await f.create('lease-C');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(wrongLease.ownerReceipt, 'lease-D', wrongLease.page, wrongLease.identity), null);
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(wrongLease.ownerReceipt, 'lease-C', wrongLease.page, wrongLease.identity), null, 'wrong-lease attempt consumed the one-use receipt');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(foreign.ownerReceipt, 'lease-B', foreign.page,
    { ...foreign.identity, pageId: owned.identity.pageId }), null, 'identity mismatch is rejected even with an owner receipt');
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(foreign.ownerReceipt, 'lease-B', foreign.page, foreign.identity), null, 'wrong-identity attempt consumed the one-use receipt');
});

test('closed or explicitly closed runner page invalidates any outstanding receipt', async () => {
  const f = createDiscovery();
  const closed = await f.create('lease-closed');
  await closed.page.close();
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt(closed.ownerReceipt, 'lease-closed', closed.page, closed.identity), null);

  const explicitlyClosed = await f.create('lease-explicit-close');
  const staleVerification = f.discovery.consumeRunnerOwnedPageReceipt(explicitlyClosed.ownerReceipt, 'lease-explicit-close',
    explicitlyClosed.page, explicitlyClosed.identity);
  assert.ok(staleVerification);
  await f.discovery.closeRunnerOwnedPage(explicitlyClosed.page);
  assert.equal(consumeRunnerOwnedPageVerification(staleVerification, 'lease-explicit-close', explicitlyClosed.page, explicitlyClosed.identity), false,
    'page closure invalidates a verification already minted from its receipt');
  assert.equal(explicitlyClosed.isClosed(), true);
});

test('a lease cannot receive an ambiguous second page receipt', async () => {
  const f = createDiscovery();
  await f.create('lease-unique');
  const countBefore = f.pages.length;
  await assert.rejects(f.discovery.createRunnerOwnedPage('http://127.0.0.1:4567/fixture', intent, 'lease-unique'), /receipt lease is invalid or already registered/);
  assert.equal(f.pages.length, countBefore, 'duplicate lease is rejected before creating a browser page');
});

test('receipt created without fixture lease cannot be used as an ownership proof', async () => {
  const f = createDiscovery();
  const ordinary = await f.discovery.createRunnerOwnedPage('http://127.0.0.1:4567/fixture', intent);
  assert.equal(ordinary.ownerReceipt, undefined);
  assert.equal(f.discovery.consumeRunnerOwnedPageReceipt({} as RunnerOwnedPageReceipt, 'lease-A', ordinary.page,
    { backend: 'PLAYWRIGHT', scopeKind: 'PAGE', contextId: ordinary.discovered.contextId, pageId: ordinary.pageId }), null);
});
