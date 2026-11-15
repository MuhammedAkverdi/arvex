// Opt-in real classifier check for M1. This does not write to any vault.
// Run after `npm run build` with a valid GEMINI_API_KEY in .env.
const assert = require('node:assert/strict');
require('dotenv').config({ quiet: true });

const { ARVEX_CONFIG } = require('../dist-electron/shared/arvexConfig.js');
const { MemoryClassifier } = require('../dist-electron/electron/memory/memoryClassifier.js');

const input = 'Bölümüm mekatronik mühendisliği. 1. sınıfa geçtim.';

async function main() {
  assert.equal(ARVEX_CONFIG.memoryModel, 'gemini-3.8-flash');
  assert.ok(process.env.GEMINI_API_KEY, 'GEMINI_API_KEY is required for the real classifier check');

  const result = await MemoryClassifier.evaluateTurn(input, 'Anladım.', process.env.GEMINI_API_KEY);
  const memories = result.memories || (result.shouldRemember ? [result] : []);
  assert.equal(result.shouldRemember, true, 'Classifier must accept the durable turn');
  assert.equal(memories.length, 2, 'Classifier must return exactly the two asserted facts');

  const serialized = memories.map((memory) => `${memory.subject} ${memory.memory}`).join(' ');
  assert.match(serialized, /mekatronik/i, 'Department fact is missing');
  assert.match(serialized, /(?:1\.?\s*sınıf|birinci\s*sınıf)/i, 'Class/year fact is missing');
  assert.ok(!/üniversite|university|istanbul|yaş/i.test(serialized), 'Classifier invented a third fact');
  assert.ok(memories.every((memory) => memory.confidence >= 0.7));

  console.log(JSON.stringify({
    model: ARVEX_CONFIG.memoryModel,
    shouldRemember: result.shouldRemember,
    classifierCandidateCount: result.classifierCandidateCount,
    acceptedMemories: memories.map((memory) => ({
      type: memory.type,
      subject: memory.subject,
      memory: memory.memory,
      confidence: memory.confidence,
    })),
  }, null, 2));
}

main().catch(() => {
  console.error('REAL_MEMORY_M1_CLASSIFIER_FAILED');
  process.exitCode = 1;
});
