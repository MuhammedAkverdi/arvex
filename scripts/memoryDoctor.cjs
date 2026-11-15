/* eslint-disable @typescript-eslint/no-require-imports */
const { config: loadEnv } = require('dotenv');
const { MemoryDoctor, MemoryManager, resolveVaultPath } = require('../dist-electron/electron/memory/index.js');

loadEnv({ quiet: true });

const args = new Set(process.argv.slice(2));
const json = args.has('--json');
const fixSafe = args.has('--fix-safe');
const vaultPath = resolveVaultPath();

async function main() {
  // Rebuilding this existing in-memory cache is read-only. Doctor itself has
  // no Vertex client and never performs a model call.
  const manager = new MemoryManager({ vaultPath });
  await manager.rebuildIndex();
  const doctor = new MemoryDoctor({
    vaultPath,
    indexProvider: async () => manager.listActive(),
    indexRebuilder: async () => manager.rebuildIndex(),
  });
  const report = await doctor.scan({ fixSafe });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[MEMORY DOCTOR] vault=${report.vaultPath}`);
    console.log(`[MEMORY DOCTOR] mode=${report.fixSafe ? 'fix-safe' : 'read-only'} files=${report.filesScanned} records=${report.recordsScanned} vertex_calls=${report.vertexCalls}`);
    if (report.index) console.log(`[MEMORY DOCTOR] index expected=${report.index.expected} indexed=${report.index.indexed} missing=${report.index.missing.length} extra=${report.index.extra.length}`);
    for (const item of report.issues) {
      const location = item.relativePath ? ` path=${item.relativePath}` : '';
      console.log(`[MEMORY DOCTOR] ${item.severity.toUpperCase()} ${item.code}${location}: ${item.message}`);
    }
    for (const fix of report.safeFixes) console.log(`[MEMORY DOCTOR] safe fix: ${fix}`);
    console.log(`[MEMORY DOCTOR] result=${report.healthy ? 'healthy' : 'issues-found'}`);
  }

  process.exitCode = report.healthy ? 0 : 1;
}

main().catch(() => {
  if (json) console.log(JSON.stringify({ healthy: false, vertexCalls: 0, error: 'doctor failed safely' }));
  else console.error('[MEMORY DOCTOR] failed safely');
  process.exitCode = 1;
});
