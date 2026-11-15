import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MemoryItem } from '../../shared/memoryTypes';
import { SecretSanitizer } from './secretSanitizer';
import { TombstoneStore, type ForgetTombstone } from './tombstoneStore';

export type KnowledgeEntityType = 'PROJECT' | 'TOPIC';
export type KnowledgeClaimStatus =
  | 'discussed'
  | 'planned'
  | 'started'
  | 'active'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'superseded';

export interface KnowledgeSourceReference {
  id: string;
  path: string;
  type: string;
  status: string;
  date?: string;
}

export interface KnowledgeClaim {
  text: string;
  status: KnowledgeClaimStatus;
  sourceIds: string[];
}

export interface KnowledgeSection {
  name: string;
  items: KnowledgeClaim[];
}

export interface KnowledgeConnection {
  from: string;
  relation: string;
  to: string;
  sourceIds: string[];
}

export interface KnowledgeDocument {
  knowledgeId: string;
  entity: string;
  entityType: KnowledgeEntityType;
  updatedAt: string;
  compilerVersion: string;
  sourceCount: number;
  sourceFingerprint: string;
  sections: KnowledgeSection[];
  sources: KnowledgeSourceReference[];
}

export interface KnowledgeManifestEntity {
  knowledgeId: string;
  entity: string;
  entityType: KnowledgeEntityType;
  sourceFingerprint: string;
  sourceCount: number;
  outputHash?: string;
  updatedAt: string;
}

export interface KnowledgeManifest {
  version: string;
  updatedAt: string;
  entities: Record<string, KnowledgeManifestEntity>;
  connections?: KnowledgeConnection[];
}

const KNOWLEDGE_ROOT = '80 Knowledge';
const PROJECTS_DIR = 'Projects';
const TOPICS_DIR = 'Topics';
const RECOVERY_DIR = '.recovery';
const CONNECTIONS_FILENAME = 'Connections.md';
const COMPILER_LOCK_FILENAME = 'knowledge-compiler.lock';

const SECTION_ORDER = [
  'Current Status',
  'Purpose',
  'Architecture',
  'Completed Milestones',
  'Active Work',
  'Important Decisions',
  'Open Issues',
  'Next Steps',
  'Timeline',
  'Related Knowledge',
  'History',
];

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function normalizeKnowledgeFilename(name: string): string {
  const safe = name
    .normalize('NFC')
    .replace(/[<>:"/\\|?*]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 80);
  return safe || 'Untitled';
}

function yamlValue(value: string | number | boolean): string {
  return String(value).replace(/[\r\n]+/gu, ' ').trim();
}

function parseFrontmatter(raw: string): { frontmatter: Record<string, unknown>; content: string } {
  const normalized = normalizeLineEndings(raw);
  if (!normalized.startsWith('---')) return { frontmatter: {}, content: normalized.trim() };
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return { frontmatter: {}, content: normalized.trim() };

  const frontmatter: Record<string, unknown> = {};
  for (const line of normalized.slice(4, end).split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!key) continue;
    if (value === 'true') frontmatter[key] = true;
    else if (value === 'false') frontmatter[key] = false;
    else if (value.startsWith('[') && value.endsWith(']')) {
      frontmatter[key] = value.slice(1, -1).split(',').map((entry) => entry.trim()).filter(Boolean);
    } else {
      frontmatter[key] = value.replace(/^['"]|['"]$/gu, '');
    }
  }

  return { frontmatter, content: normalized.slice(end + 4).trim() };
}

function renderFrontmatter(fields: Record<string, string | number | boolean>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}: ${yamlValue(value)}`)
    .join('\n');
}

function sortSections(sections: KnowledgeSection[]): KnowledgeSection[] {
  return [...sections]
    .filter((section) => section.items.length > 0)
    .sort((a, b) => {
      const ai = SECTION_ORDER.indexOf(a.name);
      const bi = SECTION_ORDER.indexOf(b.name);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.name.localeCompare(b.name, 'tr');
    });
}

function renderClaim(claim: KnowledgeClaim): string {
  const text = SecretSanitizer.sanitize(claim.text).replace(/[\r\n]+/gu, ' ').trim();
  const sourceIds = [...new Set(claim.sourceIds)].sort((a, b) => a.localeCompare(b));
  return `- [${claim.status}] ${text}\n  - sources: [${sourceIds.join(', ')}]`;
}

function renderKnowledgeBody(document: KnowledgeDocument): string {
  const sections = sortSections(document.sections);
  const lines: string[] = [`# ${SecretSanitizer.sanitize(document.entity)}`, ''];

  for (const section of sections) {
    lines.push(`## ${SecretSanitizer.sanitize(section.name)}`, '');
    const claims = [...section.items].sort((a, b) => {
      const textOrder = a.text.localeCompare(b.text, 'tr');
      return textOrder || a.status.localeCompare(b.status);
    });
    for (const claim of claims) lines.push(renderClaim(claim), '');
  }

  if (document.sources.length > 0) {
    lines.push('## Sources', '');
    for (const source of [...document.sources].sort((a, b) => a.id.localeCompare(b.id))) {
      const date = source.date ? `; date=${source.date}` : '';
      lines.push(`- ${source.id} (${source.type}, ${source.status}${date}) — ${source.path}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

function renderKnowledgeDocumentWithHash(document: KnowledgeDocument, outputHash: string): string {
  const frontmatter = renderFrontmatter({
    type: 'KNOWLEDGE',
    derived: true,
    knowledge_id: document.knowledgeId,
    entity: document.entity,
    entity_type: document.entityType,
    updated_at: document.updatedAt,
    compiler_version: document.compilerVersion,
    source_count: document.sourceCount,
    source_fingerprint: document.sourceFingerprint,
    output_hash: outputHash,
  });
  return `---\n${frontmatter}\n---\n\n${renderKnowledgeBody(document)}`;
}

export function renderKnowledgeDocument(document: KnowledgeDocument): { content: string; outputHash: string } {
  const withoutHash = renderKnowledgeDocumentWithHash(document, '');
  const outputHash = hashText(withoutHash);
  return { content: renderKnowledgeDocumentWithHash(document, outputHash), outputHash };
}

function renderConnectionsWithHash(connections: KnowledgeConnection[], outputHash: string): string {
  const sorted = [...connections].sort((a, b) => {
    const ak = `${a.from}\u0000${a.relation}\u0000${a.to}`;
    const bk = `${b.from}\u0000${b.relation}\u0000${b.to}`;
    return ak.localeCompare(bk, 'tr');
  });
  const lines = [
    '---',
    renderFrontmatter({
      type: 'KNOWLEDGE_CONNECTIONS',
      derived: true,
      updated_at: new Date().toISOString(),
      output_hash: outputHash,
    }),
    '---',
    '',
    '# Knowledge Connections',
    '',
    'Derived, evidence-backed relationships between knowledge entities.',
    '',
  ];

  for (const connection of sorted) {
    const sourceIds = [...new Set(connection.sourceIds)].sort((a, b) => a.localeCompare(b));
    lines.push(`- ${SecretSanitizer.sanitize(connection.from)} → ${SecretSanitizer.sanitize(connection.relation)} → ${SecretSanitizer.sanitize(connection.to)}`);
    lines.push(`  - sources: [${sourceIds.join(', ')}]`, '');
  }

  return `${lines.join('\n').trim()}\n`;
}

export function renderConnections(connections: KnowledgeConnection[]): { content: string; outputHash: string } {
  const withoutHash = renderConnectionsWithHash(connections, '');
  const outputHash = hashText(withoutHash);
  return { content: renderConnectionsWithHash(connections, outputHash), outputHash };
}

function normalizeForRecordedHash(raw: string): string {
  return normalizeLineEndings(raw).replace(/^output_hash:\s*.*$/m, 'output_hash:');
}

async function atomicWriteFile(targetPath: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tempPath, data, 'utf8');
    try {
      await fs.rename(tempPath, targetPath);
    } catch {
      await fs.copyFile(tempPath, targetPath);
      await fs.unlink(tempPath);
    }
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function backupIfManuallyModified(targetPath: string): Promise<void> {
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    const { frontmatter } = parseFrontmatter(raw);
    const isDerived = frontmatter.derived === true || frontmatter.type === 'KNOWLEDGE' || frontmatter.type === 'KNOWLEDGE_CONNECTIONS';
    const recordedHash = typeof frontmatter.output_hash === 'string' ? frontmatter.output_hash : '';
    const actualHash = hashText(normalizeForRecordedHash(raw));
    if (isDerived && recordedHash && recordedHash === actualHash) return;

    const recoveryPath = path.join(
      path.dirname(targetPath),
      RECOVERY_DIR,
      `${path.basename(targetPath)}.${Date.now()}.bak.md`,
    );
    await fs.mkdir(path.dirname(recoveryPath), { recursive: true });
    await fs.copyFile(targetPath, recoveryPath);
    console.warn(`[MEMORY M3] manual derived document backed up: ${path.relative(path.dirname(path.dirname(targetPath)), recoveryPath)}`);
  } catch {
    // Missing files are normal on first compile; other read errors are handled
    // by the atomic write below rather than leaving a partial document.
  }
}

function parseSourceIdsFromBody(content: string): string[] {
  const ids = new Set<string>();
  for (const match of content.matchAll(/sources:\s*\[([^\]]*)\]/giu)) {
    for (const id of match[1].split(',').map((entry) => entry.trim()).filter(Boolean)) ids.add(id);
  }
  return [...ids];
}

function extractHeading(content: string, fallback: string): string {
  const match = /^#\s+(.+)$/mu.exec(content);
  return match?.[1]?.trim() || fallback;
}

export class KnowledgeStore {
  static root(vaultPath: string): string {
    return path.join(vaultPath, KNOWLEDGE_ROOT);
  }

  static manifestPath(vaultPath: string): string {
    return path.join(vaultPath, '00 System', 'knowledge-compiler.json');
  }

  static compilerLockPath(vaultPath: string): string {
    return path.join(vaultPath, '00 System', COMPILER_LOCK_FILENAME);
  }

  /**
   * Serializes complete compiler runs across Electron and the manual Node CLI.
   * The manifest is read and written while held, so a waiting compiler always
   * re-evaluates the freshly persisted fingerprint instead of duplicating a
   * Vertex request for the same entity.
   */
  static async withCompilerLock<T>(
    vaultPath: string,
    operation: () => Promise<T>,
    options: { timeoutMs?: number; retryMs?: number } = {},
  ): Promise<T> {
    const timeoutMs = Math.max(1_000, options.timeoutMs ?? 75_000);
    const retryMs = Math.max(25, options.retryMs ?? 100);
    const lockPath = this.compilerLockPath(vaultPath);
    const deadline = Date.now() + timeoutMs;
    let waited = false;

    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    for (;;) {
      try {
        const handle = await fs.open(lockPath, 'wx');
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
        } finally {
          await handle.close();
        }
        break;
      } catch (error: unknown) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : '';
        if (code !== 'EEXIST') throw error;
        // A CLI can be terminated after its bounded timeout before its async
        // finally block runs. Recover only a lock whose recorded owner is no
        // longer alive; never steal a lock from a healthy compiler process.
        let ownerAlive = true;
        try {
          const raw = await fs.readFile(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            try {
              process.kill(parsed.pid, 0);
            } catch (ownerError: unknown) {
              const ownerCode = typeof ownerError === 'object' && ownerError !== null && 'code' in ownerError
                ? String((ownerError as { code?: unknown }).code)
                : '';
              ownerAlive = ownerCode === 'EPERM';
            }
          }
          if (typeof parsed.createdAt === 'string') {
            const ageMs = Date.now() - new Date(parsed.createdAt).getTime();
            if (Number.isFinite(ageMs) && ageMs > 5 * 60_000) {
              ownerAlive = false;
            }
          }
        } catch {
          // A lock being created concurrently is treated as live until the
          // next polling pass rather than risking an unsafe removal.
        }
        if (!ownerAlive) {
          console.warn('[MEMORY M3] recovered stale compiler lock');
          await fs.rm(lockPath, { force: true }).catch(() => undefined);
          continue;
        }
        if (!waited) {
          waited = true;
          console.log('[MEMORY M3] compile lock busy; waiting for active compile');
        }
        if (Date.now() >= deadline) throw new Error('Knowledge compiler lock timed out.');
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(retryMs, Math.max(1, deadline - Date.now()))));
      }
    }

    try {
      return await operation();
    } finally {
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
    }
  }

  static documentPath(vaultPath: string, entity: string, entityType: KnowledgeEntityType): string {
    const directory = entityType === 'PROJECT' ? PROJECTS_DIR : TOPICS_DIR;
    return path.join(this.root(vaultPath), directory, `${normalizeKnowledgeFilename(entity)}.md`);
  }

  static connectionsPath(vaultPath: string): string {
    return path.join(this.root(vaultPath), CONNECTIONS_FILENAME);
  }

  static async ensureStructure(vaultPath: string): Promise<void> {
    await fs.mkdir(path.join(this.root(vaultPath), PROJECTS_DIR), { recursive: true });
    await fs.mkdir(path.join(this.root(vaultPath), TOPICS_DIR), { recursive: true });
  }

  static async readManifest(vaultPath: string): Promise<KnowledgeManifest | null> {
    try {
      const raw = await fs.readFile(this.manifestPath(vaultPath), 'utf8');
      const parsed = JSON.parse(raw) as KnowledgeManifest;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'string' || !parsed.entities) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  static async writeManifest(vaultPath: string, manifest: KnowledgeManifest): Promise<void> {
    await atomicWriteFile(this.manifestPath(vaultPath), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  static async writeDocument(vaultPath: string, document: KnowledgeDocument): Promise<{ filePath: string; outputHash: string }> {
    await this.ensureStructure(vaultPath);
    const filePath = this.documentPath(vaultPath, document.entity, document.entityType);
    const rendered = renderKnowledgeDocument(document);
    await backupIfManuallyModified(filePath);
    await atomicWriteFile(filePath, rendered.content);
    return { filePath, outputHash: rendered.outputHash };
  }

  static async writeConnections(vaultPath: string, connections: KnowledgeConnection[]): Promise<{ filePath: string; outputHash: string } | null> {
    if (connections.length === 0) return null;
    await this.ensureStructure(vaultPath);
    const filePath = this.connectionsPath(vaultPath);
    const rendered = renderConnections(connections);
    await backupIfManuallyModified(filePath);
    await atomicWriteFile(filePath, rendered.content);
    return { filePath, outputHash: rendered.outputHash };
  }

  static filterKnowledgeContent(content: string, tombstones: ForgetTombstone[]): string {
    return filterKnowledgeContent(content, tombstones);
  }

  static async readIndexedKnowledge(vaultPath: string, tombstones?: ForgetTombstone[]): Promise<MemoryItem[]> {
    const directories = [
      path.join(this.root(vaultPath), PROJECTS_DIR),
      path.join(this.root(vaultPath), TOPICS_DIR),
    ];
    const files: Array<{ absolutePath: string; relativePath: string }> = [];
    for (const directory of directories) {
      try {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          files.push({
            absolutePath: path.join(directory, entry.name),
            relativePath: path.relative(vaultPath, path.join(directory, entry.name)),
          });
        }
      } catch {
        // Optional derived directories may not exist yet.
      }
    }

    try {
      const connectionsPath = this.connectionsPath(vaultPath);
      await fs.access(connectionsPath);
      files.push({ absolutePath: connectionsPath, relativePath: path.relative(vaultPath, connectionsPath) });
    } catch {
      // No connections file is a valid initial state.
    }

    const activeTombstones = tombstones ?? await TombstoneStore.load(vaultPath).catch(() => []);

    const items: MemoryItem[] = [];
    for (const file of files) {
      try {
        const raw = await fs.readFile(file.absolutePath, 'utf8');
        const parsed = parseFrontmatter(raw);
        if (parsed.frontmatter.derived !== true) continue;
        const knowledgeId = typeof parsed.frontmatter.knowledge_id === 'string'
          ? parsed.frontmatter.knowledge_id
          : (file.relativePath.endsWith(CONNECTIONS_FILENAME) ? 'knowledge:connections' : '');
        if (!knowledgeId) continue;
        const entity = typeof parsed.frontmatter.entity === 'string'
          ? parsed.frontmatter.entity
          : extractHeading(parsed.content, path.basename(file.relativePath, '.md'));
        const updatedAt = typeof parsed.frontmatter.updated_at === 'string'
          ? parsed.frontmatter.updated_at
          : new Date().toISOString();

        const content = activeTombstones.length > 0
          ? filterKnowledgeContent(parsed.content, activeTombstones)
          : parsed.content;
        if (!content) continue;

        const sourceIds = parseSourceIdsFromBody(content);
        items.push({
          id: knowledgeId,
          type: 'episodic',
          subject: `${entity} knowledge`,
          content,
          context: sourceIds.length > 0 ? `Derived from ${sourceIds.length} canonical source(s).` : undefined,
          createdAt: updatedAt,
          updatedAt,
          status: 'active',
          confidence: 1,
          tags: ['knowledge', 'derived', entity.toLocaleLowerCase('tr-TR')],
          source: 'derived',
          filePath: file.relativePath,
        });
      } catch (error) {
        console.warn(`[MEMORY M3] skipped unreadable knowledge file: ${file.relativePath}`);
        if (error instanceof Error) console.warn(`[MEMORY M3] error type=${error.name}`);
      }
    }
    return items;
  }
}

export function filterKnowledgeContent(content: string, tombstones: ForgetTombstone[]): string {
  if (!tombstones || tombstones.length === 0 || !content) return content;
  // Source-aware sealing: a derived claim or source line that comes only from a
  // forgotten canonical item is removed even when its wording is paraphrased.
  const forgottenIds = new Set(tombstones.flatMap((tombstone) => tombstone.sourceItemIds ?? []));
  const claimSourceIds = (line: string | undefined): string[] => {
    const match = line ? /^\s+-\s+sources:\s*\[([^\]]*)\]/u.exec(line) : null;
    return match ? match[1]!.split(',').map((id) => id.trim()).filter(Boolean) : [];
  };
  const lines = content.split(/\r?\n/gu);
  const result: string[] = [];
  let skippingClaim = false;
  let claimsBefore = 0;
  let claimsKept = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*-\s+\[[a-z]+\]\s+/u.test(line)) {
      claimsBefore += 1;
      const claimText = line.replace(/^\s*-\s+\[[a-z]+\]\s+/u, '').trim();
      const sources = claimSourceIds(lines[i + 1]);
      const onlyForgottenSources = sources.length > 0 && sources.every((id) => forgottenIds.has(id));
      if (
        onlyForgottenSources
        || TombstoneStore.matchesTombstone(claimText, tombstones)
        // Derived presentation of a forgotten project ENTITY (project_entity scope only).
        || TombstoneStore.mentionsForgottenProjectEntity(claimText, tombstones)
      ) {
        skippingClaim = true;
        continue;
      } else {
        skippingClaim = false;
        claimsKept += 1;
      }
    } else if (skippingClaim && /^\s+-\s+sources:/u.test(line)) {
      continue;
    } else {
      skippingClaim = false;
      // "## Sources" entry of a forgotten item: "- mem_x (type, status) — <path>"
      const sourceEntry = /^\s*-\s+(\S+)\s+\(/u.exec(line);
      if (sourceEntry && (forgottenIds.has(sourceEntry[1]!) || TombstoneStore.mentionsForgottenProjectEntity(line, tombstones))) continue;
    }
    result.push(line);
  }
  // Every claim was forgotten: do not leave a document shell ("# SİLTES")
  // that would still expose the forgotten entity by name.
  if (claimsBefore > 0 && claimsKept === 0) return '';
  return result.join('\n').trim();
}

export const KNOWLEDGE_PATHS = {
  root: KNOWLEDGE_ROOT,
  projects: path.join(KNOWLEDGE_ROOT, PROJECTS_DIR),
  topics: path.join(KNOWLEDGE_ROOT, TOPICS_DIR),
  connections: path.join(KNOWLEDGE_ROOT, CONNECTIONS_FILENAME),
} as const;
