const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  BrainRouter,
  BrainProvider,
  BRAIN_TOOLS,
} = require('../dist-electron/electron/brain/index.js');
const {
  MemoryManager,
  MemoryClassifier,
} = require('../dist-electron/electron/memory/index.js');
const {
  MEMORY_TOOLS,
} = require('../dist-electron/electron/memory/memoryTools.js');
const {
  GeminiLiveService,
} = require('../dist-electron/electron/geminiLiveService.js');
const {
  ARVEX_CONFIG,
} = require('../dist-electron/shared/arvexConfig.js');
const {
  buildLanguageLockedSystemInstruction,
} = require('../dist-electron/shared/languageConfig.js');
const {
  SecretSanitizer,
} = require('../dist-electron/electron/memory/secretSanitizer.js');

function createTestVault() {
  const dir = path.join(os.tmpdir(), `arvex_brain_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupVault(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows tmp file cleanup safe ignore
  }
}

// 1. Normal greeting: no delegation
test('1. Normal greeting returns false for shouldDelegate', () => {
  assert.equal(BrainRouter.shouldDelegate('Merhaba ARVEX, nasılsın?'), false);
  assert.equal(BrainRouter.shouldDelegate('Selam'), false);
  assert.equal(BrainRouter.shouldDelegate('Günaydın!'), false);
  assert.equal(BrainRouter.shouldDelegate('İyi akşamlar'), false);
  assert.equal(BrainRouter.shouldDelegate('Hello there'), false);
  // Greetings with explicit override directives correctly delegate
  assert.equal(BrainRouter.shouldDelegate('Merhaba, bunu araştır'), true);
  assert.equal(BrainRouter.shouldDelegate('Selam ARVEX, mimariyi derin düşün'), true);
});

// 2. Simple conversation: no delegation
test('2. Simple conversation returns false for shouldDelegate', () => {
  assert.equal(BrainRouter.shouldDelegate('Teşekkür ederim, çok yardımcı oldun'), false);
  assert.equal(BrainRouter.shouldDelegate('Tamam anladım'), false);
  assert.equal(BrainRouter.shouldDelegate('Peki görüşürüz'), false);
  assert.equal(BrainRouter.shouldDelegate('Nasılsın bugün?'), false);
});

// 3. Basic memory question: existing memory_recall contract unchanged
test('3. Basic memory question does not force delegation and memory_recall remains valid', () => {
  assert.equal(BrainRouter.shouldDelegate('Nerede okuyorum?'), false);
  assert.equal(BrainRouter.shouldDelegate('Benim adım neydi?'), false);
  assert.equal(MEMORY_TOOLS[0].functionDeclarations[0].name, 'memory_recall');
  assert.equal(MEMORY_TOOLS[0].functionDeclarations[0].behavior, 'BLOCKING');
});

// 4. Research route: gemini-3.8-flash, MEDIUM, search grounding enabled
test('4. Research route uses Flash, MEDIUM thinking, and enables Google Search grounding', async () => {
  let capturedConfig = null;
  let capturedModel = null;
  const mockClient = {
    models: {
      async generateContent(params) {
        capturedModel = params.model;
        capturedConfig = params.config;
        return {
          text: '2026 yılı araştırmasına göre güncel durum şudur.',
          candidates: [{
            groundingMetadata: {
              groundingChunks: [{
                web: {
                  title: 'Gemini News',
                  uri: 'https://blog.google/technology/ai/gemini-updates',
                  domain: 'blog.google',
                },
              }],
            },
          }],
        };
      },
    },
  };

  const provider = new BrainProvider({
    clientFactory: () => mockClient,
  });
  const router = new BrainRouter({ provider });

  const result = await router.delegate({
    query: 'Bugün en son Gemini Live haberlerini kontrol et',
    mode: 'research',
  });

  assert.equal(result.route, 'research');
  assert.equal(result.model, ARVEX_CONFIG.brainFlashModel);
  assert.equal(result.thinkingLevel, 'MEDIUM');
  assert.equal(result.grounded, true);
  assert.ok(result.sources && result.sources.length === 1);
  assert.equal(result.sources[0].domain, 'blog.google');
  assert.equal(result.fallbackUsed, false);

  assert.equal(capturedModel, ARVEX_CONFIG.brainFlashModel);
  assert.equal(capturedConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
  assert.ok(capturedConfig.tools && capturedConfig.tools[0].googleSearch);
});

// 5. Agent/coding route: gemini-3.8-flash, HIGH
test('5. Agent/coding route uses Flash, HIGH thinking, and search grounding is OFF', async () => {
  let capturedConfig = null;
  let capturedModel = null;
  const mockClient = {
    models: {
      async generateContent(params) {
        capturedModel = params.model;
        capturedConfig = params.config;
        return {
          text: 'Kod analizi: race condition ihtimali bulunan 2 nokta tespit edildi.',
        };
      },
    },
  };

  const provider = new BrainProvider({
    clientFactory: () => mockClient,
  });
  const router = new BrainRouter({ provider });

  const result = await router.delegate({
    query: 'Electron IPC ve Live audio arasındaki olası race conditionları analiz et',
    mode: 'agent',
  });

  assert.equal(result.route, 'agent');
  assert.equal(result.model, ARVEX_CONFIG.brainFlashModel);
  assert.equal(result.thinkingLevel, 'HIGH');
  assert.equal(result.grounded, false);
  assert.equal(result.fallbackUsed, false);

  assert.equal(capturedModel, ARVEX_CONFIG.brainFlashModel);
  assert.equal(capturedConfig.thinkingConfig.thinkingLevel, 'HIGH');
  assert.equal(capturedConfig.tools, undefined);
});

// 6. Deep route: gemini-3.1-pro-preview, HIGH
test('6. Deep route uses Pro preview and HIGH thinking', async () => {
  let capturedConfig = null;
  let capturedModel = null;
  const mockClient = {
    models: {
      async generateContent(params) {
        capturedModel = params.model;
        capturedConfig = params.config;
        return {
          text: 'Mimari ayrımın en büyük avantajı gerçek zamanlı ses gecikmesini korumasıdır.',
        };
      },
    },
  };

  const provider = new BrainProvider({
    clientFactory: () => mockClient,
  });
  const router = new BrainRouter({ provider });

  const result = await router.delegate({
    query: 'Live model ile Strong Brain ayrımının sistemik trade-offlarını değerlendir',
    mode: 'deep',
  });

  assert.equal(result.route, 'deep');
  assert.equal(result.model, ARVEX_CONFIG.brainProModel);
  assert.equal(result.thinkingLevel, 'HIGH');
  assert.equal(result.fallbackUsed, false);

  assert.equal(capturedModel, ARVEX_CONFIG.brainProModel);
  assert.equal(capturedConfig.thinkingConfig.thinkingLevel, 'HIGH');
});

// 7. Explicit "derin düşün": deep route
test('7. Explicit "derin düşün" trigger forces deep route regardless of requested mode', () => {
  const router = new BrainRouter();
  assert.equal(router.classifyRoute('Derin düşün: bu sistemin zayıf noktaları neler?'), 'deep');
  assert.equal(router.classifyRoute('Bunu derin düşünerek yanıtla', 'research'), 'deep');
  assert.equal(router.classifyRoute('Bu soru için güçlü modeli kullan lütfen', 'agent'), 'deep');
  assert.equal(router.classifyRoute('Please think deeply about this architecture'), 'deep');
});

// 8. Explicit "araştır": research route
test('8. Explicit "araştır" trigger forces research route regardless of requested mode', () => {
  const router = new BrainRouter();
  assert.equal(router.classifyRoute('Bunu araştır: Node.js 24 yenilikleri neler?'), 'research');
  assert.equal(router.classifyRoute('Webden kontrol et lütfen', 'agent'), 'research');
  assert.equal(router.classifyRoute("Web'den kontrol et lütfen", 'agent'), 'research');
  assert.equal(router.classifyRoute('İnternette en son ne var bu konuda?'), 'research');
  assert.equal(router.classifyRoute('Güncel olarak araştır'), 'research');
});

// 9. Brain memory context: bounded canonical read-only context supplied
test('9. Bounded canonical memory context is retrieved and passed to Strong Brain', async () => {
  const vaultPath = createTestVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();
    await manager.remember({
      subject: 'Proje',
      content: 'ARVEX projesinde v0.4 sürümünde Brain Router geliştiriliyor.',
      type: 'project',
    });

    let systemInstructionUsed = '';
    const mockClient = {
      models: {
        async generateContent(params) {
          systemInstructionUsed = params.config?.systemInstruction || '';
          return { text: 'Analiz tamamlandı.' };
        },
      },
    };

    const provider = new BrainProvider({ clientFactory: () => mockClient });
    const router = new BrainRouter({ memoryManager: manager, provider });

    const result = await router.delegate({
      query: 'ARVEX projesinde şu an ne yapılıyor?',
      mode: 'agent',
    });

    assert.equal(result.route, 'agent');
    assert.ok(systemInstructionUsed.includes('ARVEX'));
    assert.ok(systemInstructionUsed.includes('Brain Router'));
  } finally {
    cleanupVault(vaultPath);
  }
});

// 10. Forgotten/tombstoned fact: NEVER appears in delegated context
test('10. Forgotten/tombstoned fact NEVER appears in delegated Brain context', async () => {
  const vaultPath = createTestVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();
    await manager.remember({
      subject: 'Gizli Anahtar',
      content: 'Kullanıcının gizli test parolası ORION9999 dur.',
      type: 'profile',
    });

    // Forget the fact
    const forgetRes = await manager.forget('ORION9999');
    assert.equal(forgetRes.success, true);

    const router = new BrainRouter({ memoryManager: manager });
    const { memoryContext } = router.buildBoundedMemoryContext('ORION9999 parolam neydi?');

    assert.equal(memoryContext.includes('ORION9999'), false);
  } finally {
    cleanupVault(vaultPath);
  }
});

// 11. No entire vault injection: bounded by maxContextChars
test('11. Delegated context is strictly bounded by maxContextChars and does not dump vault', () => {
  const mockManager = {
    buildContext() {
      return 'X'.repeat(10_000);
    },
    buildActiveRulesContext() {
      return 'RULE'.repeat(100);
    },
  };

  const router = new BrainRouter({
    memoryManager: mockManager,
    config: { maxContextChars: 500 },
  });

  const { memoryContext } = router.buildBoundedMemoryContext('test query');
  assert.ok(memoryContext.length <= 500);
});

// 12. Brain output never directly creates memory
test('12. Brain delegation output never directly creates or mutates canonical memory', async () => {
  const vaultPath = createTestVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();
    const initialStats = manager.getStats();

    const mockClient = {
      models: {
        async generateContent() {
          return { text: 'Ben Ali ve İstanbulda yaşıyorum.' };
        },
      },
    };

    const provider = new BrainProvider({ clientFactory: () => mockClient });
    const router = new BrainRouter({ memoryManager: manager, provider });

    await router.delegate({
      query: 'Kullanıcı hakkında ne biliyorsun?',
      mode: 'agent',
    });

    const finalStats = manager.getStats();
    assert.equal(finalStats.totalCount, initialStats.totalCount);
    assert.equal(manager.listActive().length, 0);
    assert.equal(finalStats.lastOperation, 'RECALL');
  } finally {
    cleanupVault(vaultPath);
  }
});

// 13. Pro 429: exactly one Flash HIGH fallback
test('13. Pro 429 rate limit triggers exactly one fallback to Flash HIGH', async () => {
  const callLog = [];
  const mockClient = {
    models: {
      async generateContent(params) {
        callLog.push({ model: params.model, thinkingLevel: params.config?.thinkingConfig?.thinkingLevel });
        if (params.model === ARVEX_CONFIG.brainProModel) {
          const err = new Error('Resource exhausted: 429 Quota exceeded');
          err.status = 429;
          throw err;
        }
        return { text: 'Flash HIGH ile tamamlanan derin analiz.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const router = new BrainRouter({ provider });

  const result = await router.delegate({
    query: 'Büyük ölçekli sistem mimarisinde single point of failure analizi yap',
    mode: 'deep',
  });

  assert.equal(result.route, 'deep');
  assert.equal(result.model, ARVEX_CONFIG.brainFlashModel);
  assert.equal(result.thinkingLevel, 'HIGH');
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.answer, 'Flash HIGH ile tamamlanan derin analiz.');

  // Exactly two calls: first Pro (which failed with 429), second Flash HIGH (fallback)
  assert.equal(callLog.length, 2);
  assert.equal(callLog[0].model, ARVEX_CONFIG.brainProModel);
  assert.equal(callLog[1].model, ARVEX_CONFIG.brainFlashModel);
  assert.equal(callLog[1].thinkingLevel, 'HIGH');
});

// 14. Flash failure: no infinite retry
test('14. Flash failure does not cause infinite retries and returns safe terminal result', async () => {
  let callCount = 0;
  const mockClient = {
    models: {
      async generateContent() {
        callCount++;
        throw new Error('503 Service Unavailable');
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const router = new BrainRouter({ provider });

  const result = await router.delegate({
    query: 'Son web gelişmelerini kontrol et',
    mode: 'research',
  });

  assert.equal(callCount, 1);
  assert.equal(result.route, 'research');
  assert.equal(result.grounded, false);
  assert.equal(result.fallbackUsed, false);
  assert.ok(result.error && result.error.includes('503'));
  assert.ok(result.answer.includes('ulaşılamadı'));
});

// 15. Timeout: bounded terminal result
test('15. Provider timeout returns bounded terminal error result', async () => {
  const mockClient = {
    models: {
      generateContent() {
        // Never resolves
        return new Promise(() => {});
      },
    },
  };

  const provider = new BrainProvider({
    clientFactory: () => mockClient,
    config: { timeoutMs: 50 }, // short timeout for test
  });
  const router = new BrainRouter({ provider });

  const result = await router.delegate({
    query: 'Çok uzun süren analiz',
    mode: 'agent',
  });

  assert.equal(result.route, 'agent');
  assert.ok(result.error && result.error.includes('timed out'));
});

// 16. Provider secret: never logged
test('16. Provider secrets and sensitive credentials are never present in output or logs', () => {
  const secretKey = 'AIzaSyFakeSecretKeyForTestingPurposes12345';
  const textWithSecret = `API key: ${secretKey} and password: supersecret123`;
  const sanitized = SecretSanitizer.sanitize(textWithSecret);

  assert.equal(sanitized.includes(secretKey), false);
  assert.ok(sanitized.includes('[REDACTED_API_KEY]'));
});

// 17. brain_delegate tool: valid NON_BLOCKING response schema and behavior
test('17. brain_delegate tool declaration is NON_BLOCKING and properly defined', () => {
  assert.equal(BRAIN_TOOLS.length, 1);
  const tool = BRAIN_TOOLS[0].functionDeclarations[0];
  assert.equal(tool.name, 'brain_delegate');
  assert.equal(tool.behavior, 'NON_BLOCKING');
  assert.deepEqual(tool.parameters.required, ['query', 'mode']);
  assert.ok(tool.parameters.properties.query);
  assert.ok(tool.parameters.properties.mode);
});

// 18. brain tool result arrives before final answer audio when delegated
test('18. brain tool response precedes answer audio when brain_delegate is called', async () => {
  const vaultPath = createTestVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();

    const order = [];
    const responses = [];
    const mockBrainClient = {
      models: {
        async generateContent() {
          return { text: 'Derin analiz cevabı.' };
        },
      },
    };
    const provider = new BrainProvider({ clientFactory: () => mockBrainClient });
    const brainRouter = new BrainRouter({ memoryManager: manager, provider });

    const service = new GeminiLiveService('', {
      onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {},
      onAudio() { order.push('audio'); },
    }, manager, { brainRouter });

    // Mock session
    service.session = {
      sendToolResponse(res) {
        responses.push(res);
        order.push('brain tool response');
      },
    };

    // Simulate Gemini Live sending a brain_delegate function call
    service.handleMessage({
      toolCall: {
        functionCalls: [{
          id: 'fc_brain_1',
          name: 'brain_delegate',
          args: { query: 'Derin düşün: bu mimariyi analiz et', mode: 'deep' },
        }],
      },
    });

    // Wait for brain delegation to complete
    await service.pendingBrainDelegatePromise;

    // Now simulate model sending audio after receiving tool response
    service.handleMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: 'AAAA', mimeType: 'audio/pcm' } }],
        },
      },
    });

    assert.deepEqual(order, ['brain tool response', 'audio']);
    assert.equal(responses.length, 1);
    assert.equal(responses[0].functionResponses[0].id, 'fc_brain_1');
    assert.equal(responses[0].functionResponses[0].name, 'brain_delegate');
    assert.equal(responses[0].functionResponses[0].scheduling, 'WHEN_IDLE');
    assert.ok(responses[0].functionResponses[0].response.output);
  } finally {
    cleanupVault(vaultPath);
  }
});

// 19. Existing memory_recall: remains BLOCKING and unchanged
test('19. Existing memory_recall tool remains BLOCKING and functional', async () => {
  const vaultPath = createTestVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();
    await manager.remember({ subject: 'Okul', content: 'Ben YTÜ öğrencisiyim.', type: 'profile' });

    assert.equal(MEMORY_TOOLS[0].functionDeclarations[0].behavior, 'BLOCKING');
    assert.equal(MEMORY_TOOLS[0].functionDeclarations[0].name, 'memory_recall');

    const responses = [];
    const service = new GeminiLiveService('', {
      onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
    }, manager);
    service.session = {
      sendToolResponse(res) { responses.push(res); },
    };

    service.handleMessage({
      toolCall: {
        functionCalls: [{ id: 'fc_mem_1', name: 'memory_recall', args: { query: 'Nerede okuyorum?' } }],
      },
    });

    assert.equal(responses.length, 1);
    assert.equal(responses[0].functionResponses[0].id, 'fc_mem_1');
    assert.equal(responses[0].functionResponses[0].name, 'memory_recall');
    assert.ok(responses[0].functionResponses[0].response.output.context.includes('YTÜ'));
  } finally {
    cleanupVault(vaultPath);
  }
});

// 20. Existing Voice PCM / turn finalization tests still pass
test('20. Voice PCM and turn finalization work with brain tools enabled', async () => {
  const vaultPath = createTestVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();

    const finalizedTurns = [];
    const service = new GeminiLiveService('', {
      onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
      onUserTurnFinalized(evt) { finalizedTurns.push(evt); },
    }, manager);

    // Simulate incoming user transcript
    service.handleMessage({
      serverContent: {
        inputTranscription: { text: 'Merhaba nasılsın', finished: true },
      },
    });

    assert.equal(finalizedTurns.length, 1);
    assert.equal(finalizedTurns[0].text, 'Merhaba nasılsın');
  } finally {
    cleanupVault(vaultPath);
  }
});

// 21. Watchdog suspension: in-flight brain delegation does NOT get aborted by the 15s watchdog
test('21. Response watchdog remains suspended during in-flight brain delegation', async () => {
  let sessionBroken = false;
  const mockBrainClient = {
    models: {
      async generateContent() {
        // Simulate a 40ms delegation delay (longer than the test watchdog of 20ms)
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { text: 'Derin analiz tamamlandı.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockBrainClient });
  const brainRouter = new BrainRouter({ provider });
  const service = new GeminiLiveService('', {
    onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, {
    brainRouter,
    responseWatchdogMs: 20,
    allowShortWatchdogForTests: true,
  });

  service.session = { sendToolResponse() {} };
  // Mock connected session state
  service.intentionallyDisconnected = false;
  service.handleBrokenSession = () => {
    sessionBroken = true;
  };

  // Trigger brain_delegate tool call
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'c_async_1',
        name: 'brain_delegate',
        args: { query: 'Zor soru', mode: 'deep' },
      }],
    },
  });

  await service.pendingBrainDelegatePromise;

  assert.equal(sessionBroken, false, 'Session must not be broken by watchdog during delegation');
  service.disconnect();
});

// 22. Distinct 429 rate limit logging in Research and Agent routes
test('22. Distinct 429 rate limit warning is logged for Research and Agent routes', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.join(' '));
  };

  try {
    const rateLimitError = new Error('Resource exhausted: 429 Quota exceeded');
    rateLimitError.status = 429;
    const mockClient = {
      models: {
        async generateContent() {
          throw rateLimitError;
        },
      },
    };

    const provider = new BrainProvider({ clientFactory: () => mockClient });
    const router = new BrainRouter({ provider });

    await router.delegate({ query: 'Son haberler', mode: 'research' });
    await router.delegate({ query: 'Kod analizi', mode: 'agent' });

    assert.ok(warnings.some((w) => w.includes('rate limit (429) detected on Research route')));
    assert.ok(warnings.some((w) => w.includes('rate limit (429) detected on Agent route')));
  } finally {
    console.warn = originalWarn;
  }
});

// 23. Source deduplication in research route
test('23. Research route deduplicates identical source URLs in grounding metadata', async () => {
  const mockClient = {
    models: {
      async generateContent() {
        return {
          text: 'Bilgi.',
          candidates: [{
            groundingMetadata: {
              groundingChunks: [
                { web: { title: 'Article 1', uri: 'https://example.com/a' } },
                { web: { title: 'Article 1 Duplicate', uri: 'https://example.com/a' } },
                { web: { title: 'Article 2', uri: 'https://example.com/b' } },
              ],
            },
          }],
        };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const router = new BrainRouter({ provider });

  const res = await router.delegate({ query: 'araştır test', mode: 'research' });
  assert.equal(res.sources?.length, 2);
  assert.equal(res.sources[0].uri, 'https://example.com/a');
  assert.equal(res.sources[1].uri, 'https://example.com/b');
});

// 24. Separation of memoryContext and activeRulesContext
test('24. Bounded memory context separates recalled memories from active rules', () => {
  const mockManager = {
    buildContext() {
      return 'RECALLED_FACT_A';
    },
    buildActiveRulesContext() {
      return 'USER_RULE_B';
    },
  };

  const router = new BrainRouter({ memoryManager: mockManager });
  const { memoryContext, activeRulesContext } = router.buildBoundedMemoryContext('query');

  assert.equal(memoryContext, 'RECALLED_FACT_A');
  assert.equal(activeRulesContext, 'USER_RULE_B');
  assert.equal(memoryContext.includes('USER_RULE_B'), false);
});

// 25. Simulated long Brain request executes asynchronously without locking Live message handling
test('25. Simulated long Brain request executes asynchronously without locking Live message handling', async () => {
  let resolveBrain;
  const brainDelayPromise = new Promise((resolve) => {
    resolveBrain = resolve;
  });

  const mockClient = {
    models: {
      async generateContent() {
        await brainDelayPromise;
        return { text: 'Uzun analiz tamamlandı.' };
      },
    },
  };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });

  const responses = [];
  const transcripts = [];
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript(t) { transcripts.push(t); },
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
  };

  // Launch brain delegation
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_long_1',
        name: 'brain_delegate',
        args: { query: 'ARVEX race conditions', mode: 'agent' },
      }],
    },
  });

  // Verify that an active BrainJob exists and is running
  assert.ok(service.activeBrainJob);
  assert.equal(service.activeBrainJob.status, 'running');
  assert.equal(service.activeBrainJob.route, 'agent');

  // Verify that while Brain is running, Live message handling is NOT blocked:
  // User audio and transcript packets are processed immediately!
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Nasılsın ARVEX', finished: true },
    },
  });

  assert.equal(transcripts.length, 1);
  assert.equal(transcripts[0].text, 'Nasılsın ARVEX');
  // Brain job is still running in background
  assert.equal(service.activeBrainJob.status, 'running');
  assert.equal(responses.length, 0);

  // Now complete the brain provider execution
  resolveBrain();
  await service.pendingBrainDelegatePromise;

  // Background brain result delivered via sendToolResponse with WHEN_IDLE scheduling
  assert.equal(responses.length, 1);
  assert.equal(responses[0].functionResponses[0].id, 'fc_long_1');
  assert.equal(responses[0].functionResponses[0].scheduling, 'WHEN_IDLE');
  assert.ok(responses[0].functionResponses[0].response.output.answer.includes('Uzun analiz'));

  // Active job is cleared
  assert.equal(service.activeBrainJob, null);
  service.disconnect();
});

// 26. Immediate acknowledgement and status instructions exist in system prompt
test('26. Immediate acknowledgement and status instructions exist in system prompt', () => {
  const instruction = buildLanguageLockedSystemInstruction('tr-TR');
  assert.ok(instruction.includes('brain_delegate (non-blocking)'));
  assert.ok(instruction.includes('IMMEDIATELY provide ONE short, natural spoken acknowledgement'));
  assert.ok(instruction.includes('STATUS INQUIRIES WHILE STRONG BRAIN IS RUNNING'));
  assert.ok(instruction.includes('DO NOT call brain_delegate again'));
  assert.ok(instruction.includes('Analiz ediyor musun?'));
  assert.ok(instruction.includes('EXPLICIT CANCELLATION'));
});

// 27. "Analiz ediyor musun?" during active job: zero new provider requests and immediate in-progress status
test('27. "Analiz ediyor musun?" during active job: zero new provider requests and immediate in-progress status', async () => {
  let providerCalls = 0;
  let resolveBrain;
  const brainDelayPromise = new Promise((resolve) => {
    resolveBrain = resolve;
  });

  const mockClient = {
    models: {
      async generateContent() {
        providerCalls += 1;
        await brainDelayPromise;
        return { text: 'İlk analiz bitti.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const responses = [];

  const service = new GeminiLiveService('', {
    onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
  };

  // 1. Launch real task
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_main_1',
        name: 'brain_delegate',
        args: { query: 'ARVEX race conditions', mode: 'agent' },
      }],
    },
  });

  assert.equal(providerCalls, 1);
  assert.ok(service.activeBrainJob);

  // 2. While active, user asks "Analiz ediyor musun?" and Live erroneously calls brain_delegate
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_status_query',
        name: 'brain_delegate',
        args: { query: 'Analiz ediyor musun?', mode: 'agent' },
      }],
    },
  });

  // Zero new provider calls!
  assert.equal(providerCalls, 1);

  // An immediate status response is sent to Live session with WHEN_IDLE scheduling
  assert.equal(responses.length, 1);
  const statusRes = responses[0].functionResponses[0];
  assert.equal(statusRes.id, 'fc_status_query');
  assert.equal(statusRes.scheduling, 'WHEN_IDLE');
  assert.equal(statusRes.response.output.status, 'IN_PROGRESS');
  assert.equal(statusRes.response.output.route, 'agent');
  assert.ok(typeof statusRes.response.output.elapsedMs === 'number');

  // Finish original job
  resolveBrain();
  await service.pendingBrainDelegatePromise;

  assert.equal(responses.length, 2);
  assert.equal(responses[1].functionResponses[0].id, 'fc_main_1');
  assert.equal(providerCalls, 1, 'Provider calls must remain exactly 1');
  service.disconnect();
});

// 28. Repeated identical brain_delegate while active: zero duplicate provider requests
test('28. Repeated identical brain_delegate while active: zero duplicate provider requests', async () => {
  let providerCalls = 0;
  let resolveBrain;
  const brainDelayPromise = new Promise((resolve) => {
    resolveBrain = resolve;
  });

  const mockClient = {
    models: {
      async generateContent() {
        providerCalls += 1;
        await brainDelayPromise;
        return { text: 'Analiz sonucu.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const responses = [];

  const service = new GeminiLiveService('', {
    onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
  };

  // Launch initial job
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'call_1',
        name: 'brain_delegate',
        args: { query: 'Kodu detaylıca analiz et', mode: 'agent' },
      }],
    },
  });

  assert.equal(providerCalls, 1);

  // Send identical request while active
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'call_duplicate',
        name: 'brain_delegate',
        args: { query: 'Kodu detaylıca analiz et', mode: 'agent' },
      }],
    },
  });

  // Zero new provider calls!
  assert.equal(providerCalls, 1);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].functionResponses[0].id, 'call_duplicate');
  assert.equal(responses[0].functionResponses[0].response.output.status, 'IN_PROGRESS');

  resolveBrain();
  await service.pendingBrainDelegatePromise;
  assert.equal(providerCalls, 1);
  service.disconnect();
});

// 29. Explicit cancel aborts provider and cancelled stale result is never sent to Live
test('29. Explicit cancel aborts provider and cancelled stale result is never sent to Live', async () => {
  let providerAborted = false;
  let resolveBrain;
  const brainDelayPromise = new Promise((resolve) => {
    resolveBrain = resolve;
  });

  const mockClient = {
    models: {
      async generateContent() {
        await brainDelayPromise;
        return { text: 'Geç kalmış analiz.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const responses = [];

  const service = new GeminiLiveService('', {
    onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
  };

  // 1. Launch brain delegate
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_to_cancel',
        name: 'brain_delegate',
        args: { query: 'Karmaşık analiz', mode: 'deep' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);
  const activeJob = service.activeBrainJob;
  activeJob.abortController.signal.addEventListener('abort', () => {
    providerAborted = true;
  });

  // 2. User explicitly says "iptal et"
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'iptal et', finished: true },
    },
  });

  // 3. Provider was aborted and activeBrainJob is cleared
  assert.equal(providerAborted, true);
  assert.equal(service.activeBrainJob, null);

  // 4. Stale provider finishes later
  resolveBrain();
  await service.pendingBrainDelegatePromise;

  // Stale result MUST NOT be sent to Live!
  assert.equal(responses.length, 0);
  service.disconnect();
});

// 30. Completed Brain job clears active job state and normal conversation proceeds directly
test('30. Completed Brain job clears active job state and ordinary conversation remains direct Live', async () => {
  const mockClient = {
    models: {
      async generateContent() {
        return { text: 'Tamamlandı.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const responses = [];
  const transcripts = [];

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript(t) { transcripts.push(t); },
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
  };

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_norm_1',
        name: 'brain_delegate',
        args: { query: 'Bunu araştır', mode: 'research' },
      }],
    },
  });

  await service.pendingBrainDelegatePromise;
  assert.equal(service.activeBrainJob, null);

  // Ordinary conversation turn arrives
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Bugün nasılsın?', finished: true },
    },
  });

  assert.equal(transcripts.length, 1);
  assert.equal(transcripts[0].text, 'Bugün nasılsın?');
  assert.equal(service.activeBrainJob, null);
  service.disconnect();
});

// 31. M1 imperative research request skips classifier
test('31. M1 imperative research request skips classifier', () => {
  const res1 = MemoryClassifier.automaticCandidate('Bana Gemini 3.8 Live hakkında bugün en güncel bilgileri araştır.');
  assert.equal(res1.plausible, false);
  assert.ok(res1.reason.includes('generic or imperative task request'));

  const res2 = MemoryClassifier.automaticCandidate('Bunu internette araştır.');
  assert.equal(res2.plausible, false);
  assert.ok(res2.reason.includes('generic or imperative task request'));

  const res3 = MemoryClassifier.automaticCandidate('Webden kontrol etsene');
  assert.equal(res3.plausible, false);
});

// 32. M1 imperative deep-analysis request skips classifier
test('32. M1 imperative deep-analysis request skips classifier', () => {
  const res1 = MemoryClassifier.automaticCandidate('Derin düşün: bu mimariyi analiz et.');
  assert.equal(res1.plausible, false);
  assert.ok(res1.reason.includes('generic or imperative task request'));

  const res2 = MemoryClassifier.automaticCandidate('Kodu detaylı incele');
  assert.equal(res2.plausible, false);

  const res3 = MemoryClassifier.automaticCandidate('Lütfen mimariyi analiz et.');
  assert.equal(res3.plausible, false);

  // Multi-clause imperative request with commas / concurrency (Cleanup A target)
  const res4 = MemoryClassifier.automaticCandidate("Rbx'in tüm mimarisini reset condition'lar, shutdown ve eş zamanlılık açısından detaylı analiz et.");
  assert.equal(res4.plausible, false);
  assert.ok(res4.reason.includes('generic or imperative task request'));

  const res5 = MemoryClassifier.automaticCandidate('Bu iki mimariyi değerlendir.');
  assert.equal(res5.plausible, false);

  const res6 = MemoryClassifier.automaticCandidate('Bu iki yaklaşımı karşılaştır.');
  assert.equal(res6.plausible, false);

  const res7 = MemoryClassifier.automaticCandidate('Please evaluate the system performance.');
  assert.equal(res7.plausible, false);

  const res8 = MemoryClassifier.automaticCandidate('Compare these two database options.');
  assert.equal(res8.plausible, false);
});

// 33. Genuine profile assertion containing "araştırma" or "analiz" is still eligible
test('33. Genuine profile assertion containing "araştırma" or "analiz" is still eligible', () => {
  const res1 = MemoryClassifier.automaticCandidate('Ben araştırma görevlisiyim.');
  assert.equal(res1.plausible, true);

  const res2 = MemoryClassifier.automaticCandidate('Analiz dersini seviyorum.');
  assert.equal(res2.plausible, true);

  const res3 = MemoryClassifier.automaticCandidate('Ben veri analisti olarak çalışıyorum.');
  assert.equal(res3.plausible, true);

  const res4 = MemoryClassifier.automaticCandidate('Ben bu konuyu araştırıyorum.');
  assert.equal(res4.plausible, true);

  const res5 = MemoryClassifier.automaticCandidate('Detaylı analiz yapmayı seviyorum.');
  assert.equal(res5.plausible, true);

  const res6 = MemoryClassifier.automaticCandidate('Ben Ali, bunu detaylı analiz et.');
  assert.equal(res6.plausible, true);

  const res7 = MemoryClassifier.automaticCandidate('Değerlendirme sonuçlarını merak ediyorum.');
  assert.equal(res7.plausible, true);
});

// 34. Natural cancellation variations match isCancelRequest while ordinary speech does not
test('34. Natural cancellation variations match isCancelRequest while ordinary speech does not', () => {
  assert.equal(BrainRouter.isCancelRequest('dur'), true);
  assert.equal(BrainRouter.isCancelRequest('boşver'), true);
  assert.equal(BrainRouter.isCancelRequest('iptal et'), true);
  assert.equal(BrainRouter.isCancelRequest('analizi iptal et'), true);
  assert.equal(BrainRouter.isCancelRequest('lütfen iptal et'), true);
  assert.equal(BrainRouter.isCancelRequest('iptal et lütfen'), true);
  assert.equal(BrainRouter.isCancelRequest('tamam boşver'), true);
  assert.equal(BrainRouter.isCancelRequest('bunu iptal et'), true);
  assert.equal(BrainRouter.isCancelRequest('vazgeç'), true);
  assert.equal(BrainRouter.isCancelRequest('boşver gitsin'), true);
  assert.equal(BrainRouter.isCancelRequest('dur lütfen'), true);

  // Ordinary speech must NOT trigger cancellation
  assert.equal(BrainRouter.isCancelRequest('durum ne?'), false);
  assert.equal(BrainRouter.isCancelRequest('durumu anlatır mısın'), false);
  assert.equal(BrainRouter.isCancelRequest('ben araştırma görevlisiyim'), false);
  assert.equal(BrainRouter.isCancelRequest('iptal edilen siparişler'), false);
  assert.equal(BrainRouter.isCancelRequest('analiz dersini seviyorum'), false);
});

// 35. Extended status queries (research/analysis/thinking) match isStatusQuery
test('35. Extended status queries (research/analysis/thinking) match isStatusQuery', () => {
  assert.equal(BrainRouter.isStatusQuery('Analiz ediyor musun?'), true);
  assert.equal(BrainRouter.isStatusQuery('Düşünüyor musun?'), true);
  assert.equal(BrainRouter.isStatusQuery('Araştırıyor musun?'), true);
  assert.equal(BrainRouter.isStatusQuery('Hâlâ araştırıyor musun?'), true);
  assert.equal(BrainRouter.isStatusQuery('Hala düşünüyor musun?'), true);
  assert.equal(BrainRouter.isStatusQuery('İnceliyor musun?'), true);
  assert.equal(BrainRouter.isStatusQuery('Bitti mi?'), true);
  assert.equal(BrainRouter.isStatusQuery('Ne durumda?'), true);
  assert.equal(BrainRouter.isStatusQuery('Devam ediyor mu?'), true);
  assert.equal(BrainRouter.isStatusQuery('Durum nedir?'), true);
});

// 36. Status or cancel query when NO job is active returns immediate tool response with zero provider calls
test('36. Status or cancel query when NO job is active returns immediate tool response with zero provider calls', async () => {
  let providerCalls = 0;
  const mockClient = {
    models: {
      async generateContent() {
        providerCalls += 1;
        return { text: 'Asla çağrılmamalı.' };
      },
    },
  };

  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const responses = [];

  const service = new GeminiLiveService('', {
    onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
  };

  // Live incorrectly sends brain_delegate for a status query when NO job is active
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_idle_status',
        name: 'brain_delegate',
        args: { query: 'Analiz ediyor musun?', mode: 'agent' },
      }],
    },
  });

  // Zero provider calls!
  assert.equal(providerCalls, 0);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].functionResponses[0].id, 'fc_idle_status');
  assert.equal(responses[0].functionResponses[0].scheduling, 'WHEN_IDLE');
  assert.equal(responses[0].functionResponses[0].response.output.status, 'IDLE');

  // Live sends brain_delegate for a cancel command when NO job is active
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_idle_cancel',
        name: 'brain_delegate',
        args: { query: 'iptal et', mode: 'agent' },
      }],
    },
  });

  assert.equal(providerCalls, 0);
  assert.equal(responses.length, 2);
  assert.equal(responses[1].functionResponses[0].id, 'fc_idle_cancel');
  assert.equal(responses[1].functionResponses[0].response.output.status, 'CANCELLED');
  service.disconnect();
});

// 37. shouldDelegate rejects status queries and cancellation commands
test('37. shouldDelegate rejects status queries and cancellation commands', () => {
  assert.equal(BrainRouter.shouldDelegate('Analiz ediyor musun?'), false);
  assert.equal(BrainRouter.shouldDelegate('Düşünüyor musun?'), false);
  assert.equal(BrainRouter.shouldDelegate('Araştırıyor musun?'), false);
  assert.equal(BrainRouter.shouldDelegate('İptal et'), false);
  assert.equal(BrainRouter.shouldDelegate('Dur'), false);
  assert.equal(BrainRouter.shouldDelegate('Boşver'), false);
  assert.equal(BrainRouter.shouldDelegate('Boş ver, iptal et.'), false);
  assert.equal(BrainRouter.shouldDelegate('Analizi iptal et'), false);
});

// 38. Active Brain job and THINKING visual state do NOT disable PCM/user audio ingestion
test('38. Active Brain job and THINKING visual state do NOT disable PCM/user audio ingestion', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  const mockClient = { models: { async generateContent() { return brainPromise; } } };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const realtimeInputs = [];
  const statusUpdates = [];

  const service = new GeminiLiveService('', {
    onStatus(s) { statusUpdates.push(s); },
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput(input) { realtimeInputs.push(input); },
  };

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_ingest_1',
        name: 'brain_delegate',
        args: { query: 'Detaylı analiz yap', mode: 'agent' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);
  assert.equal(service.activeBrainJob.status, 'running');
  assert.ok(statusUpdates.includes('THINKING'));

  // PCM audio sent while Brain job is active
  const fakePcm = new ArrayBuffer(640);
  service.sendPcm(fakePcm);

  // Verification: Realtime input is ingested and sent to session, not dropped
  assert.equal(realtimeInputs.length, 1);
  assert.ok(realtimeInputs[0].audio);
  assert.equal(typeof realtimeInputs[0].audio.data, 'string');
  assert.equal(service.activeBrainJob.status, 'running');

  // Cleanup
  resolveBrain({ text: 'bitti' });
  await service.pendingBrainDelegatePromise;
  service.disconnect();
});

// 39. While Brain promise is unresolved, a second real simulated user transcript can be finalized
test('39. While Brain promise is unresolved, a second real simulated user transcript can be finalized', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  const mockClient = { models: { async generateContent() { return brainPromise; } } };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const transcripts = [];

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript(t) { transcripts.push(t); },
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
  };

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_unres_1',
        name: 'brain_delegate',
        args: { query: 'Bunu derin düşün', mode: 'deep' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);
  assert.equal(service.activeBrainJob.status, 'running');

  // Second user transcript arrives while brain job is still unresolved
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'İkinci kullanıcı sorusu', finished: true },
    },
  });

  // Verify finalized transcript is emitted and processed
  assert.ok(transcripts.some((t) => t.text === 'İkinci kullanıcı sorusu'));
  assert.equal(service.activeBrainJob.status, 'running');

  resolveBrain({ text: 'bitti' });
  await service.pendingBrainDelegatePromise;
  service.disconnect();
});

// 40. "Analiz ediyor musun?" while unresolved Brain job: finalized transcript received, zero new provider calls, active original job unchanged, excluded from M1
test('40. "Analiz ediyor musun?" while unresolved Brain job: finalized transcript received, zero new provider calls, active original job unchanged, excluded from M1', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  let providerCalls = 0;
  const mockClient = {
    models: {
      async generateContent() {
        providerCalls += 1;
        return brainPromise;
      },
    },
  };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const transcripts = [];
  const automaticTurns = [];

  const mockMemoryManager = {
    buildHotMemoryContext: () => '',
    getStats: () => ({}),
    enqueueAutomaticTurn(u, a, id, hash) {
      automaticTurns.push({ u, a, id, hash });
      return true;
    },
  };

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript(t) { transcripts.push(t); },
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, mockMemoryManager, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
  };

  // 1. Launch Agent job
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_agent_main',
        name: 'brain_delegate',
        args: { query: 'ARVEX mimarisini analiz et', mode: 'agent' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);
  const originalJobId = service.activeBrainJob.id;
  assert.equal(providerCalls, 1);

  // 2. User asks status query while job is unresolved
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Analiz ediyor musun?', finished: true },
    },
  });

  // Finalized transcript received
  assert.ok(transcripts.some((t) => t.text === 'Analiz ediyor musun?'));
  // Zero new provider calls!
  assert.equal(providerCalls, 1);
  // Active original job unchanged
  assert.ok(service.activeBrainJob);
  assert.equal(service.activeBrainJob.id, originalJobId);
  assert.equal(service.activeBrainJob.status, 'running');

  // Complete the model turn for the status query
  service.handleMessage({
    serverContent: {
      modelTurn: { parts: [{ text: 'Evet, analiz devam ediyor.' }] },
      turnComplete: true,
    },
  });

  // Excluded from M1 (zero automatic memory enqueue)
  assert.equal(automaticTurns.length, 0);

  // Cleanup
  resolveBrain({ text: 'Analiz bitti.' });
  await service.pendingBrainDelegatePromise;
  service.disconnect();
});

// 41. "Boş ver, iptal et." finalized transcript immediately aborts provider, clears active job, zero second provider calls, excluded from M1
test('41. "Boş ver, iptal et." finalized transcript immediately aborts provider, clears active job, zero second provider calls, excluded from M1', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  let providerCalls = 0;
  let abortSignalTriggered = false;
  const automaticTurns = [];

  const mockClient = {
    models: {
      async generateContent(params) {
        providerCalls += 1;
        params.abortSignal?.addEventListener('abort', () => {
          abortSignalTriggered = true;
        });
        return brainPromise;
      },
    },
  };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });

  const mockMemoryManager = {
    buildHotMemoryContext: () => '',
    getStats: () => ({}),
    enqueueAutomaticTurn(u, a, id, hash) {
      automaticTurns.push({ u, a, id, hash });
      return true;
    },
  };

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, mockMemoryManager, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
  };

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_agent_cancel',
        name: 'brain_delegate',
        args: { query: 'Uzun analiz başlat', mode: 'agent' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);
  assert.equal(providerCalls, 1);

  // User says "Boş ver, iptal et."
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Boş ver, iptal et.', finished: true },
    },
  });

  // Abort signal fires immediately
  assert.equal(abortSignalTriggered, true);
  // Active job ownership cleared safely
  assert.equal(service.activeBrainJob, null);
  // Zero second provider calls
  assert.equal(providerCalls, 1);

  // Live model answers cancellation: "Tamam, iptal ettim."
  service.handleMessage({
    serverContent: {
      modelTurn: { parts: [{ text: 'Tamam, iptal ettim.' }] },
      turnComplete: true,
    },
  });

  // Must be strictly excluded from M1
  assert.equal(automaticTurns.length, 0);

  // Cleanup
  resolveBrain({ text: 'done' });
  await service.pendingBrainDelegatePromise;
  service.disconnect();
});

// 42. Cancelled provider resolving later produces zero tool responses and zero spoken stale result trigger
test('42. Cancelled provider resolving later produces zero tool responses and zero spoken stale result trigger', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  const mockClient = {
    models: {
      async generateContent() {
        return brainPromise;
      },
    },
  };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const responses = [];

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse(res) { responses.push(res); },
    sendRealtimeInput() {},
  };

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_agent_stale',
        name: 'brain_delegate',
        args: { query: 'Detaylı analiz yap', mode: 'agent' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);

  // User cancels job
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'İptal et', finished: true },
    },
  });

  assert.equal(service.activeBrainJob, null);

  // Provider finishes late
  resolveBrain({ text: 'Geç gelen analiz sonucu.' });
  await service.pendingBrainDelegatePromise;

  // Zero tool responses delivered to session!
  assert.equal(responses.length, 0);
  service.disconnect();
});

// 43. Disconnect after a successful user cancel must NOT log/cancel the same job again as active
test('43. Disconnect after a successful user cancel must NOT log/cancel the same job again as active', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  const mockClient = {
    models: {
      async generateContent() {
        return brainPromise;
      },
    },
  };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
  };

  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_agent_dc',
        name: 'brain_delegate',
        args: { query: 'Derin analiz yap', mode: 'deep' },
      }],
    },
  });

  assert.ok(service.activeBrainJob);

  // User cancels via transcript
  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Vazgeçtim', finished: true },
    },
  });

  assert.equal(service.activeBrainJob, null);

  // Disconnect on app shutdown
  service.disconnect();
  // Must remain null without re-cancelling or throwing
  assert.equal(service.activeBrainJob, null);

  resolveBrain({ text: 'done' });
  await service.pendingBrainDelegatePromise;
});

// 44. Watchdog does NOT trigger while output state is SPEAKING or audio is actively playing
test('44. Watchdog does NOT trigger while output state is SPEAKING or audio is actively playing', async () => {
  let brokenSessionCode = null;
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, {
    responseWatchdogMs: 50,
    allowShortWatchdogForTests: true,
  });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
    close() {},
  };
  service.intentionallyDisconnected = false;

  service.handleBrokenSession = (gen, code) => {
    brokenSessionCode = code;
  };

  // Set audio playing state active
  service.setAudioPlaying(true);
  service.armResponseWatchdog();

  // Wait past watchdog window (70ms > 50ms)
  await new Promise((r) => setTimeout(r, 70));

  // Watchdog was suppressed: session was NOT broken!
  assert.equal(brokenSessionCode, null);
  assert.equal(service.isAudioOutputActive(), true);

  service.setAudioPlaying(false);
  service.disconnect();
});

// 45. Watchdog does NOT trigger during active Brain result delivery
test('45. Watchdog does NOT trigger during active Brain result delivery', async () => {
  let brokenSessionCode = null;
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, {
    responseWatchdogMs: 50,
    allowShortWatchdogForTests: true,
  });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
    close() {},
  };
  service.intentionallyDisconnected = false;

  service.handleBrokenSession = (gen, code) => {
    brokenSessionCode = code;
  };

  // Simulate brain result delivery in progress
  service.brainResultDeliveryInProgress = true;
  service.armResponseWatchdog();

  // Wait past watchdog window
  await new Promise((r) => setTimeout(r, 70));

  // Watchdog was suppressed for brain-result-delivery
  assert.equal(brokenSessionCode, null);

  service.brainResultDeliveryInProgress = false;
  service.disconnect();
});

// 46. Watchdog DOES still trigger for a genuinely stuck ordinary Live turn
test('46. Watchdog DOES still trigger for a genuinely stuck ordinary Live turn', async () => {
  let brokenSessionCode = null;
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, {
    responseWatchdogMs: 50,
    allowShortWatchdogForTests: true,
  });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
    close() {},
  };
  service.intentionallyDisconnected = false;

  service.handleBrokenSession = (gen, code) => {
    brokenSessionCode = code;
  };

  // Normal turn gets stuck: no active brain job, no result delivery, no audio
  assert.equal(service.activeBrainJob, null);
  assert.equal(service.brainResultDeliveryInProgress, false);
  assert.equal(service.isAudioOutputActive(), false);

  service.armResponseWatchdog();
  await new Promise((r) => setTimeout(r, 70));

  // Watchdog fired for genuinely stuck turn!
  assert.equal(brokenSessionCode, 'GEMINI_STUCK_TURN');
  service.disconnect();
});

// 47. Research acknowledgement behavior remains intact
test('47. Research acknowledgement behavior remains intact', () => {
  const instruction = buildLanguageLockedSystemInstruction('tr-TR');
  assert.ok(instruction.includes('brain_delegate (non-blocking)'));
  assert.ok(instruction.includes('IMMEDIATELY provide ONE short, natural spoken acknowledgement'));
  assert.ok(instruction.includes('boş ver'));
});

// 48. Ordinary chat after Brain still uses direct Live
test('48. Ordinary chat after Brain still uses direct Live', async () => {
  let providerCalls = 0;
  const mockClient = {
    models: {
      async generateContent() {
        providerCalls += 1;
        return { text: 'Analiz tamamlandı.' };
      },
    },
  };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });
  const transcripts = [];

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript(t) { transcripts.push(t); },
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
  };

  // Run Brain job
  service.handleMessage({
    toolCall: {
      functionCalls: [{
        id: 'fc_done_1',
        name: 'brain_delegate',
        args: { query: 'Derin düşünce', mode: 'deep' },
      }],
    },
  });

  await service.pendingBrainDelegatePromise;
  assert.equal(providerCalls, 1);
  assert.equal(service.activeBrainJob, null);

  // Ordinary chat: "Bugün nasılsın?"
  assert.equal(BrainRouter.shouldDelegate('Bugün nasılsın?'), false);

  service.handleMessage({
    serverContent: {
      inputTranscription: { text: 'Bugün nasılsın?', finished: true },
    },
  });

  assert.ok(transcripts.some((t) => t.text === 'Bugün nasılsın?'));
  // Zero new provider calls!
  assert.equal(providerCalls, 1);
  assert.equal(service.activeBrainJob, null);
  service.disconnect();
});

// 49. Concurrent user turn while Brain job active logs exactly one diagnostic line
test('49. Concurrent user turn while Brain job active logs exactly one diagnostic line', async () => {
  let resolveBrain;
  const brainPromise = new Promise((resolve) => { resolveBrain = resolve; });
  const mockClient = { models: { async generateContent() { return brainPromise; } } };
  const provider = new BrainProvider({ clientFactory: () => mockClient });
  const brainRouter = new BrainRouter({ provider });

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';

  const loggedLines = [];
  const origLog = console.log;
  console.log = (...args) => {
    loggedLines.push(args.join(' '));
    origLog.apply(console, args);
  };

  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
  }, { buildHotMemoryContext: () => '', getStats: () => ({}) }, { brainRouter });

  service.session = {
    sendToolResponse() {},
    sendRealtimeInput() {},
  };

  try {
    service.handleMessage({
      toolCall: {
        functionCalls: [{
          id: 'fc_concurrent_log',
          name: 'brain_delegate',
          args: { query: 'Detaylı analiz yap', mode: 'agent' },
        }],
      },
    });

    assert.ok(service.activeBrainJob);

    // Simulate concurrent user turn starting
    service.handleMessage({
      serverContent: {
        inputTranscription: { text: 'Neredeyiz?', finished: false },
      },
    });

    const matches = loggedLines.filter((l) => l.includes('concurrent user turn accepted while brain job active'));
    assert.equal(matches.length, 1, `Expected exactly 1 concurrent user turn log line, found ${matches.length}`);
  } finally {
    resolveBrain({ text: 'Tamamlandı.' });
    await service.pendingBrainDelegatePromise;
    service.disconnect();
    console.log = origLog;
    process.env.NODE_ENV = prevNodeEnv;
  }
});

// 50. Canonical project current-stage update supersedes older stage fact safely
test('50. Canonical project current-stage update supersedes older stage fact safely', async () => {
  const vaultDir = createTestVault();
  try {
    const mgr = new MemoryManager({ vaultPath: vaultDir });
    await mgr.initializeVault();

    // 1. Initial stage fact (M5.1)
    const initialStage = await mgr.remember({
      type: 'project',
      subject: 'ARVEX — current stage',
      content: 'Şu anda ARVEX projesinde M5.1 düzeltme, unutma ve kapanış kabulü aşamasındayız.',
      source: 'explicit',
      tags: ['project:ARVEX', 'project-slot:current-stage'],
    });
    assert.ok(initialStage);
    assert.equal(mgr.listActive().length, 1);

    // 2. Canonical v0.4 / v0.5 stage update
    const updatedStage = await mgr.remember({
      type: 'project',
      subject: 'ARVEX — current stage',
      content: 'ARVEX Memory 2.0 ve v0.4 Strong Brain geliştirmeleri tamamlandı ve insan kabul testlerinden geçti. Sıradaki aşama v0.5 geliştirmesidir.',
      source: 'explicit',
      tags: ['project:ARVEX', 'project-slot:current-stage'],
    });
    assert.ok(updatedStage);
    assert.notEqual(updatedStage.id, initialStage.id);

    // Exactly 1 active stage memory remains
    const active = mgr.listActive().filter((m) => m.tags.includes('project-slot:current-stage'));
    assert.equal(active.length, 1);
    assert.equal(active[0].id, updatedStage.id);
    assert.ok(active[0].content.includes('v0.4 Strong Brain'));

    // Old item was archived/superseded
    const archiveFiles = fs.readdirSync(path.join(vaultDir, '90 Archive'));
    assert.ok(archiveFiles.length > 0);
    const archivedContent = fs.readFileSync(path.join(vaultDir, '90 Archive', archiveFiles[0]), 'utf8');
    assert.ok(archivedContent.includes(initialStage.id));
    assert.ok(archivedContent.includes('M5.1'));

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultDir);
  }
});
