const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const {
  ActionRouter,
  SkillRegistry,
  PermissionPolicy,
  ConfirmationStore,
  SkillRuntime,
  InMemoryActionStore,
  createActionRuntime,
  assertTransition,
  canTransition,
  isTerminal,
  applyTransition,
  canonicalize,
  requestFingerprint,
  ACTION_STATES,
  RISK_LEVELS,
} = require('../dist-electron/electron/actions/index.js');

const {
  FakeClock,
  flushMicrotasks,
  createFakeSkills,
  fakeSkillList,
  ReadOnlyEchoSkill,
  SENSITIVE_TEST_PAYLOAD,
} = require('../dist-electron/electron/actions/testing/index.js');

function harness(options = {}) {
  const clock = new FakeClock();
  const skills = createFakeSkills();
  const bundle = createActionRuntime({
    scheduler: clock,
    skills: fakeSkillList(skills),
    ...options,
  });
  return { clock, skills, ...bundle };
}

function totalExecuteCalls(skills) {
  return Object.values(skills).reduce((sum, skill) => sum + skill.executeCalls, 0);
}

// ---------------------------------------------------------------- 1. happy path

test('1. a known READ_ONLY skill validates, executes and reaches SUCCEEDED', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.echo', input: { text: 'merhaba' } });
  assert.equal(proposal.ok, true);
  assert.equal(proposal.state, 'APPROVED');
  assert.equal(proposal.requiresConfirmation, false);
  assert.equal(proposal.requiredStrength, 'NONE');
  assert.equal(proposal.preview.summary, 'Echo "merhaba".');
  assert.equal(skills.echo.executeCalls, 0, 'preview must not execute the skill');

  const outcome = await router.execute(proposal.actionId);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, 'SUCCEEDED');
  assert.equal(outcome.receipt.status, 'SUCCEEDED');
  assert.equal(outcome.receipt.errorCode, null);
  assert.equal(outcome.receipt.attempts, 1);
  assert.equal(skills.echo.executeCalls, 1);
});

// ---------------------------------------------------------------- 2. unknown skill

test('2. an unknown skill id produces zero execution and is never stored', async () => {
  const { router, skills, registry } = harness();

  const proposal = await router.propose({ skillId: 'whatsapp.send_message', input: { text: 'hi' } });
  assert.equal(proposal.ok, false);
  assert.equal(proposal.errorCode, 'UNKNOWN_SKILL');
  assert.equal(proposal.actionId, null);
  assert.equal(proposal.receipt, null);
  assert.equal(totalExecuteCalls(skills), 0);

  assert.equal(registry.has('whatsapp.send_message'), false);
  assert.throws(() => registry.describe('whatsapp.send_message'), (error) => error.code === 'UNKNOWN_SKILL');

  // An unknown action id cannot be executed into existence either.
  const executed = await router.execute('act_does_not_exist');
  assert.equal(executed.ok, false);
  assert.equal(executed.errorCode, 'ACTION_NOT_FOUND');
  assert.equal(totalExecuteCalls(skills), 0);
});

// ---------------------------------------------------------------- 3. invalid input

test('3. invalid input fails closed with zero execution', async () => {
  const { router, skills } = harness();

  const missing = await router.propose({ skillId: 'test.echo', input: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, 'INVALID_INPUT');
  assert.equal(missing.state, 'FAILED');
  assert.equal(missing.receipt.status, 'FAILED');

  const wrongShape = await router.propose({ skillId: 'test.echo', input: 'merhaba' });
  assert.equal(wrongShape.errorCode, 'INVALID_INPUT');

  const negative = await router.propose({ skillId: 'test.local_counter', input: { amount: -3 } });
  assert.equal(negative.errorCode, 'INVALID_INPUT');

  assert.equal(totalExecuteCalls(skills), 0);

  // A failed proposal is terminal: executing it replays the failure receipt.
  const executed = await router.execute(missing.actionId);
  assert.equal(executed.state, 'FAILED');
  assert.equal(executed.replayed, true);
  assert.equal(skills.echo.executeCalls, 0);
});

// ---------------------------------------------------------------- 4/5. external write

test('4. EXTERNAL_WRITE without confirmation waits and never executes', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  assert.equal(proposal.state, 'WAITING_CONFIRMATION');
  assert.equal(proposal.requiresConfirmation, true);
  assert.equal(proposal.requiredStrength, 'STANDARD');

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.ok, false);
  assert.equal(executed.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(executed.receipt, null);
  assert.equal(skills.externalWrite.executeCalls, 0);
  assert.equal(skills.externalWrite.sent, 0);

  // Still recoverable: the action stays waiting for a real human decision.
  assert.equal(router.getState(proposal.actionId), 'WAITING_CONFIRMATION');
});

test('5. EXTERNAL_WRITE with a correct approval executes exactly once', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });

  const confirmed = router.confirm(proposal.actionId, 'APPROVED', {
    strength: 'STANDARD',
    fingerprint: proposal.requestFingerprint,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.decision, 'APPROVED');
  assert.equal(confirmed.state, 'APPROVED');

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.state, 'SUCCEEDED');
  assert.equal(skills.externalWrite.executeCalls, 1);
  assert.equal(skills.externalWrite.sent, 1);
  assert.equal(executed.receipt.confirmation.required, true);
  assert.equal(executed.receipt.confirmation.decision, 'APPROVED');
  assert.equal(executed.receipt.confirmation.providedStrength, 'STANDARD');
});

// ---------------------------------------------------------------- 6. no cross-action approval

test('6. an approval for action A cannot authorize action B', async () => {
  const { router, skills } = harness();

  const actionA = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  const actionB = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'patron', message: 'toplantidayim' },
  });
  assert.notEqual(actionA.actionId, actionB.actionId);

  router.confirm(actionA.actionId, 'APPROVED', { strength: 'STANDARD' });

  // "evet" belonged to A only; B has no decision of its own.
  const executedB = await router.execute(actionB.actionId);
  assert.equal(executedB.ok, false);
  assert.equal(executedB.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(skills.externalWrite.executeCalls, 0);

  // A itself still works, exactly once.
  const executedA = await router.execute(actionA.actionId);
  assert.equal(executedA.state, 'SUCCEEDED');
  assert.equal(skills.externalWrite.executeCalls, 1);
  assert.equal(skills.externalWrite.lastMessage, 'gunaydin');
});

// ---------------------------------------------------------------- 7. expired approval

test('7. an expired approval fails closed with zero execution', async () => {
  const { router, skills, clock } = harness({ confirmationTtlMs: 60_000, actionTtlMs: 3_600_000 });

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  assert.equal(proposal.confirmationExpiresAt, clock.now() + 60_000);

  router.confirm(proposal.actionId, 'APPROVED', { strength: 'STANDARD' });
  clock.jump(60_001);

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.ok, false);
  assert.equal(executed.state, 'EXPIRED');
  assert.equal(executed.receipt.status, 'EXPIRED');
  assert.equal(executed.receipt.errorCode, 'CONFIRMATION_EXPIRED');
  assert.equal(skills.externalWrite.executeCalls, 0);

  // Expiry is terminal: a late retry cannot resurrect the approval.
  const retried = await router.execute(proposal.actionId);
  assert.equal(retried.state, 'EXPIRED');
  assert.equal(skills.externalWrite.executeCalls, 0);
});

// ---------------------------------------------------------------- 8. deny is terminal

test('8. a denied action never executes, now or later', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });

  const denied = router.confirm(proposal.actionId, 'DENIED');
  assert.equal(denied.decision, 'DENIED');
  assert.equal(denied.state, 'CANCELLED');
  assert.equal(denied.receipt.errorCode, 'CONFIRMATION_DENIED');

  // A later "evet" cannot flip a denial.
  const reversal = router.confirm(proposal.actionId, 'APPROVED', { strength: 'STRONG' });
  assert.equal(reversal.ok, false);
  assert.equal(reversal.errorCode, 'ACTION_TERMINAL');

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.ok, false);
  assert.equal(executed.state, 'CANCELLED');
  assert.equal(skills.externalWrite.executeCalls, 0);
});

// ---------------------------------------------------------------- 9. idempotency

test('9. a duplicate execute replays the receipt and keeps the executor count at 1', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.local_counter', input: { amount: 5 } });
  const first = await router.execute(proposal.actionId);
  const second = await router.execute(proposal.actionId);
  const third = await router.execute(proposal.actionId);

  assert.equal(skills.local.executeCalls, 1);
  assert.equal(skills.local.total, 5, 'the side effect must not be applied twice');
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(third.replayed, true);
  assert.deepEqual(second.receipt, first.receipt);
  assert.deepEqual(third.receipt, first.receipt);
});

test('9b. concurrent duplicate execute calls share a single execution', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.slow', input: { label: 'once' } });
  const first = router.execute(proposal.actionId);
  const second = router.execute(proposal.actionId);

  await flushMicrotasks();
  skills.slow.finish();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(skills.slow.executeCalls, 1);
  assert.equal(a.state, 'SUCCEEDED');
  assert.equal(b.state, 'SUCCEEDED');
  assert.equal(b.replayed, true);
});

test('9c. re-proposing with the same idempotency key returns the original action', async () => {
  const { router, skills } = harness();
  const input = { recipient: 'kardes', message: 'gunaydin' };

  const first = await router.propose({ skillId: 'test.external_write', input, idempotencyKey: 'wa-1' });
  assert.equal(first.replayed, false);
  router.confirm(first.actionId, 'APPROVED', { strength: 'STANDARD' });
  await router.execute(first.actionId);
  assert.equal(skills.externalWrite.executeCalls, 1);

  // A reconnect re-proposes the same intent: same action, no second send.
  const replay = await router.propose({ skillId: 'test.external_write', input, idempotencyKey: 'wa-1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.actionId, first.actionId);
  assert.equal(replay.state, 'SUCCEEDED');

  const executed = await router.execute(replay.actionId);
  assert.equal(executed.replayed, true);
  assert.equal(skills.externalWrite.executeCalls, 1);
  assert.equal(skills.externalWrite.sent, 1);
});

test('9d. the same idempotency key with different arguments is refused', async () => {
  const { router, skills } = harness();

  await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
    idempotencyKey: 'wa-2',
  });
  const conflicting = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'iyi geceler' },
    idempotencyKey: 'wa-2',
  });

  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.errorCode, 'IDEMPOTENCY_CONFLICT');
  assert.equal(conflicting.actionId, null);
  assert.equal(skills.externalWrite.executeCalls, 0);
});

// ---------------------------------------------------------------- 10. destructive

test('10. DESTRUCTIVE requires a strong confirmation', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.destructive', input: { target: 'fake.tmp' } });
  assert.equal(proposal.state, 'WAITING_CONFIRMATION');
  assert.equal(proposal.requiredStrength, 'STRONG');

  const weak = router.confirm(proposal.actionId, 'APPROVED', { strength: 'STANDARD' });
  assert.equal(weak.ok, false);
  assert.equal(weak.errorCode, 'CONFIRMATION_STRENGTH_INSUFFICIENT');
  assert.equal(router.getState(proposal.actionId), 'WAITING_CONFIRMATION');

  const blocked = await router.execute(proposal.actionId);
  assert.equal(blocked.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(skills.destructive.executeCalls, 0);

  const strong = router.confirm(proposal.actionId, 'APPROVED', { strength: 'STRONG' });
  assert.equal(strong.ok, true);

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.state, 'SUCCEEDED');
  assert.equal(skills.destructive.executeCalls, 1);
  assert.equal(executed.receipt.confirmation.requiredStrength, 'STRONG');
  assert.equal(executed.receipt.confirmation.providedStrength, 'STRONG');
});

// ---------------------------------------------------------------- 11. forbidden

test('11. a FORBIDDEN skill is always rejected', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.forbidden', input: {} });
  assert.equal(proposal.ok, false);
  assert.equal(proposal.errorCode, 'RISK_FORBIDDEN');
  assert.equal(proposal.state, 'FAILED');
  assert.equal(proposal.requiresConfirmation, false);
  assert.equal(proposal.preview, null, 'a forbidden skill is not even previewed');

  const confirmed = router.confirm(proposal.actionId, 'APPROVED', { strength: 'STRONG' });
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.errorCode, 'ACTION_TERMINAL');

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.state, 'FAILED');
  assert.equal(executed.receipt.errorCode, 'RISK_FORBIDDEN');
  assert.equal(skills.forbidden.executeCalls, 0);
  assert.equal(skills.forbidden.previewCalls, 0);
});

// ---------------------------------------------------------------- 12. cancellation

test('12. a cancelled action can never execute', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.local_counter', input: { amount: 2 } });
  const cancelled = await router.cancel(proposal.actionId);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, 'CANCELLED');
  assert.equal(cancelled.receipt.status, 'CANCELLED');

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.state, 'CANCELLED');
  assert.equal(skills.local.executeCalls, 0);
  assert.equal(skills.local.total, 0);
});

test('12b. cancelling a running skill is deterministic and never reports fake success', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.slow', input: { label: 'iptal' } });
  const running = router.execute(proposal.actionId);
  await flushMicrotasks();
  assert.equal(router.getState(proposal.actionId), 'RUNNING');

  const cancelled = await router.cancel(proposal.actionId);
  assert.equal(cancelled.state, 'CANCELLED');
  assert.equal(skills.slow.cancelCalls, 1);

  const outcome = await running;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.state, 'CANCELLED');
  assert.equal(outcome.receipt.status, 'CANCELLED');
  assert.equal(outcome.receipt.errorCode, 'ACTION_CANCELLED');
  assert.equal(skills.slow.completedNormally, 0);
});

test('12c. a terminal action never returns to RUNNING', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.echo', input: { text: 'bitti' } });
  await router.execute(proposal.actionId);

  const lateCancel = await router.cancel(proposal.actionId);
  assert.equal(lateCancel.ok, false);
  assert.equal(lateCancel.errorCode, 'ACTION_TERMINAL');
  assert.equal(lateCancel.state, 'SUCCEEDED', 'a completed action is never un-done');
  assert.equal(router.getState(proposal.actionId), 'SUCCEEDED');
  assert.equal(skills.echo.executeCalls, 1);
});

// ---------------------------------------------------------------- 13. state machine

test('13. invalid state transitions are rejected centrally', () => {
  assert.throws(() => assertTransition('SUCCEEDED', 'RUNNING'), (error) => error.code === 'INVALID_TRANSITION');
  assert.throws(() => assertTransition('CANCELLED', 'RUNNING'), (error) => error.code === 'INVALID_TRANSITION');
  assert.throws(() => assertTransition('FAILED', 'APPROVED'), (error) => error.code === 'INVALID_TRANSITION');
  assert.throws(() => assertTransition('EXPIRED', 'RUNNING'), (error) => error.code === 'INVALID_TRANSITION');
  assert.throws(() => assertTransition('PROPOSED', 'RUNNING'), (error) => error.code === 'INVALID_TRANSITION');
  assert.throws(() => assertTransition('WAITING_CONFIRMATION', 'RUNNING'), (error) => error.code === 'INVALID_TRANSITION');
  assert.throws(() => assertTransition('VALIDATED', 'RUNNING'), (error) => error.code === 'INVALID_TRANSITION');

  assert.equal(canTransition('PROPOSED', 'VALIDATED'), true);
  assert.equal(canTransition('VALIDATED', 'WAITING_CONFIRMATION'), true);
  assert.equal(canTransition('VALIDATED', 'APPROVED'), true);
  assert.equal(canTransition('WAITING_CONFIRMATION', 'APPROVED'), true);
  assert.equal(canTransition('APPROVED', 'RUNNING'), true);
  assert.equal(canTransition('RUNNING', 'SUCCEEDED'), true);
  assert.equal(canTransition('RUNNING', 'EXPIRED'), false, 'a running action is never silently expired');

  for (const state of ['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']) {
    assert.equal(isTerminal(state), true);
    for (const target of ACTION_STATES) {
      assert.equal(canTransition(state, target), false);
    }
  }

  // A rejected transition leaves the record untouched.
  const record = { state: 'SUCCEEDED', updatedAt: 1 };
  assert.throws(() => applyTransition(record, 'RUNNING', 2), (error) => error.code === 'INVALID_TRANSITION');
  assert.equal(record.state, 'SUCCEEDED');
  assert.equal(record.updatedAt, 1);
});

// ---------------------------------------------------------------- 14. changed arguments

test('14. changing the request arguments invalidates the old confirmation', async () => {
  const { router, skills } = harness();

  const original = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  router.confirm(original.actionId, 'APPROVED', {
    strength: 'STANDARD',
    fingerprint: original.requestFingerprint,
  });

  // "mesaji degistir": a new preview means a new action and a new decision.
  const edited = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'iyi geceler' },
  });
  assert.notEqual(edited.requestFingerprint, original.requestFingerprint);
  assert.equal(edited.state, 'WAITING_CONFIRMATION');

  const staleApproval = router.confirm(edited.actionId, 'APPROVED', {
    strength: 'STANDARD',
    fingerprint: original.requestFingerprint,
  });
  assert.equal(staleApproval.ok, false);
  assert.equal(staleApproval.errorCode, 'CONFIRMATION_MISMATCH');
  assert.equal(router.getState(edited.actionId), 'WAITING_CONFIRMATION');

  const executed = await router.execute(edited.actionId);
  assert.equal(executed.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(skills.externalWrite.executeCalls, 0);
});

test('14b. approved arguments are frozen against later mutation', async () => {
  const { router, skills } = harness();

  const input = { recipient: 'kardes', message: 'gunaydin' };
  const proposal = await router.propose({ skillId: 'test.external_write', input });
  router.confirm(proposal.actionId, 'APPROVED', { strength: 'STANDARD' });

  // Mutating the caller's object must not change what was approved.
  input.message = 'para gonder';
  input.recipient = 'yabanci';

  await router.execute(proposal.actionId);
  assert.equal(skills.externalWrite.lastMessage, 'gunaydin');
  assert.equal(skills.externalWrite.executeCalls, 1);
});

// ---------------------------------------------------------------- 15. timeout

test('15. an execution timeout produces a bounded FAILED result', async () => {
  const { router, skills, clock } = harness({ defaultTimeoutMs: 5_000 });

  const proposal = await router.propose({ skillId: 'test.slow', input: { label: 'timeout' } });
  const running = router.execute(proposal.actionId);
  await flushMicrotasks();

  await clock.advanceAsync(5_000);
  const outcome = await running;

  assert.equal(outcome.ok, false);
  assert.equal(outcome.state, 'FAILED');
  assert.equal(outcome.receipt.status, 'FAILED');
  assert.equal(outcome.receipt.errorCode, 'EXECUTION_TIMEOUT');
  assert.equal(outcome.receipt.durationMs, 5_000);
  assert.equal(skills.slow.completedNormally, 0);

  // Terminal after the deadline: a late retry cannot restart it.
  const retried = await router.execute(proposal.actionId);
  assert.equal(retried.state, 'FAILED');
  assert.equal(skills.slow.executeCalls, 1);
});

test('15b. a skill execution budget is clamped by the runtime maximum', () => {
  const clock = new FakeClock();
  const runtime = new SkillRuntime({ scheduler: clock, defaultTimeoutMs: 30_000, maxTimeoutMs: 60_000 });

  assert.equal(runtime.resolveTimeout({ timeoutMs: null }), 30_000);
  assert.equal(runtime.resolveTimeout({ timeoutMs: 10_000 }), 10_000);
  assert.equal(runtime.resolveTimeout({ timeoutMs: 900_000 }), 60_000);
});

test('15c. an expired action fails closed without executing', async () => {
  const { router, skills, clock } = harness({ actionTtlMs: 60_000 });

  const proposal = await router.propose({ skillId: 'test.echo', input: { text: 'gec kaldi' } });
  assert.equal(proposal.state, 'APPROVED');

  clock.jump(60_001);
  const executed = await router.execute(proposal.actionId);

  assert.equal(executed.state, 'EXPIRED');
  assert.equal(executed.receipt.errorCode, 'ACTION_EXPIRED');
  assert.equal(skills.echo.executeCalls, 0);
});

test('15d. sweepExpired expires elapsed actions without touching terminal ones', async () => {
  const { router, clock } = harness({ actionTtlMs: 60_000 });

  const done = await router.propose({ skillId: 'test.echo', input: { text: 'bitti' } });
  await router.execute(done.actionId);
  const pending = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });

  clock.jump(60_001);
  assert.equal(router.sweepExpired(), 1);
  assert.equal(router.getState(pending.actionId), 'EXPIRED');
  assert.equal(router.getState(done.actionId), 'SUCCEEDED');
});

// ---------------------------------------------------------------- 16. receipt privacy

test('16. a receipt carries no sensitive skill payload', async () => {
  const { router } = harness();

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardesim-gizli-kisi', message: SENSITIVE_TEST_PAYLOAD },
  });
  // The preview does show it, so the receipt exclusion below is not vacuous.
  assert.ok(proposal.preview.summary.includes(SENSITIVE_TEST_PAYLOAD));

  router.confirm(proposal.actionId, 'APPROVED', { strength: 'STANDARD' });
  const executed = await router.execute(proposal.actionId);

  const serialized = JSON.stringify(executed.receipt);
  assert.ok(!serialized.includes(SENSITIVE_TEST_PAYLOAD), 'the message body must not reach the receipt');
  assert.ok(!serialized.includes('kardesim-gizli-kisi'), 'the recipient must not reach the receipt');
  assert.ok(!serialized.includes('summary'), 'the preview text must not reach the receipt');

  assert.deepEqual(Object.keys(executed.receipt).sort(), [
    'actionId',
    'attempts',
    'completedAt',
    'confirmation',
    'createdAt',
    'durationMs',
    'errorCode',
    'errorMessage',
    'idempotencyKey',
    'requestFingerprint',
    'risk',
    'skillId',
    'skillVersion',
    'startedAt',
    'state',
    'status',
  ]);
});

test('16b. a skill failure message never reaches the receipt', async () => {
  const registry = new SkillRegistry();
  const clock = new FakeClock();
  registry.register({
    id: 'test.leaky_failure',
    version: '1.0.0',
    risk: 'LOCAL_ACTION',
    capabilities: ['test.leak'],
    validate: () => ({ ok: true, value: {} }),
    preview: async () => ({ summary: 'Leaky failure.', risk: 'LOCAL_ACTION' }),
    execute: async () => {
      throw new Error(`failed while sending ${SENSITIVE_TEST_PAYLOAD}`);
    },
  });
  const router = new ActionRouter({ registry, scheduler: clock });

  const proposal = await router.propose({ skillId: 'test.leaky_failure', input: {} });
  const executed = await router.execute(proposal.actionId);

  assert.equal(executed.state, 'FAILED');
  assert.equal(executed.receipt.errorCode, 'SKILL_FAILED');
  assert.ok(!JSON.stringify(executed.receipt).includes(SENSITIVE_TEST_PAYLOAD));
});

// ---------------------------------------------------------------- 17. registry

test('17. the registry rejects duplicate skill ids', () => {
  const registry = new SkillRegistry();
  registry.register(new ReadOnlyEchoSkill());

  assert.throws(
    () => registry.register(new ReadOnlyEchoSkill()),
    (error) => error.code === 'DUPLICATE_SKILL_ID',
  );
  assert.equal(registry.size, 1);
});

test('17b. the registry rejects skills that break the contract', () => {
  const registry = new SkillRegistry();
  const base = {
    id: 'test.broken',
    version: '1.0.0',
    risk: 'READ_ONLY',
    capabilities: ['x'],
    validate: () => ({ ok: true, value: {} }),
    preview: async () => ({ summary: 'x', risk: 'READ_ONLY' }),
    execute: async () => ({ status: 'SUCCEEDED' }),
  };

  const cases = [
    { ...base, id: '   ' },
    { ...base, version: '' },
    { ...base, risk: 'SUPER_USER' },
    { ...base, capabilities: 'not-an-array' },
    { ...base, execute: 'rm -rf' },
    { ...base, timeoutMs: -1 },
    { ...base, confirmationStrength: 'ABSOLUTE' },
  ];
  for (const broken of cases) {
    assert.throws(() => registry.register(broken), (error) => error.code === 'SKILL_CONTRACT_VIOLATION');
  }
  assert.equal(registry.size, 0);
});

test('17c. skill identity is immutable after registration', async () => {
  const registry = new SkillRegistry();
  const clock = new FakeClock();
  const mutable = {
    id: 'test.mutable',
    version: '1.0.0',
    risk: 'EXTERNAL_WRITE',
    capabilities: ['test.mutable'],
    executeCalls: 0,
    validate: () => ({ ok: true, value: {} }),
    preview: async () => ({ summary: 'Mutable.', risk: 'EXTERNAL_WRITE' }),
    execute: async function execute() {
      this.executeCalls += 1;
      return { status: 'SUCCEEDED' };
    },
  };
  registry.register(mutable);

  // A skill that downgrades its own risk after registration changes nothing.
  mutable.risk = 'READ_ONLY';
  mutable.id = 'test.something_else';
  mutable.capabilities.push('test.escalated');

  const descriptor = registry.describe('test.mutable');
  assert.equal(descriptor.risk, 'EXTERNAL_WRITE');
  assert.equal(descriptor.id, 'test.mutable');
  assert.deepEqual(descriptor.capabilities, ['test.mutable']);
  assert.equal(Object.isFrozen(descriptor), true);

  const router = new ActionRouter({ registry, scheduler: clock });
  const proposal = await router.propose({ skillId: 'test.mutable', input: {} });
  assert.equal(proposal.state, 'WAITING_CONFIRMATION');
  assert.equal(mutable.executeCalls, 0);
});

test('17d. listCapabilities reports every registered skill', () => {
  const { router, registry } = harness();
  const capabilities = router.listCapabilities();

  assert.equal(capabilities.length, registry.size);
  const external = capabilities.find((entry) => entry.skillId === 'test.external_write');
  assert.deepEqual(external, {
    skillId: 'test.external_write',
    version: '1.0.0',
    risk: 'EXTERNAL_WRITE',
    capabilities: ['test.external'],
  });
  for (const entry of capabilities) {
    assert.ok(RISK_LEVELS.includes(entry.risk));
  }
});

// ---------------------------------------------------------------- 18. no code-execution escape

function collectFiles(dir, extension) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectFiles(full, extension));
    } else if (entry.name.endsWith(extension)) {
      found.push(full);
    }
  }
  return found;
}

test('18. the Action Runtime exposes no shell or dynamic code-evaluation entry', () => {
  const sourceDir = path.join(__dirname, '..', 'electron', 'actions');
  const compiledDir = path.join(__dirname, '..', 'dist-electron', 'electron', 'actions');
  const files = [...collectFiles(sourceDir, '.ts'), ...collectFiles(compiledDir, '.js')];
  assert.ok(files.length >= 24, 'both the source and the compiled Action Engine must be scanned');

  const forbidden = [
    { label: 'dynamic code evaluation', pattern: /\beval\s*\(/ },
    { label: 'Function constructor', pattern: /\bnew\s+Function\s*\(/ },
    { label: 'child process module', pattern: /child_process/ },
    { label: 'shell execution', pattern: /\bexec(?:Sync|File|FileSync)?\s*\(/ },
    { label: 'process spawning', pattern: /\bspawn(?:Sync)?\s*\(/ },
    { label: 'vm module', pattern: /\bvm\b\s*\./ },
    { label: 'dynamic import', pattern: /[^.\w]import\s*\(/ },
    { label: 'non-literal require', pattern: /(?<![.\w])require\s*\(\s*[^'"]/ },
    { label: 'worker threads', pattern: /worker_threads/ },
    { label: 'new Worker', pattern: /\bnew\s+Worker\s*\(/ },
  ];

  for (const file of files) {
    const contents = fs.readFileSync(file, 'utf8');
    for (const { label, pattern } of forbidden) {
      assert.ok(!pattern.test(contents), `${label} found in ${path.relative(process.cwd(), file)}`);
    }
  }
});

test('18b. the Action Engine imports no filesystem, network, memory or provider module', () => {
  const sourceDir = path.join(__dirname, '..', 'electron', 'actions');
  const files = collectFiles(sourceDir, '.ts');

  const allowedExternal = new Set(['node:crypto']);
  const imported = new Set();
  for (const file of files) {
    const contents = fs.readFileSync(file, 'utf8');
    for (const match of contents.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      imported.add(match[1]);
    }
  }
  assert.ok(imported.size > 0, 'the Action Engine module graph must be readable');

  for (const specifier of imported) {
    if (specifier.startsWith('./') || specifier.startsWith('../actionTypes') || specifier.startsWith('../action')) {
      continue;
    }
    assert.ok(
      allowedExternal.has(specifier),
      `the Action Engine must not import "${specifier}"`,
    );
  }

  // It must never reach Memory 2.0, the Strong Brain or a provider SDK.
  for (const specifier of imported) {
    assert.ok(!/memory|brain|genai|geminiLive|node:fs|node:net|node:http|child_process/i.test(specifier),
      `forbidden Action Engine import "${specifier}"`);
  }
});

test('18c. a skill cannot be executed outside an authorized RUNNING action', async () => {
  const clock = new FakeClock();
  const runtime = new SkillRuntime({ scheduler: clock });
  const skills = createFakeSkills();
  const context = {
    actionId: 'act_fake',
    skillId: 'test.local_counter',
    idempotencyKey: 'k',
    attempt: 1,
    signal: new AbortController().signal,
    deadlineAt: clock.now() + 1_000,
    now: () => clock.now(),
  };

  for (const state of ['PROPOSED', 'VALIDATED', 'WAITING_CONFIRMATION', 'APPROVED', 'SUCCEEDED']) {
    await assert.rejects(
      () => runtime.run({ skill: skills.local, input: { amount: 1 }, context, state, timeoutMs: 1_000 }),
      (error) => error.code === 'INVALID_TRANSITION',
    );
  }
  assert.equal(skills.local.executeCalls, 0);
});

// ---------------------------------------------------------------- policy

test('19. LOCAL_ACTION runs without confirmation by default', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.local_counter', input: { amount: 3 } });
  assert.equal(proposal.requiresConfirmation, false);
  assert.equal(proposal.state, 'APPROVED');

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.state, 'SUCCEEDED');
  assert.equal(skills.local.total, 3);
  assert.equal(executed.receipt.confirmation.required, false);
});

test('20. a skill can force confirmation for a LOCAL_ACTION', async () => {
  const { router, skills } = harness();

  const proposal = await router.propose({ skillId: 'test.local_forced', input: { amount: 1 } });
  assert.equal(proposal.requiresConfirmation, true);
  assert.equal(proposal.requiredStrength, 'STANDARD');
  assert.equal(proposal.state, 'WAITING_CONFIRMATION');

  const blocked = await router.execute(proposal.actionId);
  assert.equal(blocked.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(skills.localForced.executeCalls, 0);

  router.confirm(proposal.actionId, 'APPROVED', { strength: 'STANDARD' });
  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.state, 'SUCCEEDED');
  assert.equal(skills.localForced.executeCalls, 1);
});

test('20b. the permission policy is deterministic per risk class', () => {
  const policy = new PermissionPolicy();
  const base = { id: 'x', version: '1', capabilities: [], requiresConfirmation: false, confirmationStrength: null, timeoutMs: null, supportsCancel: false };

  assert.deepEqual(
    { ...policy.decide({ ...base, risk: 'READ_ONLY' }) },
    { allowed: true, requiresConfirmation: false, requiredStrength: 'NONE', reason: 'Risk class READ_ONLY executes without confirmation.', reasonCode: null },
  );
  assert.equal(policy.decide({ ...base, risk: 'LOCAL_ACTION' }).requiresConfirmation, false);
  assert.equal(policy.decide({ ...base, risk: 'EXTERNAL_WRITE' }).requiredStrength, 'STANDARD');
  assert.equal(policy.decide({ ...base, risk: 'DESTRUCTIVE' }).requiredStrength, 'STRONG');
  assert.equal(policy.decide({ ...base, risk: 'FORBIDDEN' }).allowed, false);
  assert.equal(policy.decide({ ...base, risk: 'FORBIDDEN' }).reasonCode, 'RISK_FORBIDDEN');

  // A skill may escalate but never lower what its risk class demands.
  assert.equal(
    policy.decide({ ...base, risk: 'EXTERNAL_WRITE', confirmationStrength: 'STRONG' }).requiredStrength,
    'STRONG',
  );
  assert.equal(
    policy.decide({ ...base, risk: 'DESTRUCTIVE', confirmationStrength: 'NONE' }).requiredStrength,
    'STRONG',
  );
  assert.equal(
    policy.decide({ ...base, risk: 'DESTRUCTIVE', requiresConfirmation: false }).requiresConfirmation,
    true,
  );

  // A deployment-level policy can force confirmation by capability.
  const strict = new PermissionPolicy({ forceConfirmationCapabilities: ['window.close_all'] });
  assert.equal(
    strict.decide({ ...base, risk: 'LOCAL_ACTION', capabilities: ['window.close_all'] }).requiredStrength,
    'STANDARD',
  );
  assert.equal(strict.decide({ ...base, risk: 'LOCAL_ACTION', capabilities: ['window.minimize'] }).requiresConfirmation, false);
});

// ---------------------------------------------------------------- confirmation store

test('21. an approval is single-use and action-scoped', () => {
  const clock = new FakeClock();
  const store = new ConfirmationStore({ now: () => clock.now(), ttlMs: 10_000 });

  store.open('act_a', 'fp-a', 'STANDARD');
  store.decide('act_a', { decision: 'APPROVED', providedStrength: 'STANDARD', fingerprint: 'fp-a' });

  const consumed = store.consume('act_a', 'fp-a');
  assert.equal(consumed.decision, 'APPROVED');
  assert.equal(consumed.consumedAt, clock.now());

  assert.throws(() => store.consume('act_a', 'fp-a'), (error) => error.code === 'CONFIRMATION_ALREADY_USED');
  assert.throws(() => store.consume('act_b', 'fp-a'), (error) => error.code === 'CONFIRMATION_MISSING');

  // There is no store-wide "last yes".
  store.open('act_b', 'fp-b', 'STANDARD');
  assert.throws(() => store.consume('act_b', 'fp-b'), (error) => error.code === 'CONFIRMATION_MISSING');
});

test('21b. the confirmation store fails closed on mismatch, expiry and denial', () => {
  const clock = new FakeClock();
  const store = new ConfirmationStore({ now: () => clock.now(), ttlMs: 10_000 });

  store.open('act_mismatch', 'fp-1', 'STANDARD');
  assert.throws(
    () => store.decide('act_mismatch', { decision: 'APPROVED', providedStrength: 'STANDARD', fingerprint: 'fp-2' }),
    (error) => error.code === 'CONFIRMATION_MISMATCH',
  );
  store.decide('act_mismatch', { decision: 'APPROVED', providedStrength: 'STANDARD' });
  assert.throws(() => store.consume('act_mismatch', 'fp-2'), (error) => error.code === 'CONFIRMATION_MISMATCH');

  store.open('act_expired', 'fp-3', 'STANDARD');
  store.decide('act_expired', { decision: 'APPROVED', providedStrength: 'STANDARD' });
  clock.jump(10_001);
  assert.throws(() => store.consume('act_expired', 'fp-3'), (error) => error.code === 'CONFIRMATION_EXPIRED');

  const later = new ConfirmationStore({ now: () => clock.now(), ttlMs: 10_000 });
  later.open('act_denied', 'fp-4', 'STANDARD');
  later.decide('act_denied', { decision: 'DENIED' });
  assert.throws(
    () => later.decide('act_denied', { decision: 'APPROVED', providedStrength: 'STRONG' }),
    (error) => error.code === 'CONFIRMATION_DENIED',
  );
  assert.throws(() => later.consume('act_denied', 'fp-4'), (error) => error.code === 'CONFIRMATION_DENIED');

  assert.throws(
    () => later.decide('act_never_opened', { decision: 'APPROVED' }),
    (error) => error.code === 'CONFIRMATION_NOT_OPEN',
  );
});

// ---------------------------------------------------------------- fingerprint

test('22. the request fingerprint is stable and argument-sensitive', () => {
  assert.equal(
    canonicalize({ b: 1, a: [2, { d: 4, c: 3 }] }),
    canonicalize({ a: [2, { c: 3, d: 4 }], b: 1 }),
  );
  assert.notEqual(canonicalize({ a: 1 }), canonicalize({ a: '1' }));

  const same = requestFingerprint('test.external_write', '1.0.0', { recipient: 'a', message: 'm' });
  const reordered = requestFingerprint('test.external_write', '1.0.0', { message: 'm', recipient: 'a' });
  const changedArgs = requestFingerprint('test.external_write', '1.0.0', { recipient: 'a', message: 'm2' });
  const changedVersion = requestFingerprint('test.external_write', '2.0.0', { recipient: 'a', message: 'm' });
  const changedSkill = requestFingerprint('test.other', '1.0.0', { recipient: 'a', message: 'm' });

  assert.equal(same, reordered);
  assert.notEqual(same, changedArgs);
  assert.notEqual(same, changedVersion);
  assert.notEqual(same, changedSkill);
  assert.match(same, /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------- store

test('23. the action store is ephemeral and enforces unique identity', () => {
  const store = new InMemoryActionStore();
  const record = { actionId: 'act_1', idempotencyKey: 'k1', state: 'PROPOSED' };

  store.create(record);
  assert.equal(store.size, 1);
  assert.equal(store.get('act_1'), record);
  assert.equal(store.findByIdempotencyKey('k1'), record);
  assert.equal(store.get('act_missing'), null);
  assert.throws(() => store.requireRecord('act_missing'), (error) => error.code === 'ACTION_NOT_FOUND');
  assert.throws(
    () => store.create({ actionId: 'act_2', idempotencyKey: 'k1', state: 'PROPOSED' }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT',
  );

  store.delete('act_1');
  assert.equal(store.size, 0);
  assert.equal(store.findByIdempotencyKey('k1'), null);
});

test('24. every action carries an idempotency key even when the caller omits one', async () => {
  const { router } = harness();

  const proposal = await router.propose({ skillId: 'test.echo', input: { text: 'anahtar' } });
  assert.equal(typeof proposal.idempotencyKey, 'string');
  assert.ok(proposal.idempotencyKey.length > 0);
  assert.equal(proposal.idempotencyKey, `act:${proposal.actionId}`);

  const executed = await router.execute(proposal.actionId);
  assert.equal(executed.receipt.idempotencyKey, proposal.idempotencyKey);
  assert.equal(executed.receipt.requestFingerprint, proposal.requestFingerprint);
});

// ---------------------------------------------------------------- facade

test('25. the narrow ActionRuntime seam exposes only proposal-level authority', async () => {
  const { runtime, skills } = harness();

  assert.deepEqual(
    Object.keys(runtime).sort(),
    ['cancel', 'confirm', 'execute', 'getReceipt', 'getState', 'listCapabilities', 'propose'],
  );
  assert.equal(Object.isFrozen(runtime), true);

  const proposal = await runtime.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
    origin: { kind: 'model', reference: 'fc_1' },
  });
  assert.equal(proposal.state, 'WAITING_CONFIRMATION');
  assert.equal(await runtime.execute(proposal.actionId).then((r) => r.errorCode), 'CONFIRMATION_MISSING');

  runtime.confirm(proposal.actionId, 'APPROVED', { strength: 'STANDARD' });
  const executed = await runtime.execute(proposal.actionId);
  assert.equal(executed.state, 'SUCCEEDED');
  assert.equal(runtime.getState(proposal.actionId), 'SUCCEEDED');
  assert.equal(runtime.getReceipt(proposal.actionId).status, 'SUCCEEDED');
  assert.equal(skills.externalWrite.executeCalls, 1);
});

// ---------------------------------------------------------------- 26. running actions during sweep

test('26. sweepExpired leaves RUNNING actions untouched and does not throw', async () => {
  const { router, clock, skills } = harness({ actionTtlMs: 1_000 });

  const proposal = await router.propose({ skillId: 'test.slow', input: { label: 'running' } });
  const execPromise = router.execute(proposal.actionId);
  await flushMicrotasks();

  clock.jump(2_000);
  assert.equal(router.sweepExpired(), 0);
  assert.equal(router.getState(proposal.actionId), 'RUNNING');

  skills.slow.finish();
  const outcome = await execPromise;
  assert.equal(outcome.state, 'SUCCEEDED');
});

// ---------------------------------------------------------------- 27. propose replay on SUCCEEDED

test('27. re-proposing a SUCCEEDED action returns ok: true with the existing receipt', async () => {
  const { router } = harness();

  const first = await router.propose({ skillId: 'test.local_counter', input: { amount: 2 }, idempotencyKey: 'k-succ' });
  assert.equal(first.ok, true);
  await router.execute(first.actionId);

  const replay = await router.propose({ skillId: 'test.local_counter', input: { amount: 2 }, idempotencyKey: 'k-succ' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.state, 'SUCCEEDED');
  assert.equal(replay.errorCode, null);
  assert.ok(replay.receipt);
  assert.equal(replay.receipt.status, 'SUCCEEDED');
});

// ---------------------------------------------------------------- 28. propose replay on expired

test('28. re-proposing an elapsed action returns ok: false with ACTION_EXPIRED', async () => {
  const { router, clock } = harness({ actionTtlMs: 1_000 });

  await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
    idempotencyKey: 'k-exp',
  });
  clock.jump(2_000);

  const replay = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
    idempotencyKey: 'k-exp',
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.state, 'EXPIRED');
  assert.equal(replay.errorCode, 'ACTION_EXPIRED');
  assert.equal(replay.replayed, true);
});

// ---------------------------------------------------------------- 29. lazy expiration in getState/getReceipt

test('29. getState and getReceipt lazily expire an elapsed action', async () => {
  const { router, clock } = harness({ actionTtlMs: 1_000 });

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  assert.equal(router.getState(proposal.actionId), 'WAITING_CONFIRMATION');
  assert.equal(router.getReceipt(proposal.actionId), null);

  clock.jump(1_500);
  assert.equal(router.getState(proposal.actionId), 'EXPIRED');
  const receipt = router.getReceipt(proposal.actionId);
  assert.ok(receipt);
  assert.equal(receipt.status, 'EXPIRED');
  assert.equal(receipt.errorCode, 'ACTION_EXPIRED');
});

// ---------------------------------------------------------------- 30. cancel on elapsed action

test('30. cancel on an action whose TTL has elapsed returns ACTION_EXPIRED', async () => {
  const { router, clock } = harness({ actionTtlMs: 1_000 });

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  clock.jump(1_500);

  const cancelled = await router.cancel(proposal.actionId);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.errorCode, 'ACTION_EXPIRED');
  assert.equal(cancelled.state, 'EXPIRED');
});

// ---------------------------------------------------------------- 31. confirm after confirmation TTL and sweepExpired

test('31. confirm reliably reports CONFIRMATION_EXPIRED even after sweepExpired', async () => {
  const { router, clock } = harness({ confirmationTtlMs: 1_000, actionTtlMs: 10_000 });

  const proposal = await router.propose({
    skillId: 'test.external_write',
    input: { recipient: 'kardes', message: 'gunaydin' },
  });
  clock.jump(2_000);
  router.sweepExpired();

  const confirmed = router.confirm(proposal.actionId, 'APPROVED');
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.errorCode, 'CONFIRMATION_EXPIRED');
});
