/* eslint-disable @typescript-eslint/no-require-imports -- CLI consumes the compiled CommonJS Electron memory runtime. */
// Development-only, explicit human correction repair. Dry-run unless --apply.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
require('dotenv').config({ quiet: true });
const { MemoryManager, MemoryStore, DailyMemory, KnowledgeStore, SecretSanitizer, validProjectName, projectFactIdentity, resolveVaultPath, localDateString, parseMarkdownNote } = require('../dist-electron/electron/memory/index.js');

async function main() {
  const args = process.argv.slice(2);
  const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const entity = validProjectName(option('--entity') || '');
  const milestoneId = option('--milestone-id'); const statusId = option('--status-id');
  const milestone = SecretSanitizer.sanitize(option('--milestone') || '');
  const status = SecretSanitizer.sanitize(option('--status') || '');
  if (!entity || !milestoneId || !statusId || !milestone || !status) throw new Error('Required: --entity --milestone-id --status-id --milestone --status; optional --vault --apply');
  const vaultPath = resolveVaultPath(option('--vault'));
  const store = new MemoryStore(vaultPath);
  const records = await store.readAllMemories();
  const priorMilestone = records.find((item) => item.id === milestoneId && item.type === 'project');
  const priorStatus = records.find((item) => item.id === statusId && item.type === 'project');
  if (!priorMilestone || !priorStatus) throw new Error('Both original PROJECT evidence IDs must exist; repair aborted.');
  if (projectFactIdentity({ type: 'project', content: milestone })?.kind !== 'milestone'
      || projectFactIdentity({ type: 'project', content: status })?.kind !== 'status') throw new Error('Correction must contain separate milestone and current-stage dimensions.');
  const identity = crypto.createHash('sha256').update(JSON.stringify({ entity, milestoneId, statusId, milestone, status })).digest('hex').slice(0, 24);
  const marker = `repair:${identity}`;
  const plan = { entity, evidenceIds: [milestoneId, statusId], milestone, status, action: args.includes('--apply') ? 'apply' : 'dry-run' };
  if (!args.includes('--apply')) { console.log(JSON.stringify(plan, null, 2)); return; }
  const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'arvex-m32-vault-backup-'));
  async function copyBackup(relative) {
    const source = path.resolve(vaultPath, relative);
    if (!source.startsWith(path.resolve(vaultPath) + path.sep)) throw new Error('Backup target outside vault');
    try { const target = path.join(backup, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(source, target); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const relative of [priorMilestone.filePath, priorStatus.filePath, `70 Daily/${localDateString()}.md`, '00 System/knowledge-compiler.json', `80 Knowledge/Projects/${entity}.md`]) await copyBackup(relative);
  // Archive through the existing store; never overwrite a historical PROJECT file.
  const done = records.filter((item) => item.status === 'active' && item.tags.includes(marker));
  if (done.length < 2 && priorStatus.status === 'active') await store.archiveMemory(priorStatus);
  const manager = new MemoryManager({ vaultPath }); await manager.rebuildIndex();
  const corrected = [];
  for (const [content, originalId] of [[milestone, milestoneId], [status, statusId]]) {
    const item = await manager.remember({ type: 'project', subject: `${entity} — correction`, content,
      tags: [`project:${entity}`, 'correction', marker, `corrects:${originalId}`], source: 'explicit', confidence: 1,
      context: `Explicit human-confirmed correction. Original evidence: ${originalId}. Historical record retained.` });
    if (!item) throw new Error('Correction persistence failed');
    corrected.push(item);
  }
  const timestamp = new Date().toISOString();
  const daily = await DailyMemory.appendSession(vaultPath, localDateString(), {
    sessionId: `session_correction_${identity}`, startedAt: timestamp, updatedAt: timestamp, contentFingerprint: identity,
    items: corrected.map((item) => ({ text: `${entity} — Düzeltme: ${item.content}`, category: 'CORRECTION', importance: 'high' })),
  });
  // Clean only invalid compiler-managed derived artifacts; recovery copies precede removal.
  const manifest = await KnowledgeStore.readManifest(vaultPath);
  const cleaned = [];
  if (manifest) {
    for (const [key, entry] of Object.entries(manifest.entities)) {
      if (entry.entityType !== 'PROJECT' || validProjectName(entry.entity)) continue;
      const relative = path.relative(vaultPath, KnowledgeStore.documentPath(vaultPath, entry.entity, 'PROJECT'));
      const file = path.resolve(vaultPath, relative);
      if (!file.startsWith(path.resolve(vaultPath, '80 Knowledge', 'Projects') + path.sep)) throw new Error('Invalid cleanup path');
      try {
        const note = parseMarkdownNote(await fs.readFile(file, 'utf8'));
        if (note.frontmatter.derived !== true) throw new Error('Invalid entity document is not compiler-managed; cleanup aborted');
        await copyBackup(relative); await fs.unlink(file);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      delete manifest.entities[key]; cleaned.push(entry.entity);
    }
    if (cleaned.length) {
      manifest.connections = manifest.connections.filter((connection) => !cleaned.includes(connection.from) && !cleaned.includes(connection.to));
      await KnowledgeStore.writeManifest(vaultPath, manifest);
      await KnowledgeStore.writeConnections(vaultPath, manifest.connections);
    }
  }
  console.log(JSON.stringify({ ...plan, backup, writtenIds: corrected.map((item) => item.id), dailyWritten: daily.written, invalidDerivedCleaned: cleaned }, null, 2));
}
main().catch((error) => { console.error(SecretSanitizer.sanitize(error instanceof Error ? error.message : 'Correction repair failed')); process.exitCode = 1; });
