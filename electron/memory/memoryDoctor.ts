import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { MemoryItem } from '../../shared/memoryTypes';
import { KnowledgeStore, type KnowledgeManifest, type KnowledgeManifestEntity } from './knowledgeStore';
import {
  KnowledgeCompiler,
  collectKnowledgeRelatedSources,
  computeKnowledgeSourceFingerprint,
  type KnowledgeSourceRecord,
} from './knowledgeCompiler';
import { parseMarkdownNote } from './memoryStore';
import { projectFactIdentity, validProjectName } from './projectFacts';
import { RuleStore, parseRulesMarkdown } from './ruleStore';
import { SecretSanitizer } from './secretSanitizer';
import { TombstoneStore } from './tombstoneStore';
import { isPathInsideVault, resolveVaultRelativePath } from './vaultPath';

type DoctorSeverity = 'info' | 'warning' | 'error';
type DoctorFix = 'remove-temp' | 'remove-stale-lock' | 'rebuild-manifest' | 'rebuild-index';

export interface MemoryDoctorIssue {
  code: string;
  severity: DoctorSeverity;
  message: string;
  relativePath?: string;
  fixable?: boolean;
  fix?: DoctorFix;
}

export interface MemoryDoctorReport {
  vaultPath: string;
  readOnly: boolean;
  fixSafe: boolean;
  healthy: boolean;
  filesScanned: number;
  recordsScanned: number;
  activeRecords: number;
  issues: MemoryDoctorIssue[];
  safeFixes: string[];
  vertexCalls: 0;
  generatedAt: string;
  index?: { expected: number; indexed: number; missing: string[]; extra: string[] };
}

export interface MemoryDoctorOptions {
  vaultPath: string;
  now?: () => Date;
  indexProvider?: () => Promise<MemoryItem[]>;
  indexRebuilder?: () => Promise<void>;
}

interface DoctorRecord {
  item: MemoryItem;
  raw: string;
  relativePath: string;
  frontmatter: Record<string, unknown>;
}

interface DailyFileInfo {
  raw: string;
  relativePath: string;
  date: string;
  sourceId: string;
  sessionIds: string[];
}

const MEMORY_DIRS = ['10 Profile', '20 People', '30 Projects', '40 Decisions', '50 Tasks', '60 Preferences', '90 Archive'] as const;
const VALID_TYPES = new Set(['profile', 'preference', 'person', 'project', 'decision', 'task', 'episodic']);
const VALID_STATUSES = new Set(['active', 'superseded', 'archived']);
const VALID_SOURCES = new Set(['explicit', 'automatic', 'manual', 'derived']);

function normalize(value: string): string {
  return value.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function relative(vaultPath: string, target: string): string {
  return path.relative(vaultPath, target).replace(/\\/gu, '/');
}

function issue(
  issues: MemoryDoctorIssue[],
  code: string,
  severity: DoctorSeverity,
  message: string,
  relativePath?: string,
  fix?: DoctorFix,
): void {
  issues.push({ code, severity, message, relativePath, fixable: Boolean(fix), fix });
}

async function walkMarkdown(directory: string, root: string): Promise<string[]> {
  const result: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (!isPathInsideVault(root, target)) continue;
    if (entry.isDirectory()) result.push(...await walkMarkdown(target, root));
    else if (entry.isFile() && entry.name.toLocaleLowerCase('en-US').endsWith('.md')) result.push(target);
  }
  return result;
}

async function walkFiles(directory: string, root: string): Promise<string[]> {
  const result: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (!isPathInsideVault(root, target)) continue;
    if (entry.isDirectory()) result.push(...await walkFiles(target, root));
    else if (entry.isFile()) result.push(target);
  }
  return result;
}

function hasClosedFrontmatter(raw: string): boolean {
  return /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u.test(raw);
}

function headingAndBody(content: string, filename: string): { subject: string; body: string } {
  const heading = /^#\s+(.+)$/mu.exec(content)?.[1]?.trim() || filename.replace(/\.md$/iu, '');
  const body = content.replace(/^#\s+[^\n]+\n*/mu, '').split(/\n##\s+Context/iu)[0].trim();
  return { subject: heading, body };
}

function parseSourceIds(raw: string): string[] {
  const ids = new Set<string>();
  for (const match of raw.matchAll(/sources:\s*\[([^\]]*)\]/giu)) {
    for (const id of match[1].split(',').map((value) => value.trim()).filter(Boolean)) ids.add(id);
  }
  return [...ids];
}

function auditTextWithoutSafeMetadata(raw: string): string {
  // Daily session IDs and content fingerprints are structural metadata, not
  // credentials. The shared sanitizer intentionally treats `session_id:` as
  // sensitive in model-bound text, so remove only these exact metadata lines
  // before a Doctor-only secret audit.
  return raw
    .replace(/^session_id:\s*\S+$/gmu, '')
    .replace(/^content_fingerprint:\s*\S+$/gmu, '');
}

function parseDaily(raw: string, filePath: string, vaultPath: string): DailyFileInfo | null {
  const filenameDate = /^(\d{4}-\d{2}-\d{2})\.md$/u.exec(path.basename(filePath))?.[1];
  const frontmatterDate = /^date:\s*(\d{4}-\d{2}-\d{2})$/mu.exec(raw)?.[1];
  const date = frontmatterDate || filenameDate || '';
  const sessionIds = [...raw.matchAll(/^session_id:\s*(\S+)$/gmu)].map((match) => match[1]);
  if (!date) return null;
  return {
    raw,
    relativePath: relative(vaultPath, filePath),
    date,
    sessionIds,
    sourceId: `daily:${date}:${sessionIds.join(',') || 'legacy'}`.slice(0, 180),
  };
}

function manifestKey(entityType: string, entity: string): string {
  return `${entityType}:${normalize(entity).replace(/\s+/gu, '-')}`;
}

function isAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
    return code === 'EPERM';
  }
}

function manifestEntityFromFrontmatter(fields: Record<string, unknown>): KnowledgeManifestEntity | null {
  if (typeof fields.knowledge_id !== 'string' || typeof fields.entity !== 'string' || typeof fields.entity_type !== 'string'
    || typeof fields.source_fingerprint !== 'string' || typeof fields.updated_at !== 'string') return null;
  const entityType = fields.entity_type === 'TOPIC' || fields.entity_type === 'PROJECT' ? fields.entity_type : null;
  if (!entityType) return null;
  const sourceCount = typeof fields.source_count === 'number' ? fields.source_count : Number(fields.source_count);
  if (!Number.isFinite(sourceCount)) return null;
  return {
    knowledgeId: fields.knowledge_id,
    entity: fields.entity,
    entityType,
    sourceFingerprint: fields.source_fingerprint,
    sourceCount,
    outputHash: typeof fields.output_hash === 'string' ? fields.output_hash : undefined,
    updatedAt: fields.updated_at,
  };
}

async function readJsonFile(filePath: string): Promise<unknown | null> {
  try { return JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown; } catch { return null; }
}

export class MemoryDoctor {
  readonly vaultPath: string;
  private readonly now: () => Date;
  private readonly indexProvider?: () => Promise<MemoryItem[]>;
  private readonly indexRebuilder?: () => Promise<void>;

  constructor(options: MemoryDoctorOptions) {
    this.vaultPath = path.resolve(options.vaultPath);
    this.now = options.now ?? (() => new Date());
    this.indexProvider = options.indexProvider;
    this.indexRebuilder = options.indexRebuilder;
  }

  async scan(options: { fixSafe?: boolean } = {}): Promise<MemoryDoctorReport> {
    const fixSafe = options.fixSafe === true;
    const initial = await this.scanOnce();
    if (!fixSafe) return { ...initial, fixSafe: false, readOnly: true };

    const applied: string[] = [];
    for (const item of initial.issues) {
      if (item.fix === 'remove-temp' && item.relativePath) {
        const target = resolveVaultRelativePath(this.vaultPath, item.relativePath);
        await fs.rm(target, { force: true });
        applied.push(`removed ${item.relativePath}`);
      }
      if (item.fix === 'remove-stale-lock' && item.relativePath) {
        const target = resolveVaultRelativePath(this.vaultPath, item.relativePath);
        await fs.rm(target, { force: true });
        applied.push(`removed stale lock ${item.relativePath}`);
      }
    }

    if (initial.issues.some((item) => item.fix === 'rebuild-manifest')) {
      if (await this.rebuildManifestFromDocuments()) applied.push('rebuilt knowledge compiler manifest');
    }
    if (initial.issues.some((item) => item.fix === 'rebuild-index') && this.indexRebuilder) {
      await this.indexRebuilder();
      applied.push('rebuilt in-memory memory index');
    }

    const after = await this.scanOnce();
    return {
      ...after,
      fixSafe: true,
      readOnly: false,
      safeFixes: applied,
      generatedAt: this.now().toISOString(),
    };
  }

  private async scanOnce(): Promise<MemoryDoctorReport> {
    const issues: MemoryDoctorIssue[] = [];
    const files = new Set<string>();
    const records: DoctorRecord[] = [];
    const dailyFiles: DailyFileInfo[] = [];
    const canonicalIds = new Set<string>();
    let activeRecords = 0;

    const rootExists = fsSync.existsSync(this.vaultPath);
    if (!rootExists) issue(issues, 'vault-missing', 'error', 'Canonical vault does not exist.');

    for (const directory of MEMORY_DIRS) {
      const dirPath = resolveVaultRelativePath(this.vaultPath, directory);
      if (!fsSync.existsSync(dirPath)) {
        issue(issues, 'canonical-directory-missing', 'warning', `Canonical directory is missing: ${directory}`, directory);
        continue;
      }
      for (const filePath of await walkMarkdown(dirPath, this.vaultPath)) {
        files.add(filePath);
        await this.inspectMemoryFile(filePath, directory, records, issues);
      }
    }

    const dailyPath = resolveVaultRelativePath(this.vaultPath, '70 Daily');
    for (const filePath of await walkMarkdown(dailyPath, this.vaultPath)) {
      if (files.has(filePath)) continue;
      files.add(filePath);
      const raw = await fs.readFile(filePath, 'utf8').catch(() => '');
      const note = parseMarkdownNote(raw);
      if (note.frontmatter.type === 'episodic' && typeof note.frontmatter.id === 'string' && note.frontmatter.id.trim()) {
        await this.inspectMemoryFile(filePath, '70 Daily', records, issues);
        continue;
      }
      const parsed = parseDaily(raw, filePath, this.vaultPath);
      if (!parsed) {
        issue(issues, 'daily-date-invalid', 'error', 'Daily filename/frontmatter does not contain a valid date.', relative(this.vaultPath, filePath));
        continue;
      }
      dailyFiles.push(parsed);
      const frontmatter = parseMarkdownNote(raw).frontmatter;
      if (frontmatter.type !== 'DAILY') {
        const legacy = /^#\s+\d{4}-\d{2}-\d{2}/mu.test(raw);
        issue(issues, legacy ? 'daily-legacy-format' : 'daily-type-invalid', legacy ? 'warning' : 'error', legacy ? 'Legacy daily file has no YAML type; existing reader compatibility is preserved.' : 'Daily file has no type: DAILY.', parsed.relativePath);
      }
      if (frontmatter.date && frontmatter.date !== parsed.date) issue(issues, 'daily-date-mismatch', 'warning', 'Daily filename and frontmatter date disagree.', parsed.relativePath);
      if (new Set(parsed.sessionIds).size !== parsed.sessionIds.length) issue(issues, 'daily-session-duplicate', 'warning', 'Daily file repeats a session ID.', parsed.relativePath);
      if (/^\s*(?:user|assistant)\s*:/imu.test(raw) || /<SESSION_DATA>|user_turns\s*:/iu.test(raw)) {
        issue(issues, 'raw-transcript-like-content', 'warning', 'Daily file contains transcript-like labels; raw conversation should not be persisted.', parsed.relativePath);
      }
      if (SecretSanitizer.containsSecrets(auditTextWithoutSafeMetadata(raw))) issue(issues, 'secret-detected', 'error', 'Secret-like content detected; value omitted from diagnostics.', parsed.relativePath);
    }

    const activeIdMap = new Map<string, string[]>();
    const activeFactMap = new Map<string, string[]>();
    const slotMap = new Map<string, DoctorRecord[]>();
    for (const record of records) {
      if (record.item.id) canonicalIds.add(record.item.id);
      if (record.item.status !== 'active') continue;
      activeRecords += 1;
      const ids = activeIdMap.get(record.item.id) ?? [];
      ids.push(record.relativePath); activeIdMap.set(record.item.id, ids);
      const factKey = `${record.item.type}|${normalize(record.item.subject)}|${normalize(record.item.content)}`;
      const facts = activeFactMap.get(factKey) ?? [];
      facts.push(record.relativePath); activeFactMap.set(factKey, facts);
      const identity = projectFactIdentity(record.item);
      if (identity?.entity && identity.slot !== 'fact') {
        const key = `${identity.entity}|${identity.slot}`;
        const slotRecords = slotMap.get(key) ?? [];
        slotRecords.push(record); slotMap.set(key, slotRecords);
      }
    }
    for (const [id, paths] of activeIdMap) {
      if (paths.length > 1) issue(issues, 'duplicate-active-id', `error`, `Active memory ID is duplicated in ${paths.length} files: ${id}`, paths[0]);
    }
    for (const [key, paths] of activeFactMap) {
      if (paths.length > 1) issue(issues, 'duplicate-active-fact', 'warning', `Equivalent active fact is duplicated in ${paths.length} files.`, paths[0]);
      void key;
    }
    for (const [, slotRecords] of slotMap) {
      const distinct = new Set(slotRecords.map((record) => normalize(record.item.content)));
      if (distinct.size > 1) issue(issues, 'conflicting-active-slot', 'warning', 'Multiple active project facts occupy the same semantic slot; resolution requires semantic review.', slotRecords[0].relativePath);
    }
    for (const record of records) {
      const supersededBy = record.frontmatter.superseded_by;
      if (record.item.status === 'superseded' && supersededBy !== undefined) {
        if (typeof supersededBy !== 'string' || supersededBy === record.item.id || !canonicalIds.has(supersededBy)) {
          issue(issues, 'supersede-reference-invalid', 'warning', 'Superseded memory references a missing or invalid replacement.', record.relativePath);
        }
      }
      if (record.item.status === 'superseded' && record.relativePath.startsWith('90 Archive/')) {
        issue(issues, 'superseded-archived-status', 'warning', 'Superseded source is archived without explicit replacement metadata.', record.relativePath);
      }
    }

    await this.inspectRules(files, issues);
    const knowledge = await this.inspectKnowledge(files, records, dailyFiles, canonicalIds, issues);
    await this.inspectLocksAndTemps(files, issues);

    let indexReport: MemoryDoctorReport['index'];
    if (this.indexProvider) {
      try {
        const indexed = await this.indexProvider();
        // Records sealed by the forget privacy barrier are intentionally absent
        // from the index (read-only check; tombstones are never rewritten here).
        const tombstones = await TombstoneStore.load(this.vaultPath).catch(() => []);
        const expectedIds = new Set([
          ...records
            .filter((record) => record.item.status === 'active' && !TombstoneStore.matchesTombstone(record.item, tombstones))
            .map((record) => record.item.id),
          ...dailyFiles.map((file) => file.sourceId),
        ]);
        const indexedIds = new Set(indexed.filter((item) => item.status === 'active' && item.source !== 'derived').map((item) => item.id));
        const missing = [...expectedIds].filter((id) => !indexedIds.has(id)).sort();
        const extra = [...indexedIds].filter((id) => !expectedIds.has(id)).sort();
        indexReport = { expected: expectedIds.size, indexed: indexedIds.size, missing, extra };
        if (missing.length || extra.length) issue(issues, 'index-out-of-sync', 'warning', `In-memory index differs from canonical sources (missing=${missing.length}, extra=${extra.length}).`, '00 System', 'rebuild-index');
      } catch {
        issue(issues, 'index-scan-failed', 'warning', 'Current in-memory index could not be inspected.', '00 System');
      }
    }

    for (const daily of dailyFiles) {
      for (const id of daily.sessionIds) {
        const occurrences = dailyFiles.flatMap((candidate) => candidate.sessionIds.filter((sessionId) => sessionId === id));
        if (occurrences.length > 1) issue(issues, 'duplicate-daily-session-id', 'warning', 'Daily session ID is duplicated across daily files.', daily.relativePath);
      }
    }
    void knowledge;

    const report: MemoryDoctorReport = {
      vaultPath: this.vaultPath,
      readOnly: true,
      fixSafe: false,
      healthy: !issues.some((item) => item.severity === 'error'),
      filesScanned: files.size,
      recordsScanned: records.length + dailyFiles.length,
      activeRecords,
      issues,
      safeFixes: [],
      vertexCalls: 0,
      generatedAt: this.now().toISOString(),
    };
    if (indexReport) report.index = indexReport;
    return report;
  }

  private async inspectMemoryFile(
    filePath: string,
    directory: string,
    records: DoctorRecord[],
    issues: MemoryDoctorIssue[],
  ): Promise<void> {
    const raw = await fs.readFile(filePath, 'utf8').catch(() => '');
    const relativePath = relative(this.vaultPath, filePath);
    if (!hasClosedFrontmatter(raw)) {
      issue(issues, 'frontmatter-malformed', 'error', 'Memory file has missing or unclosed YAML frontmatter.', relativePath);
      return;
    }
    const parsed = parseMarkdownNote(raw);
    const { subject, body } = headingAndBody(parsed.content, path.basename(filePath));
    const item: MemoryItem = {
      id: typeof parsed.frontmatter.id === 'string' ? parsed.frontmatter.id.trim() : '',
      type: typeof parsed.frontmatter.type === 'string' ? parsed.frontmatter.type.toLowerCase() as MemoryItem['type'] : 'decision',
      subject,
      content: body,
      context: undefined,
      createdAt: typeof parsed.frontmatter.created_at === 'string' ? parsed.frontmatter.created_at : '',
      updatedAt: typeof parsed.frontmatter.updated_at === 'string' ? parsed.frontmatter.updated_at : '',
      status: typeof parsed.frontmatter.status === 'string' ? parsed.frontmatter.status as MemoryItem['status'] : 'active',
      confidence: typeof parsed.frontmatter.confidence === 'number' ? parsed.frontmatter.confidence : 0,
      tags: Array.isArray(parsed.frontmatter.tags) ? parsed.frontmatter.tags.map(String) : [],
      source: typeof parsed.frontmatter.source === 'string' ? parsed.frontmatter.source as MemoryItem['source'] : 'manual',
      filePath: relativePath,
    };
    if (!item.id) issue(issues, 'memory-id-missing', 'error', 'Canonical memory has no stable ID.', relativePath);
    if (!VALID_TYPES.has(item.type)) issue(issues, 'memory-type-invalid', 'error', `Canonical memory has unsupported type: ${String(parsed.frontmatter.type)}.`, relativePath);
    if (!VALID_STATUSES.has(item.status)) issue(issues, 'memory-status-invalid', 'error', `Canonical memory has unsupported status: ${String(parsed.frontmatter.status)}.`, relativePath);
    if (!VALID_SOURCES.has(item.source)) issue(issues, 'memory-source-invalid', 'error', `Canonical memory has unsupported source.`, relativePath);
    if (directory === '90 Archive' && item.status === 'active') issue(issues, 'archive-active-record', 'warning', 'An active memory is stored in 90 Archive.', relativePath);
    if (!item.createdAt || Number.isNaN(new Date(item.createdAt).getTime())) issue(issues, 'timestamp-invalid', 'error', 'created_at is missing or invalid.', relativePath);
    if (!item.updatedAt || Number.isNaN(new Date(item.updatedAt).getTime())) issue(issues, 'timestamp-invalid', 'error', 'updated_at is missing or invalid.', relativePath);
    if (!body) issue(issues, 'memory-content-empty', 'warning', 'Canonical memory content is empty.', relativePath);
    if (SecretSanitizer.containsSecrets(raw)) issue(issues, 'secret-detected', 'error', 'Secret-like content detected; value omitted from diagnostics.', relativePath);
    records.push({ item, raw, relativePath, frontmatter: parsed.frontmatter });
  }

  private async inspectRules(files: Set<string>, issues: MemoryDoctorIssue[]): Promise<void> {
    const rulePath = RuleStore.filePath(this.vaultPath);
    if (!fsSync.existsSync(rulePath)) {
      issue(issues, 'rules-missing', 'warning', 'Canonical 00 System/Rules.md is missing.', relative(this.vaultPath, rulePath));
      return;
    }
    files.add(rulePath);
    const raw = await fs.readFile(rulePath, 'utf8').catch(() => '');
    const parsed = parseRulesMarkdown(raw);
    if (parsed.malformed) issue(issues, 'rules-malformed', 'error', 'Rules.md is malformed or failed closed safely.', relative(this.vaultPath, rulePath));
    if (SecretSanitizer.containsSecrets(raw)) issue(issues, 'rules-secret-detected', 'error', 'Rules.md contains secret-like content; value omitted from diagnostics.', relative(this.vaultPath, rulePath));
    const slots = new Set<string>();
    for (const rule of parsed.rules.filter((item) => item.status === 'active')) {
      if (slots.has(rule.slot)) issue(issues, 'rules-duplicate-active-slot', 'error', 'Rules.md contains duplicate active rule slots.', relative(this.vaultPath, rulePath));
      slots.add(rule.slot);
    }
  }

  private async inspectKnowledge(
    files: Set<string>,
    records: DoctorRecord[],
    dailyFiles: DailyFileInfo[],
    canonicalIds: Set<string>,
    issues: MemoryDoctorIssue[],
  ): Promise<KnowledgeSourceRecord[]> {
    const knowledgeRoot = KnowledgeStore.root(this.vaultPath);
    const docs = await walkMarkdown(knowledgeRoot, this.vaultPath);
    const derivedDocs: Array<{ filePath: string; fields: Record<string, unknown>; raw: string; sourceIds: string[] }> = [];
    for (const filePath of docs) {
      const rel = relative(this.vaultPath, filePath);
      if (rel.split('/').includes('.recovery')) continue; // intentional M3 recovery backups are preserved.
      files.add(filePath);
      const raw = await fs.readFile(filePath, 'utf8').catch(() => '');
      const parsed = parseMarkdownNote(raw);
      if (SecretSanitizer.containsSecrets(raw)) issue(issues, 'secret-detected', 'error', 'Derived knowledge contains secret-like content; value omitted from diagnostics.', rel);
      if (parsed.frontmatter.derived !== true) {
        issue(issues, 'knowledge-not-derived', 'error', '80 Knowledge file is not marked derived=true.', rel);
        continue;
      }
      const entityType = String(parsed.frontmatter.entity_type || '');
      const entity = String(parsed.frontmatter.entity || '');
      if (entityType === 'PROJECT' && !validProjectName(entity)) issue(issues, 'knowledge-generic-entity', 'error', 'Derived project entity name is generic or invalid.', rel);
      const sourceIds = parseSourceIds(raw);
      for (const sourceId of sourceIds) {
        const isKnownDailyPart = dailyFiles.some((daily) => (
          sourceId.startsWith('session_') && daily.sourceId.includes(sourceId)
        ) || (
          sourceId.startsWith('daily:') && daily.sourceId.startsWith(sourceId)
        ));
        if (!canonicalIds.has(sourceId) && !dailyFiles.some((daily) => daily.sourceId === sourceId) && !isKnownDailyPart) {
          issue(issues, 'knowledge-source-missing', 'error', 'Derived claim references a source ID absent from canonical evidence.', rel);
        }
        if (sourceId.startsWith('knowledge:')) issue(issues, 'knowledge-recursive-source', 'error', 'Derived knowledge references another derived knowledge document.', rel);
      }
      if (/^\s*(?:user|assistant)\s*:/imu.test(raw)) issue(issues, 'knowledge-raw-transcript', 'warning', 'Derived knowledge contains transcript-like labels.', rel);
      derivedDocs.push({ filePath, fields: parsed.frontmatter, raw, sourceIds });
    }

    const manifestPath = KnowledgeStore.manifestPath(this.vaultPath);
    const manifestRaw = await fs.readFile(manifestPath, 'utf8').catch(() => null);
    let manifest: KnowledgeManifest | null = null;
    if (manifestRaw === null) {
      if (derivedDocs.length > 0) issue(issues, 'manifest-missing', 'warning', 'Derived Knowledge exists but compiler manifest is missing.', relative(this.vaultPath, manifestPath), 'rebuild-manifest');
    } else {
      try {
        const parsed = JSON.parse(manifestRaw) as Partial<KnowledgeManifest>;
        if (typeof parsed.version !== 'string' || !parsed.entities || typeof parsed.entities !== 'object') throw new Error('invalid manifest shape');
        manifest = parsed as KnowledgeManifest;
      } catch {
        issue(issues, 'manifest-malformed', 'error', 'Knowledge compiler manifest is malformed.', relative(this.vaultPath, manifestPath), 'rebuild-manifest');
      }
    }
    for (const doc of derivedDocs) {
      const entity = typeof doc.fields.entity === 'string' ? doc.fields.entity : '';
      const entityType = typeof doc.fields.entity_type === 'string' ? doc.fields.entity_type : '';
      const key = manifestKey(entityType, entity);
      const entry = manifest?.entities?.[key];
      if (!entry) {
        issue(issues, 'manifest-entry-missing', 'warning', 'Derived knowledge document has no matching manifest entry.', relative(this.vaultPath, doc.filePath), 'rebuild-manifest');
      } else if (typeof doc.fields.source_count === 'string' && Number(doc.fields.source_count) !== entry.sourceCount) {
        issue(issues, 'manifest-source-count-mismatch', 'warning', 'Manifest and document source counts differ.', relative(this.vaultPath, doc.filePath), 'rebuild-manifest');
      }
    }

    let sourceRecords: KnowledgeSourceRecord[] = [];
    try {
      sourceRecords = await new KnowledgeCompiler({ vaultPath: this.vaultPath }).collectSources();
      for (const doc of derivedDocs) {
        const entity = typeof doc.fields.entity === 'string' ? doc.fields.entity : '';
        const entityType = typeof doc.fields.entity_type === 'string' ? doc.fields.entity_type : '';
        if (entityType !== 'PROJECT' && entityType !== 'TOPIC') continue;
        const related = collectKnowledgeRelatedSources(sourceRecords, entity);
        const currentFingerprint = computeKnowledgeSourceFingerprint(related);
        const stored = typeof doc.fields.source_fingerprint === 'string' ? doc.fields.source_fingerprint : '';
        if (stored && related.some((source) => source.status === 'active') && stored !== currentFingerprint) {
          issue(issues, 'knowledge-stale-fingerprint', 'warning', 'Derived knowledge source fingerprint is stale; manual/background compile is required.', relative(this.vaultPath, doc.filePath));
        }
      }
    } catch {
      issue(issues, 'knowledge-source-scan-failed', 'warning', 'Knowledge source collector could not be run read-only.', '80 Knowledge');
    }
    void records;
    return sourceRecords;
  }

  private async inspectLocksAndTemps(files: Set<string>, issues: MemoryDoctorIssue[]): Promise<void> {
    const lockPath = KnowledgeStore.compilerLockPath(this.vaultPath);
    if (fsSync.existsSync(lockPath)) {
      files.add(lockPath);
      const raw = await fs.readFile(lockPath, 'utf8').catch(() => '');
      let live = false;
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) live = isAlive(parsed.pid);
      } catch { live = false; }
      issue(issues, live ? 'compiler-lock-active' : 'compiler-lock-stale', live ? 'warning' : 'warning', live ? 'Knowledge compiler lock belongs to a live process.' : 'Stale Knowledge compiler lock can be removed safely.', relative(this.vaultPath, lockPath), live ? undefined : 'remove-stale-lock');
    }

    for (const filePath of await walkFiles(this.vaultPath, this.vaultPath)) {
      const name = path.basename(filePath);
      if (!name.includes('.tmp.')) continue;
      files.add(filePath);
      issue(issues, 'stale-temp-file', 'warning', 'Temporary atomic-write file is present.', relative(this.vaultPath, filePath), 'remove-temp');
    }
  }

  private async rebuildManifestFromDocuments(): Promise<boolean> {
    const docs = await walkMarkdown(KnowledgeStore.root(this.vaultPath), this.vaultPath);
    const entities: KnowledgeManifest['entities'] = {};
    for (const filePath of docs) {
      if (path.relative(this.vaultPath, filePath).split(path.sep).includes('.recovery')) continue;
      const raw = await fs.readFile(filePath, 'utf8').catch(() => '');
      const fields = parseMarkdownNote(raw).frontmatter;
      if (fields.derived !== true) continue;
      const entry = manifestEntityFromFrontmatter(fields);
      if (!entry) continue;
      entities[manifestKey(entry.entityType, entry.entity)] = entry;
    }
    if (Object.keys(entities).length === 0) return false;
    const previous = await readJsonFile(KnowledgeStore.manifestPath(this.vaultPath)) as Partial<KnowledgeManifest> | null;
    await KnowledgeStore.writeManifest(this.vaultPath, {
      version: typeof previous?.version === 'string' ? previous.version : 'm3.0.0',
      updatedAt: this.now().toISOString(),
      entities,
      connections: Array.isArray(previous?.connections) ? previous.connections : [],
    });
    return true;
  }
}
