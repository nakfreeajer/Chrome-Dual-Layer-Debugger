import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, type FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { consumeRunnerOwnedPageVerification, type RunnerOwnedPageIdentity, type RunnerOwnedPageVerification } from '../browser/PlaywrightBrowserDiscovery.js';
import { isEligibleGasHtmlServiceFrameUrl } from '../browser/PlaywrightBrowserDiscovery.js';
import type { SmokeTarget } from './SmokeScenario.js';
import { resolveFailureArtifactPath } from './FailureArtifact.js';

export type FixturePhaseStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'VERIFIED' | 'FAILED' | 'UNKNOWN' | 'NOT_OWNED';
export type FixtureCleanupStatus = 'VERIFIED' | 'FAILED' | 'UNKNOWN' | 'NOT_OWNED';
export type FixtureLifecyclePhase = 'SETUP' | 'VERIFY_OWNERSHIP' | 'RESET' | 'VERIFY_RESET' | 'TARGET_BINDING' | 'RUN' | 'TEARDOWN' | 'VERIFY_CLEANUP' | 'BROWSER_RESOURCES';

export interface CdldSyntheticFixtureLease {
  schemaVersion: 1;
  kind: 'CDLD_SYNTHETIC_FIXTURE_LEASE';
  ownership: 'CDLD_SYNTHETIC';
  fixtureId: string;
  driverId: string;
  leaseId: string;
  target: SmokeTarget;
  /** Exact identifiers of resources created and owned by this lease; never inferred. */
  ownedResourceIds: readonly string[];
}

/** A trusted host may attest a Human-managed deployment without claiming to own or delete it. */
export interface HumanManagedExternalFixtureLease {
  schemaVersion: 1;
  kind: 'CDLD_EXTERNAL_FIXTURE_LEASE';
  ownership: 'HUMAN_MANAGED_EXTERNAL';
  fixtureId: string;
  driverId: string;
  leaseId: string;
  target: SmokeTarget;
  /** External deployments are never represented as CDLD-owned resources. */
  ownedResourceIds: readonly [];
}

export type SyntheticFixtureLease = CdldSyntheticFixtureLease | HumanManagedExternalFixtureLease;
export type FixtureOwnershipKind = SyntheticFixtureLease['ownership'];

export type FixtureRuntimeTargetIdentity =
  | { backend: 'PLAYWRIGHT'; scopeKind: 'PAGE'; contextId: string; pageId: string }
  | { backend: 'PLAYWRIGHT'; scopeKind: 'FRAME'; contextId: string; pageId: string; frameId: string; protocolFrameId: string }
  | { backend: 'GAS_OOPIF'; scopeKind: 'PAGE' | 'FRAME'; targetId: string; sessionId: string; executionContextId: number; frameId: string;
      pageFrameId: string; playwrightFrameId: string; parentFrameId: string };

/** Driver-issued, one-use proof that a newly observed runtime identity belongs to a prepared lease. */
export interface FixtureTargetAttestation {
  schemaVersion: 1;
  kind: 'CDLD_FIXTURE_TARGET_ATTESTATION';
  driverId: string;
  leaseId: string;
  challenge: string;
  attestationId: string;
  runtimeIdentitySha256: string;
  /** Required when a trusted external driver resolves a PAGE lease to a child FRAME. */
  resolvedTargetSha256?: string;
}

export interface SyntheticFixtureRequest {
  fixtureId: string;
  target: SmokeTarget;
}

/** Injected by trusted host code; the CLI never loads a user-supplied module or script. */
export interface SyntheticFixtureDriver {
  readonly driverId: string;
  /** Omitted means the existing CDLD_SYNTHETIC ownership contract. */
  readonly ownership?: FixtureOwnershipKind;
  /** Opt-in for a trusted host that authorizes a GAS parent PAGE before CDLD resolves its direct child FRAME. */
  readonly gasFrameResolution?: 'DIRECT_CHILD_OF_AUTHORIZED_PAGE';
  setup(request: SyntheticFixtureRequest): Promise<unknown>;
  /** Must prove the driver's trusted host authorization/ownership; target URL or page markers alone are insufficient. */
  verifyOwnership(lease: SyntheticFixtureLease): Promise<boolean>;
  /** Called only for CDLD_SYNTHETIC leases. Never called for Human-managed deployments. */
  reset(lease: SyntheticFixtureLease): Promise<void>;
  /** For external leases, this is a read-only baseline check and must not mutate the deployed application. */
  verifyReset(lease: SyntheticFixtureLease): Promise<boolean>;
  /**
   * Must independently prove that the observed target belongs to the authorized fixture represented by
   * this lease, using trusted host evidence rather than URL/origin or caller-supplied identity alone.
   * For external leases this binds use of a Human-owned deployment; it does not transfer deployment ownership.
   * Return null when unproven. The fresh challenge prevents prior attestation replay.
   */
  attestTargetBinding(lease: SyntheticFixtureLease, actual: FixtureRuntimeTargetIdentity, challenge: string, resolvedTarget?: SmokeTarget): Promise<FixtureTargetAttestation | null>;
  /** Called only for CDLD_SYNTHETIC leases. External deployments are not torn down by CDLD. */
  teardown(lease: SyntheticFixtureLease): Promise<void>;
  /** Called only for CDLD_SYNTHETIC leases. External deployment disposition is reported NOT_OWNED. */
  verifyCleanup(lease: SyntheticFixtureLease): Promise<boolean>;
}

export interface FixtureLifecycleEvidence {
  schemaVersion: 1;
  runId: string;
  sequence: number;
  fixtureId: string;
  driverId: string;
  phase: FixtureLifecyclePhase;
  status: FixturePhaseStatus;
  ownership?: FixtureOwnershipKind;
  resourceCount?: number;
  scopeKind?: 'PAGE' | 'FRAME';
  targetIdentitySha256?: string;
  recordedAt: string;
}

export interface FixtureLifecycleJournal {
  readonly path?: string;
  record(entry: FixtureLifecycleEvidence): Promise<void>;
  close(): Promise<void>;
}

export class FixtureOperationTimeoutError extends Error {
  constructor(readonly phase: FixtureLifecyclePhase) {
    super(`FIXTURE_OPERATION_TIMEOUT:${phase}`);
    this.name = 'FixtureOperationTimeoutError';
  }
}

async function withTimeout<T>(phase: FixtureLifecyclePhase, timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new FixtureOperationTimeoutError(phase)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface FixtureLifecycleSummary {
  schemaVersion: 1;
  runId: string;
  fixtureId: string;
  driverId: string;
  setupStatus: FixturePhaseStatus;
  ownershipStatus: FixturePhaseStatus;
  resetStatus: FixturePhaseStatus;
  resetVerificationStatus: FixturePhaseStatus;
  targetBindingStatus: FixturePhaseStatus;
  runStatus: FixturePhaseStatus;
  browserResourceClosureStatus: FixturePhaseStatus;
  teardownStatus: FixturePhaseStatus;
  cleanupVerificationStatus: FixtureCleanupStatus;
  overallStatus: 'PASS' | 'FAIL' | 'UNKNOWN';
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function validId(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error(`${name} is invalid`);
}

function targetEqual(a: SmokeTarget, b: SmokeTarget): boolean {
  return a.pageUrl === b.pageUrl && a.scope.kind === b.scope.kind
    && (a.scope.kind === 'PAGE' || (b.scope.kind === 'FRAME' && a.scope.url === b.scope.url));
}

function validateRuntimeIdentity(value: unknown): value is FixtureRuntimeTargetIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.scopeKind !== 'PAGE' && item.scopeKind !== 'FRAME') return false;
  if (item.backend === 'PLAYWRIGHT') {
    const expectedKeys = item.scopeKind === 'PAGE'
      ? ['backend', 'scopeKind', 'contextId', 'pageId']
      : ['backend', 'scopeKind', 'contextId', 'pageId', 'frameId', 'protocolFrameId'];
    if (Object.keys(item).length !== expectedKeys.length || Object.keys(item).some((key) => !expectedKeys.includes(key))) return false;
    return typeof item.contextId === 'string' && idPattern.test(item.contextId)
      && typeof item.pageId === 'string' && idPattern.test(item.pageId)
      && (item.scopeKind === 'PAGE' || (typeof item.frameId === 'string' && idPattern.test(item.frameId)
        && typeof item.protocolFrameId === 'string' && idPattern.test(item.protocolFrameId)));
  }
  if (item.backend !== 'GAS_OOPIF') return false;
  const expectedKeys = ['backend', 'scopeKind', 'targetId', 'sessionId', 'executionContextId', 'frameId',
    'pageFrameId', 'playwrightFrameId', 'parentFrameId'];
  if (Object.keys(item).length !== expectedKeys.length || Object.keys(item).some((key) => !expectedKeys.includes(key))) return false;
  return typeof item.targetId === 'string' && idPattern.test(item.targetId)
    && typeof item.sessionId === 'string' && idPattern.test(item.sessionId)
    && Number.isSafeInteger(item.executionContextId) && (item.executionContextId as number) >= 0
    && typeof item.frameId === 'string' && idPattern.test(item.frameId)
    && typeof item.pageFrameId === 'string' && idPattern.test(item.pageFrameId)
    && typeof item.playwrightFrameId === 'string' && idPattern.test(item.playwrightFrameId)
    && typeof item.parentFrameId === 'string' && idPattern.test(item.parentFrameId)
    && item.targetId === item.playwrightFrameId && item.frameId === item.playwrightFrameId
    && item.parentFrameId === item.pageFrameId;
}

/** Canonical, privacy-safe digest shared by CDLD and trusted fixture drivers. */
export function fixtureRuntimeIdentitySha256(identity: FixtureRuntimeTargetIdentity): string {
  const canonical = identity.backend === 'PLAYWRIGHT'
    ? identity.scopeKind === 'PAGE'
      ? { backend: identity.backend, scopeKind: identity.scopeKind, contextId: identity.contextId, pageId: identity.pageId }
      : { backend: identity.backend, scopeKind: identity.scopeKind, contextId: identity.contextId, pageId: identity.pageId, frameId: identity.frameId, protocolFrameId: identity.protocolFrameId }
    : { backend: identity.backend, scopeKind: identity.scopeKind, targetId: identity.targetId, sessionId: identity.sessionId,
      executionContextId: identity.executionContextId, frameId: identity.frameId, pageFrameId: identity.pageFrameId,
      playwrightFrameId: identity.playwrightFrameId, parentFrameId: identity.parentFrameId };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

/** Canonical digest used to bind a dynamically discovered concrete target into its attestation. */
export function fixtureTargetSha256(target: SmokeTarget): string {
  const canonical = target.scope.kind === 'PAGE'
    ? { pageUrl: target.pageUrl, scope: { kind: 'PAGE' as const } }
    : { pageUrl: target.pageUrl, scope: { kind: 'FRAME' as const, url: target.scope.url } };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function validateLease(value: unknown, request: SyntheticFixtureRequest, driverId: string, driverOwnership: FixtureOwnershipKind): SyntheticFixtureLease {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('FIXTURE_LEASE_INVALID');
  const lease = value as Partial<SyntheticFixtureLease>;
  const keys = Object.keys(value).sort().join(',');
  const commonValid = lease.schemaVersion === 1 && lease.fixtureId === request.fixtureId && lease.driverId === driverId
    && typeof lease.leaseId === 'string' && idPattern.test(lease.leaseId)
    && !!lease.target && targetEqual(lease.target, request.target) && Array.isArray(lease.ownedResourceIds);
  const expectedKeys = 'driverId,fixtureId,kind,leaseId,ownedResourceIds,ownership,schemaVersion,target';
  const syntheticValid = lease.kind === 'CDLD_SYNTHETIC_FIXTURE_LEASE' && lease.ownership === 'CDLD_SYNTHETIC'
    && driverOwnership === 'CDLD_SYNTHETIC' && keys === expectedKeys && Array.isArray(lease.ownedResourceIds)
    && lease.ownedResourceIds.length > 0 && lease.ownedResourceIds.every((id) => typeof id === 'string' && idPattern.test(id));
  const externalValid = lease.kind === 'CDLD_EXTERNAL_FIXTURE_LEASE' && lease.ownership === 'HUMAN_MANAGED_EXTERNAL'
    && driverOwnership === 'HUMAN_MANAGED_EXTERNAL' && keys === expectedKeys && Array.isArray(lease.ownedResourceIds)
    && lease.ownedResourceIds.length === 0;
  if (!commonValid || (!syntheticValid && !externalValid)) {
    throw new Error('FIXTURE_LEASE_INVALID');
  }
  const validLease = lease as CdldSyntheticFixtureLease | HumanManagedExternalFixtureLease;
  return Object.freeze({ ...validLease, target: Object.freeze({ ...validLease.target, scope: Object.freeze({ ...validLease.target.scope }) }),
    ownedResourceIds: Object.freeze([...validLease.ownedResourceIds]) }) as SyntheticFixtureLease;
}

/** Creates a private append-only, per-run lifecycle journal. It never records URLs or resource IDs. */
export class FileFixtureLifecycleJournal implements FixtureLifecycleJournal {
  readonly path: string;
  private handle?: FileHandle;
  private closed = false;

  constructor(private readonly runId: string) {
    if (!runIdPattern.test(runId)) throw new Error('Fixture lifecycle runId is invalid');
    this.path = resolveFailureArtifactPath(`.agent-work/artifacts/fixture-lifecycle-${runId}.jsonl`);
  }

  async record(entry: FixtureLifecycleEvidence): Promise<void> {
    if (this.closed) throw new Error('Fixture lifecycle journal is closed');
    if (entry.runId !== this.runId) throw new Error('Fixture lifecycle journal runId mismatch');
    const bytes = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
    if (bytes.length > 4096) throw new Error('Fixture lifecycle evidence exceeds size limit');
    if (!this.handle) {
      await mkdir(dirname(this.path), { recursive: true });
      this.handle = await open(this.path, 'wx');
    }
    await this.handle.write(bytes);
    await this.handle.sync();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const handle = this.handle;
    this.handle = undefined;
    if (handle) await handle.close();
  }
}

export async function readFixtureLifecycleJournal(path: string): Promise<FixtureLifecycleEvidence[]> {
  const full = resolveFailureArtifactPath(path);
  const bytes = await readFile(full);
  if (bytes.length > 256 * 1024) throw new Error('Fixture lifecycle journal exceeds size limit');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const lines = text.split('\n').filter(Boolean);
  const entries: FixtureLifecycleEvidence[] = [];
  let expectedRunId: string | undefined;
  let expectedFixtureId: string | undefined;
  let expectedDriverId: string | undefined;
  const allowedKeys = new Set(['schemaVersion', 'runId', 'sequence', 'fixtureId', 'driverId', 'phase', 'status', 'ownership', 'resourceCount', 'scopeKind', 'targetIdentitySha256', 'recordedAt']);
  for (const line of lines) {
    const item: unknown = JSON.parse(line);
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Fixture lifecycle journal record is malformed');
    const record = item as FixtureLifecycleEvidence;
    if (Object.keys(item).some((key) => !allowedKeys.has(key))) throw new Error('Fixture lifecycle journal record contains unsupported fields');
    if (record.schemaVersion !== 1 || !runIdPattern.test(record.runId) || !idPattern.test(record.fixtureId) || !idPattern.test(record.driverId)
      || !Number.isSafeInteger(record.sequence) || record.sequence !== entries.length + 1
      || !['SETUP', 'VERIFY_OWNERSHIP', 'RESET', 'VERIFY_RESET', 'TARGET_BINDING', 'RUN', 'TEARDOWN', 'VERIFY_CLEANUP', 'BROWSER_RESOURCES'].includes(record.phase)
      || !['NOT_STARTED', 'IN_PROGRESS', 'VERIFIED', 'FAILED', 'UNKNOWN', 'NOT_OWNED'].includes(record.status)
      || (record.ownership !== undefined && record.ownership !== 'CDLD_SYNTHETIC' && record.ownership !== 'HUMAN_MANAGED_EXTERNAL')
      || (record.status === 'NOT_OWNED' && (record.ownership !== 'HUMAN_MANAGED_EXTERNAL'
        || !['RESET', 'TEARDOWN', 'VERIFY_CLEANUP'].includes(record.phase)))
      || (record.resourceCount !== undefined && (!Number.isSafeInteger(record.resourceCount) || record.resourceCount < 0))
      || (record.scopeKind !== undefined && record.scopeKind !== 'PAGE' && record.scopeKind !== 'FRAME')
      || (record.targetIdentitySha256 !== undefined && !/^[a-f0-9]{64}$/.test(record.targetIdentitySha256))
      || typeof record.recordedAt !== 'string' || !Number.isFinite(Date.parse(record.recordedAt))) throw new Error('Fixture lifecycle journal record is invalid');
    if (expectedRunId === undefined) { expectedRunId = record.runId; expectedFixtureId = record.fixtureId; expectedDriverId = record.driverId; }
    if (record.runId !== expectedRunId || record.fixtureId !== expectedFixtureId || record.driverId !== expectedDriverId) throw new Error('Fixture lifecycle journal identity changed within the run');
    entries.push(record);
  }
  return entries;
}

/** An incomplete or missing verification record is UNKNOWN, never an implicit cleanup success. */
export function fixtureCleanupStatusFromEvidence(entries: readonly FixtureLifecycleEvidence[]): FixtureCleanupStatus {
  const last = [...entries].reverse().find((entry) => entry.phase === 'VERIFY_CLEANUP');
  if (!last || last.status === 'IN_PROGRESS' || last.status === 'UNKNOWN') return 'UNKNOWN';
  if (last.status === 'NOT_OWNED') return last.ownership === 'HUMAN_MANAGED_EXTERNAL' ? 'NOT_OWNED' : 'FAILED';
  return last.status === 'VERIFIED' ? 'VERIFIED' : 'FAILED';
}

function leaseOwnership(lease: SyntheticFixtureLease): FixtureOwnershipKind { return lease.ownership; }

export class FixtureLifecycleController {
  private sequence = 0;
  private lease?: SyntheticFixtureLease;
  private prepared = false;
  private finished?: FixtureLifecycleSummary;
  private setupStatus: FixturePhaseStatus = 'NOT_STARTED';
  private ownershipStatus: FixturePhaseStatus = 'NOT_STARTED';
  private resetStatus: FixturePhaseStatus = 'NOT_STARTED';
  private resetVerificationStatus: FixturePhaseStatus = 'NOT_STARTED';
  private targetBindingStatus: FixturePhaseStatus = 'NOT_STARTED';
  private runStatus: FixturePhaseStatus = 'NOT_STARTED';
  private browserResourceClosureStatus: FixturePhaseStatus = 'NOT_STARTED';
  private teardownStatus: FixturePhaseStatus = 'NOT_STARTED';
  private cleanupVerificationStatus: FixtureCleanupStatus = 'UNKNOWN';
  private interrupted = false;
  private journalUnavailable = false;
  private boundRuntimeIdentity?: FixtureRuntimeTargetIdentity;

  constructor(
    private readonly options: { driver: SyntheticFixtureDriver; request: SyntheticFixtureRequest; runId: string; journal: FixtureLifecycleJournal;
      operationTimeoutMs?: number }
  ) {
    validId(options.request.fixtureId, 'fixtureId');
    if (!runIdPattern.test(options.runId)) throw new Error('Fixture lifecycle runId is invalid');
    if (!options.driver || !idPattern.test(options.driver.driverId)
      || (options.driver.ownership !== undefined && options.driver.ownership !== 'CDLD_SYNTHETIC' && options.driver.ownership !== 'HUMAN_MANAGED_EXTERNAL')) {
      throw new Error('Eligible trusted fixture driver is required');
    }
    if (options.operationTimeoutMs !== undefined && (!Number.isSafeInteger(options.operationTimeoutMs) || options.operationTimeoutMs < 1 || options.operationTimeoutMs > 120_000)) throw new Error('Fixture operation timeout is invalid');
  }

  get verifiedLease(): SyntheticFixtureLease | undefined { return this.prepared ? this.lease : undefined; }

  /** Allows GAS discovery only after the trusted host's fixture ownership and reset checks passed. */
  assertOwnershipPrepared(fixtureId: string): SyntheticFixtureLease {
    if (!this.prepared || !this.lease || this.lease.fixtureId !== fixtureId
      || this.ownershipStatus !== 'VERIFIED' || this.resetVerificationStatus !== 'VERIFIED') {
      throw new Error('FIXTURE_PRECONDITIONS_NOT_VERIFIED');
    }
    return this.lease;
  }

  /** Allows a GAS adapter to dispatch only the exact runtime identity attested for this lease. */
  assertGasTargetBinding(identity: FixtureRuntimeTargetIdentity): SyntheticFixtureLease {
    if (!this.lease || this.targetBindingStatus !== 'VERIFIED' || !this.boundRuntimeIdentity
      || identity.backend !== 'GAS_OOPIF' || identity.scopeKind !== 'FRAME'
      || fixtureRuntimeIdentitySha256(identity) !== fixtureRuntimeIdentitySha256(this.boundRuntimeIdentity)) {
      throw new Error('FIXTURE_TARGET_ATTESTATION_NOT_VERIFIED');
    }
    return this.lease;
  }

  assertGasTargetOperation(identity: FixtureRuntimeTargetIdentity): SyntheticFixtureLease {
    const lease = this.assertGasTargetBinding(identity);
    if (this.runStatus !== 'IN_PROGRESS') throw new Error('FIXTURE_PRECONDITIONS_NOT_VERIFIED');
    return lease;
  }

  private async record(phase: FixtureLifecyclePhase, status: FixturePhaseStatus, extra: Partial<FixtureLifecycleEvidence> = {}): Promise<void> {
    const sequence = this.sequence + 1;
    try {
      await this.options.journal.record({ schemaVersion: 1, runId: this.options.runId, sequence,
        fixtureId: this.options.request.fixtureId, driverId: this.options.driver.driverId, phase, status,
        recordedAt: new Date().toISOString(), ...extra });
    } catch (error) {
      this.journalUnavailable = true;
      throw error;
    }
    this.sequence = sequence;
  }

  async prepare(): Promise<SyntheticFixtureLease> {
    if (this.sequence !== 0 || this.prepared || this.finished) throw new Error('FIXTURE_LIFECYCLE_ALREADY_STARTED');
    let activePhase: FixtureLifecyclePhase = 'SETUP';
    try {
      this.setupStatus = 'IN_PROGRESS';
      await this.record('SETUP', 'IN_PROGRESS');
      const candidate = await withTimeout('SETUP', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.setup(this.options.request));
      const driverOwnership = this.options.driver.ownership ?? 'CDLD_SYNTHETIC';
      this.lease = validateLease(candidate, this.options.request, this.options.driver.driverId, driverOwnership);
      const ownership = leaseOwnership(this.lease);
      await this.record('SETUP', 'VERIFIED', { ownership, resourceCount: this.lease.ownedResourceIds.length, scopeKind: this.lease.target.scope.kind });
      this.setupStatus = 'VERIFIED';

      activePhase = 'VERIFY_OWNERSHIP';
      this.ownershipStatus = 'IN_PROGRESS';
      await this.record('VERIFY_OWNERSHIP', 'IN_PROGRESS');
      const owned = await withTimeout('VERIFY_OWNERSHIP', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.verifyOwnership(this.lease!));
      if (!owned) throw new Error('FIXTURE_OWNERSHIP_NOT_VERIFIED');
      await this.record('VERIFY_OWNERSHIP', 'VERIFIED', { ownership, resourceCount: this.lease.ownedResourceIds.length, scopeKind: this.lease.target.scope.kind });
      this.ownershipStatus = 'VERIFIED';

      activePhase = 'RESET';
      if (ownership === 'CDLD_SYNTHETIC') {
        this.resetStatus = 'IN_PROGRESS';
        await this.record('RESET', 'IN_PROGRESS', { ownership, resourceCount: this.lease.ownedResourceIds.length });
        await withTimeout('RESET', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.reset(this.lease!));
        await this.record('RESET', 'VERIFIED', { ownership, resourceCount: this.lease.ownedResourceIds.length });
        this.resetStatus = 'VERIFIED';
      } else {
        this.resetStatus = 'NOT_OWNED';
        await this.record('RESET', 'NOT_OWNED', { ownership, resourceCount: 0 });
      }

      activePhase = 'VERIFY_RESET';
      this.resetVerificationStatus = 'IN_PROGRESS';
      await this.record('VERIFY_RESET', 'IN_PROGRESS');
      if (!await withTimeout('VERIFY_RESET', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.verifyReset(this.lease!))) throw new Error('FIXTURE_RESET_NOT_VERIFIED');
      await this.record('VERIFY_RESET', 'VERIFIED', { ownership });
      this.resetVerificationStatus = 'VERIFIED';
      this.prepared = true;
      return this.lease;
    } catch (error) {
      const timedOut = error instanceof FixtureOperationTimeoutError;
      if (timedOut) this.interrupted = true;
      const status: FixturePhaseStatus = timedOut ? 'UNKNOWN' : 'FAILED';
      if (activePhase === 'SETUP') this.setupStatus = status;
      else if (activePhase === 'VERIFY_OWNERSHIP') this.ownershipStatus = status;
      else if (activePhase === 'RESET') this.resetStatus = status;
      else if (activePhase === 'VERIFY_RESET') this.resetVerificationStatus = status;
      try {
        await this.record(activePhase, status);
      } catch { /* Journal failure must not authorize proceeding or cleanup. */ }
      throw error;
    }
  }

  async bindTarget(actual: { fixtureId: string; target: SmokeTarget; runtimeIdentity: FixtureRuntimeTargetIdentity;
    ownerVerification?: RunnerOwnedPageVerification; ownerIdentity?: RunnerOwnedPageIdentity; page?: object }): Promise<void> {
    if (!this.prepared || !this.lease || this.targetBindingStatus !== 'NOT_STARTED') throw new Error('FIXTURE_PRECONDITIONS_NOT_VERIFIED');
    this.targetBindingStatus = 'IN_PROGRESS';
    const ownership = leaseOwnership(this.lease);
    await this.record('TARGET_BINDING', 'IN_PROGRESS', { ownership, scopeKind: actual.target.scope.kind });
    if (!validateRuntimeIdentity(actual.runtimeIdentity)) {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_TARGET_BINDING_MISMATCH');
    }
    if (actual.runtimeIdentity.backend === 'GAS_OOPIF' && actual.runtimeIdentity.scopeKind !== 'FRAME') {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_LIFECYCLE_SCOPE_UNSUPPORTED');
    }
    if (actual.runtimeIdentity.backend !== 'PLAYWRIGHT' && actual.runtimeIdentity.backend !== 'GAS_OOPIF') {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_LIFECYCLE_SCOPE_UNSUPPORTED');
    }
    if (actual.runtimeIdentity.scopeKind !== actual.target.scope.kind) {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_TARGET_BINDING_MISMATCH');
    }
    const dynamicGasFrame = this.lease.target.scope.kind === 'PAGE' && actual.target.scope.kind === 'FRAME'
      && this.options.driver.gasFrameResolution === 'DIRECT_CHILD_OF_AUTHORIZED_PAGE'
      && this.lease.ownership === 'HUMAN_MANAGED_EXTERNAL' && actual.runtimeIdentity.backend === 'GAS_OOPIF'
      && actual.runtimeIdentity.scopeKind === 'FRAME' && actual.target.pageUrl === this.lease.target.pageUrl
      && isEligibleGasHtmlServiceFrameUrl(actual.target.scope.url);
    if (actual.fixtureId !== this.lease.fixtureId || (!targetEqual(actual.target, this.lease.target) && !dynamicGasFrame)) {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_TARGET_BINDING_MISMATCH');
    }
    const ownerIdentity = actual.ownerIdentity ?? (actual.runtimeIdentity.backend === 'PLAYWRIGHT' && actual.runtimeIdentity.scopeKind === 'PAGE'
      ? actual.runtimeIdentity : undefined);
    const ownerVerified = actual.ownerVerification && actual.page && ownerIdentity && consumeRunnerOwnedPageVerification(
      actual.ownerVerification, this.lease.leaseId, actual.page, ownerIdentity);
    if (!ownerVerified) {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_TARGET_OWNER_RECEIPT_NOT_VERIFIED');
    }
    const identityHash = fixtureRuntimeIdentitySha256(actual.runtimeIdentity);
    const challenge = randomUUID();
    let attestation: FixtureTargetAttestation | null;
    try {
      attestation = await withTimeout('TARGET_BINDING', this.options.operationTimeoutMs ?? 30_000,
        () => this.options.driver.attestTargetBinding(this.lease!, actual.runtimeIdentity, challenge, actual.target));
    } catch (error) {
      const timedOut = error instanceof FixtureOperationTimeoutError;
      const status: FixturePhaseStatus = timedOut ? 'UNKNOWN' : 'FAILED';
      if (timedOut) this.interrupted = true;
      this.targetBindingStatus = status;
      try { await this.record('TARGET_BINDING', status, { ownership, scopeKind: actual.target.scope.kind }); }
      catch { /* Journal failure cannot authorize RUN or turn failed evidence into success. */ }
      if (timedOut) throw error;
      throw new Error('FIXTURE_TARGET_ATTESTATION_NOT_VERIFIED', { cause: error });
    }
    if (!attestation || attestation.schemaVersion !== 1 || attestation.kind !== 'CDLD_FIXTURE_TARGET_ATTESTATION'
      || attestation.driverId !== this.lease.driverId || attestation.leaseId !== this.lease.leaseId
      || attestation.challenge !== challenge
      || typeof attestation.attestationId !== 'string' || !idPattern.test(attestation.attestationId)
      || typeof attestation.runtimeIdentitySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(attestation.runtimeIdentitySha256)
      || attestation.runtimeIdentitySha256 !== identityHash
      || (dynamicGasFrame && attestation.resolvedTargetSha256 !== fixtureTargetSha256(actual.target))) {
      this.targetBindingStatus = 'FAILED';
      await this.record('TARGET_BINDING', 'FAILED', { ownership, scopeKind: actual.target.scope.kind });
      throw new Error('FIXTURE_TARGET_ATTESTATION_NOT_VERIFIED');
    }
    this.targetBindingStatus = 'VERIFIED';
    this.boundRuntimeIdentity = actual.runtimeIdentity;
    await this.record('TARGET_BINDING', 'VERIFIED', { ownership, scopeKind: actual.target.scope.kind, targetIdentitySha256: identityHash });
  }

  async startRun(): Promise<void> {
    if (!this.prepared || this.targetBindingStatus !== 'VERIFIED' || this.runStatus !== 'NOT_STARTED') throw new Error('FIXTURE_PRECONDITIONS_NOT_VERIFIED');
    this.runStatus = 'IN_PROGRESS';
    await this.record('RUN', 'IN_PROGRESS', { ownership: this.lease ? leaseOwnership(this.lease) : undefined });
  }

  async finishRun(outcome: 'PASS' | 'FAIL' | 'UNKNOWN'): Promise<void> {
    if (this.runStatus !== 'IN_PROGRESS') throw new Error('FIXTURE_RUN_NOT_STARTED');
    this.runStatus = outcome === 'PASS' ? 'VERIFIED' : outcome === 'FAIL' ? 'FAILED' : 'UNKNOWN';
    await this.record('RUN', this.runStatus, { ownership: this.lease ? leaseOwnership(this.lease) : undefined });
  }

  async finish(browserResourceClosureStatus: 'VERIFIED' | 'FAILED'): Promise<FixtureLifecycleSummary> {
    if (this.finished) return this.finished;
    this.browserResourceClosureStatus = browserResourceClosureStatus;
    try { await this.record('BROWSER_RESOURCES', browserResourceClosureStatus); }
    catch { this.browserResourceClosureStatus = 'UNKNOWN'; }

    if (this.lease?.ownership === 'HUMAN_MANAGED_EXTERNAL') {
      // The remote deployment belongs to the Human. CDLD records that it is
      // outside this lease and never calls driver teardown/cleanup for it.
      this.teardownStatus = 'NOT_OWNED';
      this.cleanupVerificationStatus = 'NOT_OWNED';
      try {
        await this.record('TEARDOWN', 'NOT_OWNED', { ownership: 'HUMAN_MANAGED_EXTERNAL', resourceCount: 0 });
        await this.record('VERIFY_CLEANUP', 'NOT_OWNED', { ownership: 'HUMAN_MANAGED_EXTERNAL', resourceCount: 0 });
      } catch { this.teardownStatus = 'UNKNOWN'; this.cleanupVerificationStatus = 'UNKNOWN'; }
    } else if (this.lease && this.ownershipStatus === 'VERIFIED' && !this.interrupted) {
      try {
        this.teardownStatus = 'IN_PROGRESS';
        await this.record('TEARDOWN', 'IN_PROGRESS', { ownership: 'CDLD_SYNTHETIC', resourceCount: this.lease.ownedResourceIds.length });
        if (!await withTimeout('TEARDOWN', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.verifyOwnership(this.lease!))) throw new Error('FIXTURE_OWNERSHIP_NOT_VERIFIED');
        await withTimeout('TEARDOWN', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.teardown(this.lease!));
        this.teardownStatus = 'VERIFIED';
        await this.record('TEARDOWN', 'VERIFIED', { ownership: 'CDLD_SYNTHETIC', resourceCount: this.lease.ownedResourceIds.length });
      } catch (error) {
        this.teardownStatus = error instanceof FixtureOperationTimeoutError ? 'UNKNOWN' : 'FAILED';
        if (error instanceof FixtureOperationTimeoutError) this.interrupted = true;
        try { await this.record('TEARDOWN', this.teardownStatus); } catch { this.teardownStatus = 'UNKNOWN'; }
      }
      if (!this.interrupted) {
        try {
          await this.record('VERIFY_CLEANUP', 'IN_PROGRESS', { ownership: 'CDLD_SYNTHETIC' });
          const clean = await withTimeout('VERIFY_CLEANUP', this.options.operationTimeoutMs ?? 30_000, () => this.options.driver.verifyCleanup(this.lease!));
          this.cleanupVerificationStatus = clean ? 'VERIFIED' : 'FAILED';
          await this.record('VERIFY_CLEANUP', this.cleanupVerificationStatus, { ownership: 'CDLD_SYNTHETIC' });
        } catch {
          this.cleanupVerificationStatus = 'UNKNOWN';
          this.interrupted = true;
          try { await this.record('VERIFY_CLEANUP', 'UNKNOWN'); } catch { /* State remains UNKNOWN. */ }
        }
      } else {
        try { await this.record('VERIFY_CLEANUP', 'UNKNOWN'); } catch { /* State remains UNKNOWN. */ }
      }
    } else {
      this.teardownStatus = this.lease ? 'UNKNOWN' : 'NOT_STARTED';
      this.cleanupVerificationStatus = 'UNKNOWN';
      try {
        await this.record('TEARDOWN', this.teardownStatus);
        await this.record('VERIFY_CLEANUP', 'UNKNOWN');
      } catch { /* An unwritable journal cannot turn unknown cleanup into success. */ }
    }

    const externalLease = this.lease?.ownership === 'HUMAN_MANAGED_EXTERNAL';
    const requiredStatuses = [this.setupStatus, this.ownershipStatus, this.resetStatus, this.resetVerificationStatus,
      this.targetBindingStatus, this.runStatus, this.browserResourceClosureStatus, this.teardownStatus];
    const statusesSatisfied = requiredStatuses.every((status) => status === 'VERIFIED' || (externalLease && status === 'NOT_OWNED'));
    const cleanupSatisfied = this.cleanupVerificationStatus === 'VERIFIED' || (externalLease && this.cleanupVerificationStatus === 'NOT_OWNED');
    const overallStatus = requiredStatuses.includes('FAILED') || this.cleanupVerificationStatus === 'FAILED' ? 'FAIL'
      : statusesSatisfied && cleanupSatisfied ? 'PASS' : 'UNKNOWN';
    this.finished = { schemaVersion: 1, runId: this.options.runId, fixtureId: this.options.request.fixtureId,
      driverId: this.options.driver.driverId, setupStatus: this.setupStatus, ownershipStatus: this.ownershipStatus,
      resetStatus: this.resetStatus, resetVerificationStatus: this.resetVerificationStatus,
      targetBindingStatus: this.targetBindingStatus, runStatus: this.runStatus, browserResourceClosureStatus: this.browserResourceClosureStatus,
      teardownStatus: this.teardownStatus, cleanupVerificationStatus: this.cleanupVerificationStatus,
      overallStatus: this.journalUnavailable && overallStatus === 'PASS' ? 'UNKNOWN' : overallStatus };
    try { await this.options.journal.close(); }
    catch { this.finished = { ...this.finished, cleanupVerificationStatus: this.finished.cleanupVerificationStatus === 'VERIFIED' ? 'UNKNOWN' : this.finished.cleanupVerificationStatus, overallStatus: 'UNKNOWN' }; }
    return this.finished;
  }
}

export function createDefaultFixtureLifecycleJournal(runId: string): FixtureLifecycleJournal {
  return new FileFixtureLifecycleJournal(runId);
}
