import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Timeline } from '../../src/trace/Timeline.js';
import type { ActionBackend, ActionOutcome, ActionStep, TestTargetAuthorization } from '../../src/testing/ActionContract.js';
import { runSmokeCli, runTrustedConsumerSmoke, runCdldConsumerSmoke, prepareCdldConsumerSmokeRequest, TRUSTED_CONSUMER_CONTRACT, parseSmokeCliOptions, parseCliOptions, SMOKE_CLI_CONTRACT, type CdldConsumerSmokeRequest, type SmokeCliDependencies } from '../../src/cli/main.js';
import { TestPageSession } from '../../src/testing/TestPageSession.js';
import type { SmokeScenario } from '../../src/testing/SmokeScenario.js';
import type { FixtureLifecycleSummary, SyntheticFixtureDriver } from '../../src/testing/FixtureLifecycle.js';

const scenarioInput: SmokeScenario = {
  schemaVersion: 1, scenarioId: 'cli-synthetic', target: { pageUrl: 'http://127.0.0.1/app', scope: { kind: 'PAGE' } },
  steps: [{ stepId: 'check-label', kind: 'assert', operation: 'readText', selector: '#label', predicate: 'equals', expected: 'synthetic' }]
};

function makeBackend(ok: boolean, actions?: { count: number }, backendId: 'PLAYWRIGHT' | 'GAS_OOPIF' = 'PLAYWRIGHT'): ActionBackend {
  return {
    backend: backendId, targetId: 'cli-page',
    async execute(step: ActionStep): Promise<ActionOutcome> { if (actions) actions.count += 1; return { stepId: step.stepId, operation: step.operation, backend: backendId, ok, value: 'synthetic' }; },
    async assert(step: ActionStep): Promise<ActionOutcome> { if (actions) actions.count += 1; return { stepId: step.stepId, operation: step.operation, backend: backendId, ok, value: 'secret-value' }; }
  };
}

function deps(ok: boolean, record: { opened: number; closed: number; output: string[]; timeline?: Timeline }): SmokeCliDependencies {
  return {
    async readScenarioFile(path) { assert.equal(path, 'scenario.json'); return scenarioInput; },
    async openSession(options) {
      record.opened += 1;
      const scenario = options.scenario as SmokeScenario;
      assert.equal(scenario.scenarioId, 'cli-synthetic');
      return { backend: makeBackend(ok), authorization: { mode: 'TEST', backend: 'PLAYWRIGHT', targetId: 'cli-page', fixtureId: scenario.scenarioId, approvalReference: options.approvalReference } as TestTargetAuthorization, async close() { record.closed += 1; } };
    },
    async writeTimeline(_path, timeline) { record.timeline = timeline; },
    writeOutput(line) { record.output.push(line); },
    createTimeline() { return new Timeline({ runId: 'cli-run-test' }); }
  };
}

const cliArgs = ['--scenario', 'scenario.json', '--backend', 'PLAYWRIGHT', '--endpoint', 'http://127.0.0.1:9444', '--approval-reference', 'approval-private', '--timeline', 'timeline.jsonl'];

test('versioned contract is discoverable from an independent Node process outside the repository', async () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const cliPath = resolve(repositoryRoot, 'dist/src/cli/main.js');
  const childCwd = await mkdtemp(join(tmpdir(), 'cdld-consumer-contract-'));
  try {
    const relativeChildPath = relative(repositoryRoot, childCwd);
    assert.ok(isAbsolute(cliPath));
    assert.ok(relativeChildPath === '..' || relativeChildPath.startsWith(`..${sep}`) || isAbsolute(relativeChildPath), 'child working directory must be outside the checkout');
    const child = spawnSync(process.execPath, [cliPath, 'contract'], {
      cwd: childCwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 5_000
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 0);
    assert.equal(child.stdout, '{"contractId":"cdld.smoke-cli","contractVersion":1}\n');
    assert.equal(child.stderr, '');
  } finally {
    await rm(childCwd, { recursive: true, force: false });
  }
});

test('contract discovery rejects unexpected arguments without browser activity', async () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const cliPath = resolve(repositoryRoot, 'dist/src/cli/main.js');
  const childCwd = await mkdtemp(join(tmpdir(), 'cdld-consumer-contract-error-'));
  try {
    const child = spawnSync(process.execPath, [cliPath, 'contract', 'unexpected'], {
      cwd: childCwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 5_000
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /Usage:.*contract/);
  } finally {
    await rm(childCwd, { recursive: true, force: false });
  }
});

test('smoke CLI requires arguments and rejects unknown, duplicate, malformed and positional flags', () => {
  assert.deepEqual(parseSmokeCliOptions(cliArgs), { scenarioPath: 'scenario.json', backend: 'PLAYWRIGHT', endpoint: 'http://127.0.0.1:9444', approvalReference: 'approval-private', timelinePath: 'timeline.jsonl' });
  for (const args of [[], ['--scenario', 'x'], [...cliArgs, '--unknown', 'x'], [...cliArgs, '--backend', 'PLAYWRIGHT'], [...cliArgs, 'extra'], [...cliArgs, '--backend', 'AUTO']]) assert.throws(() => parseSmokeCliOptions(args));
  assert.throws(() => parseSmokeCliOptions([...cliArgs, '--synthetic-failure-details']), /requires --failure-artifact/);
  assert.throws(() => parseSmokeCliOptions([...cliArgs, '--failure-artifact', 'x', '--synthetic-failure-details', '--synthetic-failure-details']), /Duplicate/);
  assert.equal(parseSmokeCliOptions([...cliArgs, '--fixture-lifecycle']).fixtureLifecycle, true);
  assert.throws(() => parseSmokeCliOptions([...cliArgs, '--fixture-lifecycle', '--fixture-lifecycle']), /Duplicate/);
});

test('trusted consumer contract is versioned and rejects unsupported remote TEST before effects', async () => {
  assert.deepEqual(TRUSTED_CONSUMER_CONTRACT, { contractId: 'cdld.trusted-consumer', contractVersion: 1 });
  let setupCalls = 0;
  const driver = { ...noOpFixtureDriver, async setup() { setupCalls += 1; return {}; } };
  await assert.rejects(runTrustedConsumerSmoke({ backend: 'PLAYWRIGHT', endpoint: 'https://remote.example:9444',
    approvalReference: 'audit-label-only', fixtureId: 'trusted-fixture', scenario: scenarioInput,
    timelinePath: 'timeline.jsonl', fixtureDriver: driver }), /loopback/);
  assert.equal(setupCalls, 0);
  await assert.rejects(runTrustedConsumerSmoke({ backend: 'GAS_OOPIF', endpoint: 'http://127.0.0.1:9444',
    approvalReference: 'audit-label-only', fixtureId: 'trusted-fixture', scenario: scenarioInput,
    timelinePath: 'timeline.jsonl', fixtureDriver: driver }), /FIXTURE_LIFECYCLE_SCOPE_UNSUPPORTED/);
  assert.equal(setupCalls, 0);
});

test('unified CDLD consumer routes ordinary and Apps Script targets internally with one readText contract', () => {
  assert.deepEqual(TRUSTED_CONSUMER_CONTRACT, { contractId: 'cdld.trusted-consumer', contractVersion: 1 });
  const common = {
    endpoint: 'http://127.0.0.1:9444', approvalReference: 'audit-label', fixtureId: 'trusted-fixture',
    timelinePath: 'timeline.jsonl', fixtureDriver: noOpFixtureDriver
  };
  const ordinary: CdldConsumerSmokeRequest = { ...common, scenario: scenarioInput };
  assert.equal('backend' in ordinary, false);
  const ordinaryPrepared = prepareCdldConsumerSmokeRequest(ordinary);
  assert.equal(ordinaryPrepared.backend, 'PLAYWRIGHT');
  assert.equal(ordinaryPrepared.scenario.target.pageUrl, scenarioInput.target.pageUrl);
  assert.deepEqual(ordinaryPrepared.scenario.steps, scenarioInput.steps);

  const gasScenario: SmokeScenario = { ...scenarioInput,
    target: { pageUrl: 'https://script.google.com/macros/s/synthetic-id/exec',
      scope: { kind: 'FRAME', url: 'https://synthetic-id.script.googleusercontent.com/fixture-frame' } }
  };
  const gasPrepared = prepareCdldConsumerSmokeRequest({ ...common, scenario: gasScenario });
  assert.equal(gasPrepared.backend, 'GAS_OOPIF');
  assert.equal(gasPrepared.scenario.target.scope.kind, 'FRAME');

  assert.throws(() => prepareCdldConsumerSmokeRequest({ ...ordinary, backend: 'GAS_OOPIF' } as CdldConsumerSmokeRequest), /REQUEST_UNSUPPORTED/);
  assert.throws(() => prepareCdldConsumerSmokeRequest({ ...ordinary, scenario: { ...scenarioInput,
    steps: [{ stepId: 'mutate', kind: 'action', operation: 'fill', selector: '#input', value: 'x' }] } }), /READ_TEXT_EQUALITY_ONLY/);
  assert.throws(() => prepareCdldConsumerSmokeRequest({ ...ordinary, scenario: { ...scenarioInput,
    steps: [...scenarioInput.steps, { ...scenarioInput.steps[0], stepId: 'second' }] } }), /READ_TEXT_EQUALITY_ONLY/);
});

test('unified consumer executes ordinary and GAS routed requests through the existing smoke runner', async () => {
  const originalOpen = TestPageSession.open;
  const driver = noOpFixtureDriver;
  let captured: Parameters<typeof TestPageSession.open>[0] | undefined;
  TestPageSession.open = async (options) => {
    captured = options;
    return { backend: makeBackend(true, undefined, options.backend), authorization: { mode: 'TEST', backend: options.backend,
      targetId: 'cli-page', fixtureId: options.trustedFixtureId!, approvalReference: options.approvalReference },
      assertTargetEnvelope() {}, async beginFixtureRun() {}, async finishFixtureRun() {}, async close() {
        return { schemaVersion: 1, runId: 'unified-run', fixtureId: options.trustedFixtureId!, driverId: driver.driverId,
          setupStatus: 'VERIFIED', ownershipStatus: 'VERIFIED', resetStatus: 'VERIFIED', resetVerificationStatus: 'VERIFIED',
          targetBindingStatus: 'VERIFIED', runStatus: 'VERIFIED', browserResourceClosureStatus: 'VERIFIED', teardownStatus: 'VERIFIED',
          cleanupVerificationStatus: 'VERIFIED', overallStatus: 'PASS' };
      } } as unknown as TestPageSession;
  };
  try {
    const common = { endpoint: 'http://127.0.0.1:9444', approvalReference: 'audit-label', fixtureId: 'trusted-fixture',
      timelinePath: '.agent-work/artifacts/unified-consumer-routing-test.jsonl', fixtureDriver: driver };
    const ordinary = await runCdldConsumerSmoke({ ...common, scenario: scenarioInput });
    assert.equal(ordinary.contractId, 'cdld.trusted-consumer');
    assert.equal(ordinary.contractVersion, 1);
    assert.equal(ordinary.exitCode, 0);
    assert.equal(ordinary.result?.status, 'PASS');
    assert.equal(captured?.backend, 'PLAYWRIGHT');

    const gasScenario: SmokeScenario = { ...scenarioInput, scenarioId: 'unified-gas-read',
      target: { pageUrl: 'https://script.google.com/macros/s/synthetic-id/exec',
        scope: { kind: 'FRAME', url: 'https://synthetic-id.script.googleusercontent.com/fixture-frame' } }
    };
    const gas = await runCdldConsumerSmoke({ ...common, scenario: gasScenario });
    assert.equal(gas.contractId, 'cdld.trusted-consumer');
    assert.equal(gas.contractVersion, 1);
    assert.equal(gas.exitCode, 0);
    assert.equal(gas.result?.status, 'PASS');
    assert.equal(captured?.backend, 'GAS_OOPIF');
  } finally {
    TestPageSession.open = originalOpen;
  }
});

test('trusted consumer passes its typed driver and fixture binding through the existing smoke/action contract', async () => {
  const originalOpen = TestPageSession.open;
  const driver = noOpFixtureDriver;
  let captured: Parameters<typeof TestPageSession.open>[0] | undefined;
  TestPageSession.open = async (options) => {
    captured = options;
    return { backend: makeBackend(true, undefined, options.backend), authorization: { mode: 'TEST', backend: options.backend, targetId: 'cli-page',
      fixtureId: options.trustedFixtureId!, approvalReference: options.approvalReference },
    assertTargetEnvelope() {}, async beginFixtureRun() {}, async finishFixtureRun() {}, async close() {
      return { schemaVersion: 1, runId: 'trusted-run', fixtureId: options.trustedFixtureId!, driverId: driver.driverId,
        setupStatus: 'VERIFIED', ownershipStatus: 'VERIFIED', resetStatus: 'VERIFIED', resetVerificationStatus: 'VERIFIED',
        targetBindingStatus: 'VERIFIED', runStatus: 'VERIFIED', browserResourceClosureStatus: 'VERIFIED', teardownStatus: 'VERIFIED',
        cleanupVerificationStatus: 'VERIFIED', overallStatus: 'PASS' };
    } } as unknown as TestPageSession;
  };
  try {
    const result = await runTrustedConsumerSmoke({ backend: 'PLAYWRIGHT', endpoint: 'http://127.0.0.1:9444',
      approvalReference: 'audit-label-only', fixtureId: 'trusted-fixture-42', scenario: scenarioInput,
      timelinePath: '.agent-work/artifacts/trusted-consumer-offline-test.jsonl', fixtureDriver: driver });
    assert.equal(result.contractId, 'cdld.trusted-consumer');
    assert.equal(result.contractVersion, 1);
    assert.equal(result.exitCode, 0);
    assert.equal(result.result?.status, 'PASS');
    assert.equal(captured?.trustedFixtureId, 'trusted-fixture-42');
    assert.equal(captured?.fixtureLifecycle?.driver, driver);
    assert.match(captured?.fixtureLifecycle?.runId ?? '', /^[0-9a-f-]{36}$/i);

    const gasScenario: SmokeScenario = { ...scenarioInput, scenarioId: 'trusted-gas-frame',
      target: { pageUrl: scenarioInput.target.pageUrl, scope: { kind: 'FRAME', url: 'http://127.0.0.1/child' } } };
    const gasResult = await runTrustedConsumerSmoke({ backend: 'GAS_OOPIF', endpoint: 'http://127.0.0.1:9444',
      approvalReference: 'audit-label-only', fixtureId: 'trusted-gas-fixture', scenario: gasScenario,
      timelinePath: '.agent-work/artifacts/trusted-gas-consumer-offline-test.jsonl', fixtureDriver: driver });
    assert.equal(gasResult.contractId, 'cdld.trusted-consumer');
    assert.equal(gasResult.contractVersion, 1);
    assert.equal(gasResult.exitCode, 0);
    assert.equal(gasResult.result?.status, 'PASS');
    assert.equal(captured?.backend, 'GAS_OOPIF');
    assert.equal(captured?.scenario?.target.scope.kind, 'FRAME');
    assert.equal(captured?.fixtureLifecycle?.driver, driver);
  } finally {
    TestPageSession.open = originalOpen;
  }
});

const noOpFixtureDriver: SyntheticFixtureDriver = { driverId: 'synthetic-fixture-driver', async setup() { return {}; }, async verifyOwnership() { return false; },
  async reset() {}, async verifyReset() { return false; }, async attestTargetBinding() { return null; }, async teardown() {}, async verifyCleanup() { return false; } };

test('fixture lifecycle opt-in fails closed before session open when no trusted driver is configured', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[] };
  await assert.rejects(runSmokeCli([...cliArgs, '--fixture-lifecycle'], deps(true, record)), /FIXTURE_LIFECYCLE_DRIVER_UNAVAILABLE/);
  assert.equal(record.opened, 0);
  assert.equal(record.output.length, 0);
});

test('fixture cleanup failure keeps test result separate and prevents CLI PASS', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
  const base = deps(true, record);
  const failedCleanup = { schemaVersion: 1, runId: 'cli-run-test', fixtureId: 'cli-synthetic', driverId: 'fixture-driver', setupStatus: 'VERIFIED', ownershipStatus: 'VERIFIED', resetStatus: 'VERIFIED', resetVerificationStatus: 'VERIFIED', targetBindingStatus: 'VERIFIED', browserResourceClosureStatus: 'VERIFIED', teardownStatus: 'FAILED', cleanupVerificationStatus: 'FAILED', overallStatus: 'FAIL' } as FixtureLifecycleSummary;
  const gates: string[] = [];
  const dependencies: SmokeCliDependencies = { ...base, fixtureDriver: noOpFixtureDriver,
    async openSession(options) { assert.equal(options.fixtureLifecycle?.runId, 'cli-run-test'); record.opened += 1;
      const scenario = options.scenario as SmokeScenario;
      return { backend: makeBackend(true), authorization: { mode: 'TEST', backend: 'PLAYWRIGHT', targetId: 'cli-page', fixtureId: scenario.scenarioId, approvalReference: options.approvalReference } as TestTargetAuthorization,
        async beginFixtureRun() { gates.push('begin'); }, async finishFixtureRun() { gates.push('finish'); }, async close() { record.closed += 1; return failedCleanup; } }; } };
  const code = await runSmokeCli([...cliArgs, '--fixture-lifecycle'], dependencies);
  assert.equal(code, 2);
  const output = JSON.parse(record.output[0]) as { status: string; testStatus: string; fixtureLifecycle: FixtureLifecycleSummary };
  assert.equal(output.status, 'FAIL');
  assert.equal(output.testStatus, 'PASS');
  assert.equal(output.fixtureLifecycle.overallStatus, 'FAIL');
  assert.deepEqual(gates, ['begin', 'finish']);
});

test('smoke lifecycle opt-in rejects a session missing run gates before scenario actions and reports UNKNOWN cleanup', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[] };
  const base = deps(true, record); const actions = { count: 0 };
  const dependencies: SmokeCliDependencies = { ...base, fixtureDriver: noOpFixtureDriver,
    async openSession(options) {
      record.opened += 1;
      const scenario = options.scenario as SmokeScenario;
      return { backend: makeBackend(true, actions), authorization: { mode: 'TEST', backend: 'PLAYWRIGHT', targetId: 'cli-page', fixtureId: scenario.scenarioId,
        approvalReference: options.approvalReference } as TestTargetAuthorization, async close() { record.closed += 1; } };
    } };
  await assert.rejects(runSmokeCli([...cliArgs, '--fixture-lifecycle'], dependencies), (error: Error & { fixtureLifecycle?: FixtureLifecycleSummary }) => {
    assert.equal(error.message, 'FIXTURE_LIFECYCLE_SESSION_METHODS_UNAVAILABLE');
    assert.equal(error.fixtureLifecycle?.overallStatus, 'UNKNOWN');
    assert.equal(error.fixtureLifecycle?.cleanupVerificationStatus, 'UNKNOWN');
    return true;
  });
  assert.equal(record.opened, 1); assert.equal(record.closed, 1); assert.equal(actions.count, 0); assert.equal(record.output.length, 0);
});

test('smoke lifecycle start or finish errors close the session and report UNKNOWN', async () => {
  for (const failedGate of ['begin', 'finish'] as const) {
    const record = { opened: 0, closed: 0, output: [] as string[] }; const actions = { count: 0 };
    const base = deps(true, record);
    const dependencies: SmokeCliDependencies = { ...base, fixtureDriver: noOpFixtureDriver,
      async openSession(options) {
        record.opened += 1; const scenario = options.scenario as SmokeScenario;
        return { backend: makeBackend(true, actions), authorization: { mode: 'TEST', backend: 'PLAYWRIGHT', targetId: 'cli-page', fixtureId: scenario.scenarioId,
          approvalReference: options.approvalReference } as TestTargetAuthorization,
          async beginFixtureRun() { if (failedGate === 'begin') throw new Error('begin failed'); },
          async finishFixtureRun() { if (failedGate === 'finish') throw new Error('finish failed'); }, async close() { record.closed += 1; } };
      } };
    await assert.rejects(runSmokeCli([...cliArgs, '--fixture-lifecycle'], dependencies), (error: Error & { fixtureLifecycle?: FixtureLifecycleSummary }) => {
      assert.equal(error.message, `${failedGate} failed`); assert.equal(error.fixtureLifecycle?.overallStatus, 'UNKNOWN');
      assert.equal(error.fixtureLifecycle?.cleanupVerificationStatus, 'UNKNOWN'); return true;
    });
    assert.equal(record.closed, 1); assert.equal(actions.count, failedGate === 'begin' ? 0 : 1); assert.equal(record.output.length, 0);
  }
});

test('smoke CLI PASS returns 0, closes the runner page and writes sanitized Timeline', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
  const code = await runSmokeCli(cliArgs, deps(true, record));
  assert.equal(code, 0);
  assert.equal(record.opened, 1);
  assert.equal(record.closed, 1);
  assert.ok(record.timeline);
  assert.equal(record.timeline?.snapshot().at(-1)?.type, 'SCENARIO_PASSED');
  assert.equal(JSON.stringify(record.timeline?.snapshot()).includes('approval-private'), false);
  const output = JSON.parse(record.output[0]) as { status: string; stepResults: unknown[] };
  assert.equal(output.status, 'PASS');
  assert.equal(JSON.stringify(output).includes('secret-value'), false);
});

test('smoke CLI FAIL returns 2, records ASSERTION_FAILED and still closes page', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
  const code = await runSmokeCli(cliArgs, deps(false, record));
  assert.equal(code, 2);
  assert.equal(record.closed, 1);
  assert.ok(record.timeline?.snapshot().some((event) => event.type === 'ASSERTION_FAILED'));
  assert.equal(record.timeline?.snapshot().at(-1)?.type, 'SCENARIO_FAILED');
  const output = JSON.parse(record.output[0]) as { status: string; failedStepId: string };
  assert.equal(output.status, 'FAIL');
  assert.equal(output.failedStepId, 'check-label');
});

test('completed PASS and FAIL results declare the smoke CLI contract version', async () => {
  assert.deepEqual(SMOKE_CLI_CONTRACT, { contractId: 'cdld.smoke-cli', contractVersion: 1 });
  for (const ok of [true, false]) {
    const record = { opened: 0, closed: 0, output: [] as string[] };
    const code = await runSmokeCli(cliArgs, deps(ok, record));
    assert.equal(code, ok ? 0 : 2);
    const output = JSON.parse(record.output[0]) as { contractId: string; contractVersion: number; status: string };
    assert.equal(output.contractId, 'cdld.smoke-cli');
    assert.equal(output.contractVersion, 1);
    assert.equal(output.status, ok ? 'PASS' : 'FAIL');
  }
});

test('the whole scenario is validated before opening a browser session', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
  const invalid = { ...scenarioInput, steps: [{ stepId: 'gap', kind: 'action', operation: 'screenshot' }] };
  const dependencies = { ...deps(true, record), async readScenarioFile() { return invalid; } };
  await assert.rejects(runSmokeCli(cliArgs, dependencies), /unknown|qualified/i);
  assert.equal(record.opened, 0);
});

test('failure artifact is written only on failure with exact Timeline reference and sanitized CLI output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cdld-smoke-failure-'));
  const original = process.cwd();
  try {
    process.chdir(root);
    const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
    const failingScenario = { ...scenarioInput, steps: [{ ...scenarioInput.steps[0], expected: 'PRIVATE_EXPECTED' }] };
    const base = deps(true, record);
    const dependencies = { ...base, async readScenarioFile() { return failingScenario; }, async openSession(options: Parameters<SmokeCliDependencies['openSession']>[0]) {
      const session = await base.openSession(options);
      const backend: ActionBackend = { ...session.backend, async execute(step: ActionStep): Promise<ActionOutcome> { return { stepId: step.stepId, operation: step.operation, backend: 'PLAYWRIGHT', ok: true, value: 'PRIVATE_ACTUAL' }; } };
      return { ...session, backend, async captureFailureDiagnostics() { throw new Error('diagnostic synthetic failure'); } };
    } };
    const code = await runSmokeCli([...cliArgs, '--failure-artifact', '.agent-work/artifacts/smoke-failure.json'], dependencies);
    assert.equal(code, 2);
    const artifact = JSON.parse(await readFile('.agent-work/artifacts/smoke-failure.json', 'utf8')) as Record<string, unknown>;
    assert.equal(artifact.kind, 'CDLD_TEST1D_FAILURE');
    assert.equal(artifact.schemaVersion, 1);
    assert.equal(artifact.correlationRelationship, 'UNKNOWN');
    assert.equal((artifact.timelineRefs as Array<{ runId: string; eventId: string }>).length, 1);
    assert.equal(JSON.stringify(artifact).includes('PRIVATE_ACTUAL'), false);
    assert.equal(JSON.stringify(artifact).includes('PRIVATE_EXPECTED'), false);
    assert.equal(((artifact.diagnostics as Record<string, unknown>).dom as Record<string, unknown>).status, 'ERROR');
    assert.equal(record.output[0].includes('PRIVATE_ACTUAL'), false);
    assert.equal(record.output[0].includes('PRIVATE_EXPECTED'), false);
    assert.equal(JSON.parse(record.output[0]).failureArtifactStatus, 'WRITTEN');
  } finally { process.chdir(original); await rm(root, { recursive: true, force: true }); }
});

test('smoke CLI carries the trusted session resolved FRAME target into the scenario and failure record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cdld-resolved-gas-frame-'));
  const original = process.cwd();
  const frameTarget = { pageUrl: 'https://script.google.com/macros/s/authorized/exec',
    scope: { kind: 'FRAME' as const, url: 'https://fixture.googleusercontent.com/macros/echo?bound=child' } };
  try {
    process.chdir(root);
    const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
    const base = deps(true, record);
    const dependencies: SmokeCliDependencies = { ...base,
      async readScenarioFile() { return { ...scenarioInput, steps: [{ ...scenarioInput.steps[0], expected: 'different' }] }; },
      async openSession(options) {
        const session = await base.openSession(options);
        return { ...session, resolvedTarget: frameTarget,
          backend: { ...session.backend, async execute(step) { return { stepId: step.stepId, operation: step.operation,
            backend: 'PLAYWRIGHT', ok: true, value: 'observed' }; } } };
      }
    };
    const code = await runSmokeCli([...cliArgs, '--failure-artifact', '.agent-work/artifacts/resolved-frame.json'], dependencies);
    assert.equal(code, 2);
    const artifact = JSON.parse(await readFile('.agent-work/artifacts/resolved-frame.json', 'utf8')) as Record<string, unknown>;
    const target = artifact.target as Record<string, unknown>;
    assert.equal(target.scopeKind, 'FRAME');
    assert.deepEqual(target.origin, { protocol: 'https:', loopback: false,
      sha256: createHash('sha256').update('https://script.google.com').digest('hex') });
    assert.deepEqual(target.scopeOrigin, { protocol: 'https:', loopback: false,
      sha256: createHash('sha256').update('https://fixture.googleusercontent.com').digest('hex') });
  } finally { process.chdir(original); await rm(root, { recursive: true, force: true }); }
});

test('synthetic detail mode stores bounded raw fixture evidence and screenshot sidecar but keeps stdout sanitized', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cdld-smoke-synthetic-details-'));
  const original = process.cwd();
  try {
    process.chdir(root);
    const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
    const failingScenario = { ...scenarioInput, steps: [{ ...scenarioInput.steps[0], expected: 'PRIVATE_EXPECTED' }] };
    const base = deps(true, record);
    const screenshotBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const dependencies = { ...base, async readScenarioFile() { return failingScenario; }, async openSession(options: Parameters<SmokeCliDependencies['openSession']>[0]) {
      const session = await base.openSession(options);
      const backend: ActionBackend = { ...session.backend, async execute(step: ActionStep): Promise<ActionOutcome> { return { stepId: step.stepId, operation: step.operation, backend: 'PLAYWRIGHT', ok: true, value: 'PRIVATE_ACTUAL' }; } };
      return { ...session, backend, async captureFailureDiagnostics() {
        return { dom: { status: 'CAPTURED', selector: '#label', textLength: 13 }, runtime: { status: 'CAPTURED', scopeKind: 'PAGE' },
          screenshot: { status: 'CAPTURED' as const, byteLength: screenshotBytes.length, sha256: createHash('sha256').update(screenshotBytes).digest('hex'), bytes: screenshotBytes } };
      } };
    } };
    const code = await runSmokeCli([...cliArgs, '--failure-artifact', '.agent-work/artifacts/synthetic.json', '--synthetic-failure-details'], dependencies);
    assert.equal(code, 2);
    const artifact = JSON.parse(await readFile('.agent-work/artifacts/synthetic.json', 'utf8')) as Record<string, unknown>;
    const artifactText = JSON.stringify(artifact);
    assert.equal(artifact.selector, '#label');
    assert.equal(artifact.actualRaw, 'PRIVATE_ACTUAL');
    assert.equal(artifact.expectedRaw, 'PRIVATE_EXPECTED');
    assert.equal(record.output[0].includes('#label'), false);
    assert.equal(record.output[0].includes('PRIVATE_ACTUAL'), false);
    assert.equal(record.output[0].includes('PRIVATE_EXPECTED'), false);
    const { readdir } = await import('node:fs/promises');
    const files = await readdir('.agent-work/artifacts');
    const sidecars = files.filter((name) => name.endsWith('.png'));
    assert.equal(sidecars.length, 1);
    const sidecarBytes = await readFile(join('.agent-work/artifacts', sidecars[0]));
    assert.deepEqual(sidecarBytes, screenshotBytes);
    const screenshotMetadata = ((artifact.diagnostics as Record<string, unknown>).screenshot as Record<string, unknown>);
    assert.equal(screenshotMetadata.status, 'CAPTURED');
    assert.equal(screenshotMetadata.byteLength, sidecarBytes.length);
    assert.equal(screenshotMetadata.sha256, createHash('sha256').update(sidecarBytes).digest('hex'));
    assert.ok(sidecarBytes.length <= 2 * 1024 * 1024);
    assert.equal(artifactText.includes(screenshotBytes.toString('base64')), false, 'screenshot bytes must remain in the sidecar');
    assert.equal(record.output[0].includes('#label'), false);
    assert.equal(record.output[0].includes('PRIVATE_ACTUAL'), false);
    assert.equal(record.output[0].includes('PRIVATE_EXPECTED'), false);
  } finally { process.chdir(original); await rm(root, { recursive: true, force: true }); }
});

test('synthetic detail mode is rejected before session open for non-loopback targets', async () => {
  const record = { opened: 0, closed: 0, output: [] as string[], timeline: undefined as Timeline | undefined };
  const dependencies = { ...deps(true, record), async readScenarioFile() { return { ...scenarioInput, target: { pageUrl: 'https://example.test/app', scope: { kind: 'PAGE' } } }; } };
  await assert.rejects(runSmokeCli([...cliArgs, '--failure-artifact', '.agent-work/artifacts/synthetic.json', '--synthetic-failure-details'], dependencies), /loopback/);
  assert.equal(record.opened, 0);
});

test('discover command options preserve their existing behavior', () => {
  assert.deepEqual(parseCliOptions([]), { endpoint: 'http://127.0.0.1:9222', timelinePath: '.agent-work/artifacts/timeline.jsonl' });
});
