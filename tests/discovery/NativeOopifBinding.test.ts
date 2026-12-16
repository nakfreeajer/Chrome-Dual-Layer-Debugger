import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright';
import { PlaywrightBrowserDiscovery } from '../../src/browser/PlaywrightBrowserDiscovery.js';

function makeDiscovery(childFrameId = 'child-target') {
  const calls: string[] = [];
  const mainFrame = {} as Frame;
  let page!: Page;
  const frame = { page: () => page, parentFrame: () => mainFrame } as unknown as Frame;
  const frameSession = {
    async send(method: string) {
      calls.push(`frame:${method}`);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: childFrameId } } };
      throw new Error(`unexpected frame command ${method}`);
    },
    async detach() { calls.push('frame:detach'); }
  } as unknown as CDPSession;
  const pageSession = {
    async send(method: string) {
      calls.push(`page:${method}`);
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'host-target', type: 'page' } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'host-frame' } } };
      throw new Error(`unexpected page command ${method}`);
    }
  } as unknown as CDPSession;
  const context = { async newCDPSession(target: Frame) { assert.equal(target, frame); return frameSession; } } as unknown as BrowserContext;
  page = { context: () => context, mainFrame: () => mainFrame, frames: () => [mainFrame, frame] } as unknown as Page;
  const discovery = Object.create(PlaywrightBrowserDiscovery.prototype) as PlaywrightBrowserDiscovery;
  Object.assign(discovery, { runnerOwnedPages: new Set([page]), sessions: new Map([[page, pageSession]]) });
  return { discovery, page, frame, calls };
}

test('native OOPIF identity is bound to an exact runner-owned main-frame parent', async () => {
  const fixture = makeDiscovery();
  assert.deepEqual(await fixture.discovery.observeRunnerOwnedOopifFrame(fixture.page, fixture.frame), {
    pageFrameId: 'host-frame', frameId: 'child-target'
  });
  assert.ok(fixture.calls.includes('frame:detach'));
});

test('native OOPIF binding rejects a missing native frame ID and detaches the temporary session', async () => {
  for (const fixture of [makeDiscovery('')]) {
    await assert.rejects(fixture.discovery.observeRunnerOwnedOopifFrame(fixture.page, fixture.frame), /GAS_NATIVE_FRAME_ID_UNAVAILABLE/);
    assert.ok(fixture.calls.includes('frame:detach'));
  }
});

test('native OOPIF binding rejects frames outside the exact runner-owned page before CDP calls', async () => {
  const fixture = makeDiscovery();
  const foreignPage = { context: () => ({ async newCDPSession() { throw new Error('must not attach'); } }),
    mainFrame: () => ({}), frames: () => [fixture.frame] } as unknown as Page;
  await assert.rejects(fixture.discovery.observeRunnerOwnedOopifFrame(foreignPage, fixture.frame), /GAS_NATIVE_FRAME_OWNERSHIP_UNVERIFIED/);
  assert.deepEqual(fixture.calls, []);
});

test('dynamic GAS FRAME selection uses exactly one eligible direct child from the runner-owned Playwright graph', async () => {
  const main = { url: () => 'https://script.google.com/macros/s/DEPLOYMENT/exec' } as unknown as Frame;
  const child = { url: () => 'https://fixture-script.googleusercontent.com/macros/echo?key=synthetic',
    page: () => page, parentFrame: () => main, async waitForLoadState(state: string) { assert.equal(state, 'load'); } } as unknown as Frame;
  const nested = { url: () => 'https://nested.googleusercontent.com/macros/echo', page: () => page,
    parentFrame: () => child } as unknown as Frame;
  let page!: Page;
  page = { mainFrame: () => main, frames: () => [main, child], isClosed: () => false } as unknown as Page;
  const discovery = Object.create(PlaywrightBrowserDiscovery.prototype) as PlaywrightBrowserDiscovery;
  Object.assign(discovery, { runnerOwnedPages: new Set([page]) });
  assert.deepEqual(await discovery.selectUniqueRunnerOwnedGasHtmlServiceFrame(page), { frame: child, url: child.url() });
  page = { mainFrame: () => main, frames: () => [main, child, nested], isClosed: () => false } as unknown as Page;
  Object.assign(discovery, { runnerOwnedPages: new Set([page]) });
  await assert.rejects(discovery.selectUniqueRunnerOwnedGasHtmlServiceFrame(page), /PARENT_MISMATCH/);
});

test('dynamic GAS FRAME selection rejects ambiguous children and never accepts unrelated origins', async () => {
  const main = {} as Frame;
  let page!: Page;
  const makeChild = (url: string) => ({ url: () => url, page: () => page, parentFrame: () => main,
    async waitForLoadState() {} }) as unknown as Frame;
  const validA = makeChild('https://a.googleusercontent.com/macros/echo');
  const validB = makeChild('https://b.googleusercontent.com/macros/echo');
  page = { mainFrame: () => main, frames: () => [main, validA, validB], isClosed: () => false } as unknown as Page;
  const discovery = Object.create(PlaywrightBrowserDiscovery.prototype) as PlaywrightBrowserDiscovery;
  Object.assign(discovery, { runnerOwnedPages: new Set([page]) });
  await assert.rejects(discovery.selectUniqueRunnerOwnedGasHtmlServiceFrame(page), /AMBIGUOUS/);

  const unrelated = makeChild('https://example.test/macros/echo');
  page = { mainFrame: () => main, frames: () => [main, unrelated], isClosed: () => false,
    async waitForTimeout() {} } as unknown as Page;
  Object.assign(discovery, { runnerOwnedPages: new Set([page]) });
  await assert.rejects(discovery.selectUniqueRunnerOwnedGasHtmlServiceFrame(page, 5), /NOT_FOUND/);
});
