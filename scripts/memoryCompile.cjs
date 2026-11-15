/* eslint-disable @typescript-eslint/no-require-imports */
/* M3 manual compiler command. This intentionally operates on the configured
 * canonical vault; automated tests and the real probe use isolated vaults. */
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const {
  KnowledgeCompiler,
  resolveVaultPath,
} = require('../dist-electron/electron/memory/index.js');

const DEFAULT_TIMEOUT_MS = 75_000;

function keepProcessAlive() {
  // Some SDK network promises do not retain a Node event-loop handle. The
  // lease is deliberately referenced so this CLI cannot exit mid-compile.
  const timer = setInterval(() => {}, 1_000);
  return () => clearInterval(timer);
}

async function withTimeout(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Manual compiler time budget exceeded.')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function hasIncompleteWrite(run, dryRun) {
  return !dryRun && run.results.some((result) => result.dirty && !result.failure && !result.written);
}

async function runManualCompile({ compiler, dryRun = false, timeoutMs = DEFAULT_TIMEOUT_MS, retainProcess = keepProcessAlive }) {
  const release = retainProcess();
  try {
    const run = await withTimeout(compiler.compileAll({ dryRun }), timeoutMs);
    const failed = run.results.some((result) => result.failure) || hasIncompleteWrite(run, dryRun);
    return { run, exitCode: failed ? 1 : 0, reason: failed ? 'compile did not persist every dirty result' : undefined };
  } finally {
    release();
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const vaultPath = resolveVaultPath();
  const compiler = new KnowledgeCompiler({ vaultPath });
  const outcome = await runManualCompile({ compiler, dryRun });
  const { run } = outcome;
  console.log(JSON.stringify({
    command: 'memory:compile',
    dryRun,
    vaultPath,
    sourceCount: run.sourceCount,
    entityCandidates: run.entityCandidates,
    dirtyEntities: run.dirtyEntities,
    results: run.results.map((result) => ({
      entity: result.entity,
      entityType: result.entityType,
      skipped: result.skipped,
      requestAttempted: result.requestAttempted,
      latencyMs: result.latencyMs,
      inputSourceCount: result.inputSourceCount,
      claimsGenerated: result.claimsGenerated,
      claimsValidated: result.claimsValidated,
      claimsRejected: result.claimsRejected,
      connectionsValidated: result.connectionsValidated,
      written: result.written,
      filePath: result.filePath,
      failure: result.failure,
    })),
    manifestWritten: run.manifestWritten,
    completed: outcome.exitCode === 0,
    failure: outcome.reason,
    keyExposed: false,
  }, null, 2));
  process.exitCode = outcome.exitCode;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({
      command: 'memory:compile',
      request: 'failure',
      reason: error instanceof Error ? error.message : 'unknown compiler failure',
      keyExposed: false,
    }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = { runManualCompile, withTimeout };
