const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createActionRuntime,
  createDemoSkills,
  demoSkillList,
  parseConfirmationIntent,
} = require('../dist-electron/electron/actions/index.js');

const {
  ACTION_TOOLS,
} = require('../dist-electron/electron/actionTools.js');

const {
  FakeClock,
  createFakeSkills,
  fakeSkillList,
} = require('../dist-electron/electron/actions/testing/index.js');

const {
  GeminiLiveService,
} = require('../dist-electron/electron/geminiLiveService.js');

function createMockMemoryManager() {
  return {
    vaultPath: '',
    buildHotMemoryContext: () => '',
    buildContext: () => '',
    getStats: () => ({ totalCount: 0, status: 'READY', lastMemoryIds: [] }),
    resetProjectContext: () => {},
    observeProjectContext: () => {},
    enqueueAutomaticTurn: () => false,
  };
}

function createMockSession() {
  const sentToolResponses = [];
  const realtimeInputs = [];
  let closed = false;
  return {
    sentToolResponses,
    realtimeInputs,
    get closed() { return closed; },
    sendToolResponse(res) {
      sentToolResponses.push(res);
    },
    sendRealtimeInput(input) {
      realtimeInputs.push(input);
    },
    close() {
      closed = true;
    },
  };
}

function createLiveHarness(options = {}) {
  const clock = options.clock ?? new FakeClock();
  const demoSkills = options.demoSkills ?? createDemoSkills();
  const fakeSkills = options.fakeSkills ?? createFakeSkills();
  const skills = [...demoSkillList(demoSkills), ...fakeSkillList(fakeSkills)];

  const actionBundle = createActionRuntime({
    scheduler: clock,
    skills,
    confirmationTtlMs: options.confirmationTtlMs ?? 60_000,
    actionTtlMs: options.actionTtlMs ?? 600_000,
  });

  const hudEvents = [];
  const statusEvents = [];
  const errorEvents = [];

  const mockMemory = createMockMemoryManager();
  const service = new GeminiLiveService(
    '',
    {
      onStatus: (st) => statusEvents.push(st),
      onAudio: () => {},
      onClearAudio: () => {},
      onTranscript: () => {},
      onError: (err) => errorEvents.push(err),
      onActionHud: (hud) => hudEvents.push(hud),
    },
    mockMemory,
    {
      actionRuntime: actionBundle.runtime,
      allowShortWatchdogForTests: true,
      responseWatchdogMs: 100,
    },
  );

  const session = createMockSession();
  service.session = session;

  return {
    clock,
    demoSkills,
    fakeSkills,
    actionBundle,
    service,
    session,
    hudEvents,
    statusEvents,
    errorEvents,
  };
}

// ---------------------------------------------------------------- 1. READ_ONLY
test('1. Live proposal of READ_ONLY fake skill executes safely and immediately', async () => {
  const { service, session, demoSkills, hudEvents } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_read_1',
        name: 'action_propose',
        args: { skill_id: 'demo.read', arguments: {} },
      }],
    },
  });

  await service.pendingActionProposalPromise;

  assert.equal(demoSkills.read.readCount, 1, 'READ_ONLY skill must execute without confirmation');
  assert.equal(service.pendingAction, null, 'no pending confirmation should be held');
  assert.equal(session.sentToolResponses.length, 1);

  const res = session.sentToolResponses[0].functionResponses[0];
  assert.equal(res.name, 'action_propose');
  assert.equal(res.response.output.confirmationRequired, false);
  assert.equal(res.response.output.success, true);
  assert.equal(res.response.output.status, 'SUCCEEDED');

  const states = hudEvents.map((h) => h?.state);
  assert.ok(states.includes('RUNNING'));
  assert.ok(states.includes('SUCCESS'));
});

// ---------------------------------------------------------------- 2. EXTERNAL_WRITE
test('2. Live proposal of EXTERNAL_WRITE fake skill waits for confirmation with zero execution', async () => {
  const { service, session, demoSkills, hudEvents } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_write_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Demo mesajı', recipient: 'Ali' } },
      }],
    },
  });

  await service.pendingActionProposalPromise;

  assert.equal(demoSkills.externalWrite.sentCounter, 0, 'EXTERNAL_WRITE must NOT execute before confirmation');
  assert.ok(service.pendingAction !== null, 'pendingAction must be set');
  assert.equal(service.pendingAction.skillId, 'demo.external-write');
  assert.equal(service.pendingAction.preview, 'Demo mesajını göndermeye hazırım.');

  assert.equal(session.sentToolResponses.length, 1);
  const res = session.sentToolResponses[0].functionResponses[0];
  assert.equal(res.response.output.confirmationRequired, true);
  assert.equal(res.response.output.status, 'WAITING_CONFIRMATION');
  assert.equal(res.response.output.preview, 'Demo mesajını göndermeye hazırım.');

  const latestHud = hudEvents.at(-1);
  assert.equal(latestHud.state, 'WAITING_CONFIRMATION');
  assert.equal(latestHud.confirmationRequired, true);
  assert.equal(latestHud.preview, 'Demo mesajını göndermeye hazırım.');
});

// ---------------------------------------------------------------- 3. "evet" approval
test('3. "evet" with correct pending action approves and executes exactly once', async () => {
  const { service, demoSkills, hudEvents } = createLiveHarness();

  // Propose external write
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_write_2',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Merhaba', recipient: 'Kardeşim' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.equal(demoSkills.externalWrite.sentCounter, 0);

  // User says "Evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });

  await service.pendingActionExecutionPromise;

  assert.equal(demoSkills.externalWrite.sentCounter, 1, 'Action must execute exactly once');
  assert.equal(demoSkills.externalWrite.lastMessage, 'Merhaba');
  assert.equal(service.pendingAction, null, 'pendingAction must be cleared after execution');

  const states = hudEvents.map((h) => h?.state);
  assert.ok(states.includes('APPROVED'));
  assert.ok(states.includes('RUNNING'));
  assert.ok(states.includes('SUCCESS'));
});

// ---------------------------------------------------------------- 4. duplicate "evet"
test('4. duplicate "evet" causes no duplicate execution', async () => {
  const { service, demoSkills } = createLiveHarness();

  // Propose
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_dup_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Tek sefer' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  // First "Evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });
  await service.pendingActionExecutionPromise;
  assert.equal(demoSkills.externalWrite.sentCounter, 1);

  // Duplicate "Evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });

  assert.equal(demoSkills.externalWrite.sentCounter, 1, 'Counter must stay 1; no duplicate side effect');
});

// ---------------------------------------------------------------- 5. "evet" with no pending action
test('5. "evet" with no pending action produces zero action mutation', () => {
  const { service, demoSkills, hudEvents } = createLiveHarness();

  assert.equal(service.pendingAction, null);
  const beforeSent = demoSkills.externalWrite.sentCounter;

  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });

  assert.equal(demoSkills.externalWrite.sentCounter, beforeSent, 'No action should be mutated');
  assert.equal(hudEvents.length, 0, 'No HUD event should be emitted');
});

// ---------------------------------------------------------------- 6. "hayır" denial
test('6. "hayır" denies action with zero execution', async () => {
  const { service, demoSkills, actionBundle, hudEvents } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_deny_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Reddedilecek' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  const actionId = service.pendingAction.actionId;

  // User says "Hayır"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Hayır', finished: true },
      turnComplete: true,
    },
  });

  assert.equal(demoSkills.externalWrite.sentCounter, 0, 'Zero execution on denial');
  assert.equal(service.pendingAction, null, 'pendingAction must be cleared');
  assert.equal(actionBundle.runtime.getState(actionId), 'CANCELLED', 'Action state must be terminal CANCELLED');

  const latestHud = hudEvents.at(-1);
  assert.equal(latestHud.state, 'FAILED');
});

// ---------------------------------------------------------------- 7. "iptal" cancellation
test('7. "iptal" cancels action safely with zero execution', async () => {
  const { service, demoSkills, actionBundle, hudEvents } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_cancel_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'İptal edilecek' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  const actionId = service.pendingAction.actionId;

  // User says "İptal"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'İptal', finished: true },
      turnComplete: true,
    },
  });

  assert.equal(demoSkills.externalWrite.sentCounter, 0, 'Zero execution on cancel');
  assert.equal(service.pendingAction, null);
  assert.equal(actionBundle.runtime.getState(actionId), 'CANCELLED');

  const latestHud = hudEvents.at(-1);
  assert.equal(latestHud.state, 'FAILED');
});

// ---------------------------------------------------------------- 8. no cross-action authorization
test('8. approval cannot authorize a different action', async () => {
  const { service, actionBundle, demoSkills } = createLiveHarness();

  // Propose Action 1
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_diff_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Action 1' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  const action1Id = service.pendingAction.actionId;

  // Propose Action 2 directly in core router
  const prop2 = await actionBundle.runtime.propose({
    skillId: 'demo.external-write',
    input: { message: 'Action 2' },
  });

  assert.notEqual(action1Id, prop2.actionId);

  // User confirms via Live (which holds action1Id)
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });
  await service.pendingActionExecutionPromise;

  assert.equal(demoSkills.externalWrite.sentCounter, 1);
  assert.equal(demoSkills.externalWrite.lastMessage, 'Action 1');

  // Attempting to execute Action 2 fails because it was never confirmed
  const outcome2 = await actionBundle.runtime.execute(prop2.actionId);
  assert.equal(outcome2.ok, false);
  assert.equal(outcome2.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(demoSkills.externalWrite.sentCounter, 1, 'Action 2 must never have executed');
});

// ---------------------------------------------------------------- 9. expired pending confirmation
test('9. expired pending confirmation produces zero execution', async () => {
  const clock = new FakeClock();
  const { service, demoSkills } = createLiveHarness({ clock, confirmationTtlMs: 30_000 });

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_exp_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Zaman aşımı' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  // Advance time past confirmation TTL
  clock.jump(30_001);

  // User now says "Evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });

  assert.equal(demoSkills.externalWrite.sentCounter, 0, 'Expired confirmation must fail closed with zero execution');
  assert.equal(service.pendingAction, null, 'Expired action should be cleared');
});

// ---------------------------------------------------------------- 10. reconnect/stale pending action
test('10. reconnect or session reset clears pending action so it cannot accidentally execute', async () => {
  const { service, demoSkills } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_rec_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Eski oturum' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.ok(service.pendingAction !== null);

  // Reconnect / disconnect occurs
  service.disconnect();
  assert.equal(service.pendingAction, null, 'disconnect must clear pendingAction');

  // New session started, user says "Evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });

  assert.equal(demoSkills.externalWrite.sentCounter, 0, 'Stale action cannot execute after reconnect');
});

// ---------------------------------------------------------------- 11. argument change
test('11. argument change cancels old action and requires a new action_id', async () => {
  const { service, demoSkills, actionBundle } = createLiveHarness();

  // First proposal: "Günaydın"
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_chg_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Günaydın' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  const oldActionId = service.pendingAction.actionId;
  const oldFingerprint = service.pendingAction.fingerprint;

  // User says: "Hayır, mesajı 'Günaydın nasılsın?' yap."
  // Model calls action_propose with new message
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_chg_2',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Günaydın nasılsın?' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  const newActionId = service.pendingAction.actionId;
  const newFingerprint = service.pendingAction.fingerprint;

  assert.notEqual(oldActionId, newActionId, 'New arguments must produce a NEW action_id');
  assert.notEqual(oldFingerprint, newFingerprint, 'New arguments must produce a NEW fingerprint');
  assert.equal(actionBundle.runtime.getState(oldActionId), 'CANCELLED', 'Old action must be cancelled');

  // Attempting to execute old action fails
  const oldExec = await actionBundle.runtime.execute(oldActionId);
  assert.equal(oldExec.ok, false);
  assert.equal(oldExec.state, 'CANCELLED');

  // User approves new proposal: "Evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });
  await service.pendingActionExecutionPromise;

  assert.equal(demoSkills.externalWrite.sentCounter, 1);
  assert.equal(demoSkills.externalWrite.lastMessage, 'Günaydın nasılsın?');
});

// ---------------------------------------------------------------- 12. ambiguous response
test('12. ambiguous response produces no approval and zero execution', async () => {
  const { service, demoSkills } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_amb_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Belirsiz' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.ok(service.pendingAction !== null);

  const ambiguousPhrases = [
    'Belki',
    'Bilmiyorum',
    'Emin değilim',
    'Evet ama hayır',
    'Fark etmez',
  ];

  for (const phrase of ambiguousPhrases) {
    service.handleMessage({
      serverContent: {
        inputTranscription: { text: phrase, finished: true },
        turnComplete: true,
      },
    });

    assert.equal(demoSkills.externalWrite.sentCounter, 0, `Phrase "${phrase}" must not trigger approval`);
  }

  // Pending action remains unexecuted
  assert.equal(demoSkills.externalWrite.sentCounter, 0);
});

// ---------------------------------------------------------------- 13. HUD payload contains no sensitive arguments
test('13. renderer/HUD payload contains no sensitive arguments', async () => {
  const { service, hudEvents } = createLiveHarness();
  const SENSITIVE_SECRET = 'GIZLI_PAROLA_123456';

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_hud_1',
        name: 'action_propose',
        args: {
          skill_id: 'demo.external-write',
          arguments: { message: SENSITIVE_SECRET, recipient: 'Gizli Kisi' },
        },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  assert.ok(hudEvents.length > 0);
  for (const event of hudEvents) {
    if (!event) continue;
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes(SENSITIVE_SECRET), false, 'HUD payload must not leak sensitive raw arguments');
    assert.equal(serialized.includes('arguments'), false, 'HUD payload must not contain raw arguments object');
  }
});

// ---------------------------------------------------------------- 14. model cannot choose risk level
test('14. Live model cannot choose risk level; engine descriptor governs', async () => {
  const { service, session } = createLiveHarness();

  // Model attempts to propose EXTERNAL_WRITE but claims risk is READ_ONLY
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_risk_1',
        name: 'action_propose',
        args: {
          skill_id: 'demo.external-write',
          risk: 'READ_ONLY',
          arguments: { message: 'Hak gasbı denemesi' },
        },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  const res = session.sentToolResponses[0].functionResponses[0];
  assert.equal(res.response.output.confirmationRequired, true, 'Engine must enforce confirmation regardless of model input');
  assert.equal(res.response.output.status, 'WAITING_CONFIRMATION');
});

// ---------------------------------------------------------------- 15. unrestricted execute/shell cannot be called
test('15. Live model cannot call unrestricted execute or unknown shell skills', async () => {
  const { service, session, demoSkills } = createLiveHarness();

  // Verify ACTION_TOOLS has no execute tool
  const toolNames = ACTION_TOOLS[0].functionDeclarations.map((f) => f.name);
  assert.deepEqual(toolNames, ['action_propose'], 'Only action_propose is exposed to Live model');

  // Attempting to propose unknown shell skills
  for (const forbiddenSkill of ['system.shell', 'exec', 'bash', 'cmd', 'powershell']) {
    service.handleMessage({
      toolCall: {
        functionCalls: [{
          id: `fc_bad_${forbiddenSkill}`,
          name: 'action_propose',
          args: { skill_id: forbiddenSkill, arguments: { command: 'dir' } },
        }],
      },
    });
    await service.pendingActionProposalPromise;

    const res = session.sentToolResponses.at(-1).functionResponses[0];
    assert.ok(res.response.error, `Proposal of "${forbiddenSkill}" must return an error`);
  }

  assert.equal(demoSkills.externalWrite.sentCounter, 0);
  assert.equal(demoSkills.read.readCount, 0);
});

// ---------------------------------------------------------------- 16. Action Engine exception safety
test('16. Action Engine exception is caught safely without crashing Live session', async () => {
  const brokenRuntime = {
    propose: async () => { throw new Error('Database disk I/O error'); },
    confirm: () => { throw new Error('Confirmation lock error'); },
    execute: async () => { throw new Error('Execution failure'); },
    cancel: async () => { throw new Error('Cancel failure'); },
    getState: () => null,
    getReceipt: () => null,
    listCapabilities: () => [],
  };

  const mockMemory = createMockMemoryManager();
  const service = new GeminiLiveService(
    '',
    {
      onStatus: () => {}, onAudio: () => {}, onClearAudio: () => {}, onTranscript: () => {}, onError: () => {},
    },
    mockMemory,
    { actionRuntime: brokenRuntime },
  );
  const session = createMockSession();
  service.session = session;

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_err_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: {} },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  assert.equal(session.closed, false, 'Session must remain open');
  assert.equal(session.sentToolResponses.length, 1);
  const res = session.sentToolResponses[0].functionResponses[0];
  assert.ok(res.response.error.includes('Database disk I/O error'));
});

// ---------------------------------------------------------------- 17. mic input unblocked
test('17. microphone and user input remain accepted while WAITING_CONFIRMATION', async () => {
  const { service, session } = createLiveHarness();

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_mic_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Mic test' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.ok(service.pendingAction !== null);

  // Send PCM audio while waiting for confirmation
  const pcmBuffer = Buffer.alloc(320).buffer;
  service.sendPcm(pcmBuffer);

  assert.equal(session.realtimeInputs.length, 1, 'Audio chunk must be sent to session without blocking');
  assert.ok(session.realtimeInputs[0].audio);
});

// ---------------------------------------------------------------- 18. barge-in speech preservation
test('18. barge-in speech does not cause race condition in pending action state', async () => {
  const { service, demoSkills } = createLiveHarness();

  // 1. Model proposes action
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_barge_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Barge-in test' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.ok(service.pendingAction !== null, 'pendingAction must be active');
  const actionId = service.pendingAction.actionId;

  // 2. User interrupts ARVEX while ARVEX is voicing the confirmation question
  service.handleMessage({
    serverContent: {
      interrupted: true,
    },
  });

  // 3. Verify pendingAction was NOT wiped by interruption / resetTurnState
  assert.ok(service.pendingAction !== null, 'pendingAction must survive barge-in interruption');
  assert.equal(service.pendingAction.actionId, actionId);

  // 4. User says "evet" immediately following the barge-in
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet', finished: true },
      turnComplete: true,
    },
  });

  await new Promise((r) => setTimeout(r, 10));

  assert.equal(demoSkills.externalWrite.sentCounter, 1, 'Action must execute cleanly after barge-in');
  assert.equal(demoSkills.externalWrite.lastMessage, 'Barge-in test');
  assert.equal(service.pendingAction, null, 'pendingAction must be cleared after successful approval');
});

// ---------------------------------------------------------------- Confirmation Intent Parser Unit Tests
test('19. Turkish confirmation intent parser evaluates natural variations correctly', () => {
  // Positives
  assert.equal(parseConfirmationIntent('evet').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('evet gönder').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('onaylıyorum').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('tamam onayla').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('yap').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('onayla').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('gönder').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('evet lütfen').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('tamamdır').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('Evet, ayrıca kardeşimin adı Ahmet, bunu kaydet.').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('Evet, ayrıca kardeşimin adı Ahmet, bunu unutma.').type, 'POSITIVE');
  assert.equal(parseConfirmationIntent('Evet kardeşimin adı Ahmet, bunu kaydet.').type, 'POSITIVE');

  // Negatives
  assert.equal(parseConfirmationIntent('hayır').type, 'NEGATIVE');
  assert.equal(parseConfirmationIntent('gönderme').type, 'NEGATIVE');
  assert.equal(parseConfirmationIntent('yapma').type, 'NEGATIVE');
  assert.equal(parseConfirmationIntent('hayır gönderme').type, 'NEGATIVE');

  // Cancels
  assert.equal(parseConfirmationIntent('iptal').type, 'CANCEL');
  assert.equal(parseConfirmationIntent('iptal et').type, 'CANCEL');
  assert.equal(parseConfirmationIntent('vazgeç').type, 'CANCEL');
  assert.equal(parseConfirmationIntent('vazgeçtim').type, 'CANCEL');

  // Change
  assert.equal(parseConfirmationIntent("Hayır, mesajı 'Günaydın nasılsın?' yap.").type, 'CHANGE');
  assert.equal(parseConfirmationIntent('mesajı değiştir').type, 'CHANGE');
  assert.equal(parseConfirmationIntent('şöyle yaz: merhaba').type, 'CHANGE');

  // Ambiguous
  assert.equal(parseConfirmationIntent('belki').type, 'AMBIGUOUS');
  assert.equal(parseConfirmationIntent('bilmiyorum').type, 'AMBIGUOUS');
  assert.equal(parseConfirmationIntent('emin değilim').type, 'AMBIGUOUS');
  assert.equal(parseConfirmationIntent('evet ama hayır').type, 'AMBIGUOUS');
  assert.equal(parseConfirmationIntent('fark etmez').type, 'AMBIGUOUS');

  // Unrelated
  assert.equal(parseConfirmationIntent('hava nasıl').type, 'UNRELATED');
  assert.equal(parseConfirmationIntent('yarın görüşürüz').type, 'UNRELATED');
  assert.equal(parseConfirmationIntent('').type, 'UNRELATED');
});
