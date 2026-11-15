const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');
const { createActionRuntime } = require('../dist-electron/electron/actions/actionRuntime.js');
const { createDemoSkills, demoSkillList } = require('../dist-electron/electron/actions/demoSkills.js');
const { SessionAccumulator } = require('../dist-electron/electron/memory/index.js');

function createTrackedMemoryManager() {
  const automaticCalls = [];
  const rememberCalls = [];
  const forgetCalls = [];
  return {
    vaultPath: 'C:\\Users\\Mock\\Documents\\ARVEX Brain',
    automaticCalls,
    rememberCalls,
    forgetCalls,
    buildHotMemoryContext: () => '',
    buildContext: () => '',
    getStats: () => ({ totalCount: rememberCalls.length, status: 'READY', lastMemoryIds: [] }),
    resetProjectContext: () => {},
    observeProjectContext: () => {},
    enqueueAutomaticTurn: (userText, assistantText, turnId) => {
      automaticCalls.push({ userText, assistantText, turnId });
      return true;
    },
    remember: async (payload) => {
      const item = { id: `mem_test_${Date.now()}`, ...payload };
      rememberCalls.push(item);
      return item;
    },
    forget: async (target) => {
      forgetCalls.push(target);
      return { success: true, forgottenIds: [target] };
    },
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

function createHarness() {
  const memoryManager = createTrackedMemoryManager();
  const demoSkills = createDemoSkills();
  const actionBundle = createActionRuntime({
    skills: demoSkillList(demoSkills),
  });

  const finalizedTurns = [];
  const actionCommandTurns = [];
  const hudEvents = [];
  const accumulator = new SessionAccumulator();

  const service = new GeminiLiveService(
    '',
    {
      onStatus: () => {},
      onAudio: () => {},
      onClearAudio: () => {},
      onTranscript: () => {},
      onError: () => {},
      onActionHud: (hud) => hudEvents.push(hud),
      onUserTurnFinalized: (evt) => {
        finalizedTurns.push(evt);
        if (!evt.isRuleIntent && !evt.isActionIntent) {
          accumulator.recordUserTurn(evt.text, undefined, evt.turnId);
        }
      },
      onActionCommandTurn: (evt) => {
        actionCommandTurns.push(evt);
        if (evt.turnId !== undefined) {
          accumulator.discardTurn(evt.turnId);
        } else if (evt.text) {
          accumulator.discardUserTurn(evt.text);
        } else {
          accumulator.discardLastTurn();
        }
      },
    },
    memoryManager,
    {
      actionRuntime: actionBundle.runtime,
      allowShortWatchdogForTests: true,
      responseWatchdogMs: 100,
    },
  );

  const session = createMockSession();
  service.session = session;
  service.intentionallyDisconnected = false;

  return {
    service,
    session,
    memoryManager,
    demoSkills,
    finalizedTurns,
    actionCommandTurns,
    hudEvents,
    accumulator,
  };
}

// ---------------------------------------------------------------- 1. action_propose turn
test('1. action_propose turn: "Kardeşime merhaba yaz." -> zero automatic M1 writes', async () => {
  const { service, memoryManager, finalizedTurns } = createHarness();

  // User input finishes
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşime merhaba yaz.', finished: true },
    },
  });

  // Model issues action_propose
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_msg_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'merhaba', recipient: 'Kardeşim' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  // Model delivers response asking for confirmation
  service.handleMessage({
    serverContent: {
      outputTranscription: { text: 'Demo mesajını göndermeye hazırım. Onaylıyor musunuz?' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 0, 'Action proposal turn must NEVER be enqueued to M1 automatic memory');
  assert.equal(finalizedTurns.length, 1);
});

// ---------------------------------------------------------------- 2. action_propose: person command
test('2. action_propose: "Ahmet\'i ara." -> zero automatic person memory', async () => {
  const { service, memoryManager } = createHarness();

  service.handleMessage({
    serverContent: {
      inputTranscription: { text: "Ahmet'i ara.", finished: true },
    },
  });

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_call_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { recipient: 'Ahmet' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  service.handleMessage({
    serverContent: {
      outputTranscription: { text: 'Arama başlatılacak, onaylıyor musun?' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 0, 'Phone/message action turn must not generate person memory');
});

// ---------------------------------------------------------------- 3. action_propose: project command
test('3. action_propose: "TRACE klasörünü aç." -> zero automatic project memory', async () => {
  const { service, memoryManager } = createHarness();

  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'TRACE klasörünü aç.', finished: true },
    },
  });

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_folder_1',
        name: 'action_propose',
        args: { skill_id: 'demo.local', arguments: {} },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  service.handleMessage({
    serverContent: {
      outputTranscription: { text: 'Klasör açıldı.' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 0, 'Local folder open action must not generate project memory');
});

// ---------------------------------------------------------------- 4. confirmation "evet"
test('4. confirmation "evet" -> still zero memory mutation', async () => {
  const { service, memoryManager } = createHarness();

  // 1. Propose action
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_evet_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'test' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.ok(service.pendingAction !== null);

  // 2. User confirms with "evet"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet, onaylıyorum.', finished: true },
      outputTranscription: { text: 'Mesaj gönderildi.' },
      turnComplete: true,
    },
  });

  await service.pendingActionExecutionPromise;

  assert.equal(memoryManager.automaticCalls.length, 0, 'Confirmation speech must never enter automatic memory');
  assert.equal(memoryManager.rememberCalls.length, 0, 'Confirmation speech must never produce durable memory');
});

// ---------------------------------------------------------------- 5. denial/cancel
test('5. denial/cancel -> still zero memory mutation', async () => {
  const { service, memoryManager } = createHarness();

  // Propose action
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_denial_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'test' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  // User denies with "hayır, iptal et"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Hayır, iptal et.', finished: true },
      outputTranscription: { text: 'İşlem iptal edildi.' },
      turnComplete: true,
    },
  });

  assert.equal(service.pendingAction, null);
  assert.equal(memoryManager.automaticCalls.length, 0, 'Denial speech must never enter automatic memory');
  assert.equal(memoryManager.rememberCalls.length, 0, 'Denial speech must never produce durable memory');
});

// ---------------------------------------------------------------- 6. normal asserted fact
test('6. normal asserted fact: "Kardeşimin adı Ahmet." -> normal Memory pipeline remains eligible', async () => {
  const { service, memoryManager } = createHarness();

  // Conversational statement with no action proposal
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşimin adı Ahmet.', finished: true },
      outputTranscription: { text: 'Anladım, Ahmet ile tanıştığıma memnun oldum.' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 1, 'Ordinary conversation turn MUST be enqueued to automatic memory');
  assert.equal(memoryManager.automaticCalls[0].userText, 'Kardeşimin adı Ahmet.');
});

// ---------------------------------------------------------------- 7. explicit remember
test('7. explicit remember: "Kardeşimin adı Ahmet. Bunu kaydet." -> explicit Memory still works', async () => {
  const { service, memoryManager } = createHarness();

  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşimin adı Ahmet. Bunu kaydet.', finished: true },
      outputTranscription: { text: 'Hafızama kaydettim.' },
      turnComplete: true,
    },
  });

  await service.pendingMemoryWrite;

  assert.equal(memoryManager.rememberCalls.length, 1, 'Explicit memory command MUST write to durable memory');
  assert.ok(memoryManager.rememberCalls[0].content.includes('Ahmet'));
});

// ---------------------------------------------------------------- 8. unrelated normal conversation
test('8. unrelated normal conversation with no action tool -> existing M1 behavior unchanged', async () => {
  const { service, memoryManager } = createHarness();

  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Yarın sabah hava yağmurlu olacakmış.', finished: true },
      outputTranscription: { text: 'Şemsiyeni almayı unutma!' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 1);
  assert.equal(memoryManager.automaticCalls[0].userText, 'Yarın sabah hava yağmurlu olacakmış.');
});

// ---------------------------------------------------------------- 9. turn scoping
test('9. action turn marker is turn-scoped and cannot suppress the next user turn', async () => {
  const { service, memoryManager } = createHarness();

  // Turn 1: Action proposal
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşime mesaj gönder.', finished: true },
    },
  });
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_turn_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'selam' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  service.handleMessage({
    serverContent: {
      outputTranscription: { text: 'Mesaj hazır, onaylıyor musun?' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 0, 'Turn 1 must be suppressed');

  // Turn 2: User changes topic with normal conversational statement
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Bugün hava çok sıcak.', finished: true },
      outputTranscription: { text: 'Evet, gerçekten sıcak bir gün.' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 1, 'Turn 2 must NOT be suppressed by Turn 1 action marker');
  assert.equal(memoryManager.automaticCalls[0].userText, 'Bugün hava çok sıcak.');
});

// ---------------------------------------------------------------- 10. disconnect cleanup
test('10. disconnect clears any transient action-turn markers', async () => {
  const { service, memoryManager } = createHarness();

  // Begin an action turn
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşime mesaj gönder.', finished: true },
    },
  });
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_disc_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'selam' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  // Disconnect while action is pending
  service.disconnect();

  assert.equal(service.isActionCommandTurn, false);
  assert.equal(service.actionCommandTurnId, null);
  assert.equal(service.pendingAction, null);

  // Reconnect in new session
  const newSession = createMockSession();
  service.session = newSession;
  service.intentionallyDisconnected = false;

  // User speaks normal statement
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Yapay zeka modelleri hızla gelişiyor.', finished: true },
      outputTranscription: { text: 'Kesinlikle, her gün yeni bir gelişme oluyor.' },
      turnComplete: true,
    },
  });

  assert.equal(memoryManager.automaticCalls.length, 1);
  assert.equal(memoryManager.automaticCalls[0].userText, 'Yapay zeka modelleri hızla gelişiyor.');
});

// ---------------------------------------------------------------- 11. mixed confirmation + explicit memory
test('11. mixed confirmation + explicit memory: "Evet, ayrıca kardeşimin adı Ahmet, bunu kaydet." -> action approved/executed once, explicit memory written once without confirmation phrase, zero M1/M2 contamination', async () => {
  const { service, memoryManager, demoSkills, finalizedTurns, accumulator } = createHarness();

  // 1. Pending EXTERNAL_WRITE action exists
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_mixed_1',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'Selam!', recipient: 'Kardeşim' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;
  assert.ok(service.pendingAction !== null, 'Pending action must be established');
  assert.equal(demoSkills.externalWrite.sentCounter, 0, 'No action execution prior to confirmation');

  // 2. User says: "Evet, ayrıca kardeşimin adı Ahmet, bunu kaydet."
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Evet, ayrıca kardeşimin adı Ahmet, bunu kaydet.', finished: true },
      outputTranscription: { text: 'Mesajı gönderdim ve kardeşinin adını kaydettim.' },
      turnComplete: true,
    },
  });

  await service.pendingActionExecutionPromise;
  await service.pendingMemoryWrite;

  // - the pending action is approved/executed exactly once
  assert.equal(demoSkills.externalWrite.sentCounter, 1, 'Pending action must be approved and executed exactly once');
  assert.equal(service.pendingAction, null, 'Pending action reference must be cleared after execution');

  // - explicit memory "Kardeşimin adı Ahmet" is preserved/written exactly once
  assert.equal(memoryManager.rememberCalls.length, 1, 'Explicit memory must be written exactly once');
  assert.equal(memoryManager.rememberCalls[0].content, 'Kardeşimin adı Ahmet', 'Explicit memory must contain clean fact without confirmation phrase');

  // - the confirmation phrase itself is not stored as durable memory
  assert.equal(memoryManager.rememberCalls[0].content.includes('Evet'), false, 'Confirmation phrase "Evet" must not be stored in durable memory');
  assert.equal(memoryManager.rememberCalls[0].content.includes('ayrıca'), false, 'Connector "ayrıca" must not be stored in durable memory');

  // - no duplicate automatic M1 write
  assert.equal(memoryManager.automaticCalls.length, 0, 'Must have zero automatic M1 writes on mixed confirmation turn');

  // - no M2 contamination from the action command portion
  const turnFinalizedEvt = finalizedTurns.find((t) => t.text.includes('kardeşimin'));
  assert.ok(turnFinalizedEvt, 'Finalized turn event must exist');
  assert.equal(turnFinalizedEvt.isActionIntent, true, 'Turn must be marked as action intent to protect M2');
  assert.equal(accumulator.snapshot().turns.length, 0, 'M2 accumulator must contain zero turns for action confirmation turn');

  // Verify that whitespace-only delimiter (without comma) also safely strips confirmation word
  const noCommaResult = require('../dist-electron/electron/memory/index.js').MemoryClassifier.checkExplicit('Evet kardeşimin adı Ahmet, bunu kaydet.');
  assert.equal(noCommaResult.isExplicit, true);
  assert.equal(noCommaResult.extractedText, 'Kardeşimin adı Ahmet');
});

// ---------------------------------------------------------------- 12. duplicate identical action text / M2 discard
test('12. duplicate identical action text / M2 discard -> turn identity removes ONLY Turn 2 action turn, Turn 1 remains', async () => {
  const { service, memoryManager, accumulator } = createHarness();

  // Turn 1 normal statement: "Kardeşime merhaba yaz." (conversational, no tool call)
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşime merhaba yaz.', finished: true },
      outputTranscription: { text: 'Tabii, ne yazmamı istersiniz?' },
      turnComplete: true,
    },
  });

  // Turn 1 normal conversational entry must be recorded in M2
  assert.equal(accumulator.snapshot().turns.length, 1, 'Turn 1 normal statement must be recorded in M2');
  assert.equal(accumulator.snapshot().turns[0].turnId, 1, 'Turn 1 must have turnId=1');
  assert.equal(accumulator.snapshot().turns[0].text, 'Kardeşime merhaba yaz.');
  assert.equal(memoryManager.automaticCalls.length, 1, 'Turn 1 conversational statement enqueued to M1 automatic memory');

  // Turn 2 action command with the exact same text: "Kardeşime merhaba yaz."
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Kardeşime merhaba yaz.', finished: true },
    },
  });

  // action_propose occurs ONLY for Turn 2
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_dup_cmd_2',
        name: 'action_propose',
        args: { skill_id: 'demo.external-write', arguments: { message: 'merhaba', recipient: 'Kardeşim' } },
      }],
    },
  });
  await service.pendingActionProposalPromise;

  service.handleMessage({
    serverContent: {
      outputTranscription: { text: 'Kardeşinize merhaba mesajı gönderilsin mi?' },
      turnComplete: true,
    },
  });

  // Required:
  // - M2 discard removes ONLY Turn 2 action turn
  // - Turn 1 normal conversational entry must remain
  const turns = accumulator.snapshot().turns;
  assert.equal(turns.length, 1, 'M2 must contain exactly 1 turn after Turn 2 discard');
  assert.equal(turns[0].turnId, 1, 'Turn 1 turnId must be preserved');
  assert.equal(turns[0].text, 'Kardeşime merhaba yaz.', 'Turn 1 text must remain in M2');

  // - no text-based accidental deletion of the wrong earlier turn
  // An extra discard call attempting to remove Turn 2 again must fail and NOT delete Turn 1
  const redundantDiscard = accumulator.discardTurn(2);
  assert.equal(redundantDiscard, false, 'Redundant discard of Turn 2 by turnId must return false');
  assert.equal(accumulator.snapshot().turns.length, 1, 'Turn 1 must remain intact after redundant discard attempt');
  assert.equal(accumulator.snapshot().turns[0].turnId, 1, 'Turn 1 turnId remains 1');

  // Also verify that discardUserTurn with turn-identity safely fails on redundant attempt and preserves Turn 1
  const redundantUserTurnDiscard = accumulator.discardUserTurn('Kardeşime merhaba yaz.', 2);
  assert.equal(redundantUserTurnDiscard, false, 'Redundant discardUserTurn with turnId must return false');
  assert.equal(accumulator.snapshot().turns.length, 1, 'Turn 1 must remain intact after redundant discardUserTurn');
  assert.equal(accumulator.snapshot().turns[0].turnId, 1, 'Turn 1 turnId remains 1');

  // Zero M1 automatic memory writes from Turn 2 action turn
  assert.equal(memoryManager.automaticCalls.length, 1, 'Turn 2 action command must NOT be enqueued to M1 automatic memory');
});

