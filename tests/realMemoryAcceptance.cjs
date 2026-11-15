// Opt-in real Electron app/API test. Uses typed Live input plus the finalized
// transcript event, not a microphone or a simulated API. Does not touch the user's vault.
// Run: node node_modules/electron/cli.js tests/realMemoryAcceptance.cjs write|restart
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
require('dotenv').config({ quiet: true });
const { ARVEX_CONFIG } = require('../dist-electron/shared/arvexConfig.js');
const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');
const { MemoryManager } = require('../dist-electron/electron/memory/memoryManager.js');

const phase = process.argv[2];
assert.ok(['write', 'restart'].includes(phase), 'Specify write or restart');
const evidenceDir = path.resolve(process.env.ARVEX_ACCEPTANCE_EVIDENCE_DIR || path.join(__dirname, '../acceptance-evidence/accepted'));
const vaultPath = path.join(evidenceDir, 'isolated-vault');
process.env.ARVEX_VAULT_PATH = vaultPath;
fs.mkdirSync(evidenceDir, { recursive: true });
// Isolate test cache, and use software rendering where this host's GPU process fails.
const testProfile = path.join(evidenceDir, 'electron-profile');
fs.mkdirSync(testProfile, { recursive: true });
app.setPath('userData', testProfile);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('in-process-gpu');
// Electron CLI uses this test entry's directory; load the real app's asset root.
app.getAppPath = () => path.resolve(__dirname, '..');
let service;
let currentTurn;
const turns = [];
const logs = [];
let classifierApiRequests = 0;
let localPrefilterSkips = 0;
const originalLog = console.log;
console.log = (...args) => {
  const line = args.map(String).join(' ');
  logs.push(line);
  if (line.includes('[MEMORY PERF] classifier started:') || line.includes('[MEMORY M1] classifier API started:')) classifierApiRequests++;
  if (line.includes('[MEMORY M1] prefilter: SKIP') || line.includes('automatic prefilter: SKIP')) localPrefilterSkips++;
  originalLog(...args);
};
const originalConnect = GeminiLiveService.prototype.connect;
GeminiLiveService.prototype.connect = async function () {
  service = this;
  return originalConnect.call(this);
};
const originalHandle = GeminiLiveService.prototype.handleMessage;
GeminiLiveService.prototype.handleMessage = function (message) {
  if (currentTurn) {
    for (const call of message.toolCall?.functionCalls || []) currentTurn.calls.push(call);
    const content = message.serverContent;
    if (content?.modelTurn?.parts?.some(p => p.inlineData?.mimeType?.startsWith('audio/')) && !currentTurn.calls.length) currentTurn.audioBeforeRecall = true;
    currentTurn.answer += content?.outputTranscription?.text || '';
    if (content?.turnComplete) currentTurn.complete = true;
  }
  originalHandle.call(this, message);
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, description) {
  const deadline = Date.now() + 35000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timeout: ${description}`);
    await delay(50);
  }
}
async function turn(text) {
  await until(() => service?.session && !service.connecting, 'connected session');
  currentTurn = { text, calls: [], answer: '', audioBeforeRecall: false, complete: false };
  // Same finalized-transcript handler as the app; typed test input is explicitly labeled.
  service.handleMessage({ serverContent: { inputTranscription: { text, finished: true } } });
  service.session.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
  await until(() => currentTurn.complete, 'Live turn completion');
  if (service.pendingMemoryWrite) await service.pendingMemoryWrite;
  await service.memoryManager.waitForAutomaticMemoryIdle();
  await until(() => service.session && !service.connecting, 'post-write session');
  turns.push(currentTurn);
  console.log('ACCEPTANCE_TURN', JSON.stringify(currentTurn));
  currentTurn = null;
  // Emulate beginning the next turn's transcript; never sends or modifies mic audio.
  service.currentUserTranscriptBuffer = '';
  service.currentInterimTranscript = '';
  service.turnMemoryProcessed = false;
}

require('../dist-electron/electron/main.js');
app.whenReady().then(async () => {
  try {
    await until(() => BrowserWindow.getAllWindows()[0]?.webContents && !BrowserWindow.getAllWindows()[0].webContents.isLoading(), 'real ARVEX window');
    const win = BrowserWindow.getAllWindows()[0];
    const connection = await win.webContents.executeJavaScript('window.arvex.connect()');
    assert.equal(connection.ok, true, connection.error);
    assert.equal(service.memoryManager.buildContext(), '');
    if (phase === 'write') {
      assert.equal(service.memoryManager.listActive().length, 0, 'Start with no active memories');
      await turn("Ben YTÜ'de okuyorum.");
      const saved = service.memoryManager.listActive().find(m => m.source === 'automatic' && /YTÜ|Yıldız/i.test(m.content));
      assert.ok(saved, 'Real automatic classification must write a memory');
      assert.equal(saved.type, 'profile');
      assert.equal(saved.source, 'automatic');
      const before = service.memoryManager.listActive().length;
      for (const text of ['Merhaba.', 'Nasılsın?', 'Ben de iyiyim, teşekkür ederim.', 'Güzel bir gün geçiriyorum.', 'Benim adım ne?', 'WebSocket nedir?']) await turn(text);
      assert.equal(service.memoryManager.listActive().length, before);
      await turn('Benim adım Ali. Bunu kaydet.');
      const name = service.memoryManager.listActive().find(m => m.source === 'explicit' && m.content.includes('Benim adım Ali'));
      assert.ok(name);
      const bytes = fs.readFileSync(path.join(vaultPath, name.filePath));
      assert.ok(bytes.toString('utf8').includes('Benim adım Ali'));
      assert.ok(bytes.includes(Buffer.from('Benim adım Ali', 'utf8')));
    } else {
      assert.equal(service.memoryManager.listActive().length, 2, 'Fresh Electron process must index both persisted facts');
      const hotMemory = service.memoryManager.buildHotMemoryContext();
      assert.match(hotMemory, /YTÜ|Yıldız/i);
      await turn('Nerede okuyorum?');
      assert.match(turns.at(-1).answer, /YTÜ|Yıldız/i);
      assert.equal(turns.at(-1).audioBeforeRecall, false, 'Hot-memory profile answer should not wait for a recall tool');
      await turn('Merhaba. Benim adım ne?');
      assert.match(turns.at(-1).answer, /Ali/);
    }
    const report = { phase, testInput: 'typed Live input + finalized transcript event in the real Electron app; microphone acceptance remains human', classifierModel: ARVEX_CONFIG.memoryModel, classifierApiRequests, localPrefilterSkips, startupMemoryContext: '', startupHotMemory: service.memoryManager.buildHotMemoryContext(), turns, activeMemories: service.memoryManager.listActive(), logs };
    fs.writeFileSync(path.join(evidenceDir, `${phase}.json`), JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log('REAL_APP_ACCEPTANCE_PASS', phase);
    service.disconnect();
    app.exit(0);
  } catch (error) {
    console.error('REAL_APP_ACCEPTANCE_FAILED', error);
    app.exit(1);
  }
});
