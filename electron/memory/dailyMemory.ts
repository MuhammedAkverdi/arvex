import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MemoryItem } from '../../shared/memoryTypes';
import { SecretSanitizer } from './secretSanitizer';
import { TombstoneStore, type ForgetTombstone } from './tombstoneStore';

export type DailySummaryImportance = 'medium' | 'high';
export type DailySummaryCategory = 'PROJECT' | 'DECISION' | 'TASK' | 'PERSONAL' | 'SYSTEM' | 'CORRECTION';

export interface DailySummaryItem {
  text: string;
  importance: DailySummaryImportance;
  category: DailySummaryCategory;
}

export interface DailySessionSummary {
  sessionId: string;
  startedAt: string;
  updatedAt: string;
  items: DailySummaryItem[];
  contentFingerprint: string;
}

export interface DailyAppendResult {
  written: boolean;
  filePath: string;
  addedItems: number;
}

const dailyFileLocks = new Map<string, Promise<unknown>>();

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function localDateString(date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localTimeString(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function cleanSummaryText(value: string, maxChars = 600): string {
  return SecretSanitizer.sanitize(value.normalize('NFC').replace(/\s+/gu, ' ').trim()).slice(0, maxChars);
}

function normalizeForFingerprint(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function summaryItemKey(item: DailySummaryItem): string {
  return normalizeForFingerprint(item.text);
}

function normalizeItems(items: DailySummaryItem[]): DailySummaryItem[] {
  const result: DailySummaryItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const text = cleanSummaryText(item.text);
    if (!text) continue;
    const importance: DailySummaryImportance = item.importance === 'high' ? 'high' : 'medium';
    const category: DailySummaryCategory = ['PROJECT', 'DECISION', 'TASK', 'PERSONAL', 'SYSTEM', 'CORRECTION'].includes(item.category)
      ? item.category
      : 'SYSTEM';
    const cleanItem = { text, importance, category };
    const key = summaryItemKey(cleanItem);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(cleanItem);
  }
  return result.slice(0, 8);
}

function atomicSessionFile(session: DailySessionSummary): string {
  const items = normalizeItems(session.items);
  const started = new Date(session.startedAt);
  const time = Number.isNaN(started.getTime()) ? '00:00' : localTimeString(started);
  const bullets = items
    .map((item) => `- [${item.category}][${item.importance}] ${item.text}`)
    .join('\n');
  return `## Session — ${time}\nsession_id: ${session.sessionId}\ncontent_fingerprint: ${session.contentFingerprint}\n\n${bullets}\n`;
}

function buildNewDailyDocument(date: string, session: DailySessionSummary, updatedAt: string): string {
  const body = atomicSessionFile(session);
  return `---\ndate: ${date}\ntype: DAILY\nupdated_at: ${updatedAt}\nsessions: 1\n---\n\n# ${date}\n\n${body}`;
}

function updateFrontmatter(existing: string, date: string, updatedAt: string, sessions: number): string {
  if (!existing.startsWith('---')) {
    const legacyBody = existing.replace(new RegExp(`^#\\s+${date}\\s*`, 'mu'), '').trim();
    return `---\ndate: ${date}\ntype: DAILY\nupdated_at: ${updatedAt}\nsessions: ${sessions}\n---\n\n# ${date}\n\n${legacyBody}`;
  }
  const end = existing.indexOf('\n---', 3);
  if (end === -1) {
    const legacyBody = existing.trim();
    return `---\ndate: ${date}\ntype: DAILY\nupdated_at: ${updatedAt}\nsessions: ${sessions}\n---\n\n# ${date}\n\n${legacyBody}`;
  }
  const yaml = existing
    .slice(4, end)
    .split('\n')
    .filter((line) => !/^updated_at:|^sessions:/u.test(line.trim()));
  yaml.push(`date: ${date}`, `updated_at: ${updatedAt}`, `sessions: ${sessions}`);
  const withoutDuplicateDate = yaml.filter((line, index, values) => {
    if (!line.startsWith('date:')) return true;
    return index === values.findIndex((candidate) => candidate.startsWith('date:'));
  });
  return `---\n${withoutDuplicateDate.join('\n')}\n---${existing.slice(end + 4)}`;
}

function countSessionIds(existing: string): number {
  return new Set([...existing.matchAll(/^session_id:\s*(\S+)/gmu)].map((match) => match[1])).size;
}

function existingSummaryKeys(existing: string): Set<string> {
  const keys = new Set<string>();
  for (const match of existing.matchAll(/^\s*-\s+\[[A-Z]+\]\[(?:medium|high)\]\s+(.+)$/gmu)) {
    const key = normalizeForFingerprint(match[1] ?? '');
    if (key) keys.add(key);
  }
  return keys;
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tempPath, content, 'utf8');
    try {
      await fs.rename(tempPath, filePath);
    } catch {
      await fs.copyFile(tempPath, filePath);
      await fs.unlink(tempPath);
    }
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function withDailyFileLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const previous = dailyFileLocks.get(filePath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  dailyFileLocks.set(filePath, current);
  void current.then(() => undefined, () => undefined).finally(() => {
    if (dailyFileLocks.get(filePath) === current) dailyFileLocks.delete(filePath);
  });
  return current;
}

export class DailyMemory {
  static filePath(vaultPath: string, date: string): string {
    return path.join(vaultPath, '70 Daily', `${date}.md`);
  }

  static async appendSession(
    vaultPath: string,
    date: string,
    session: DailySessionSummary,
  ): Promise<DailyAppendResult> {
    const filePath = this.filePath(vaultPath, date);
    const cleanItems = normalizeItems(session.items);
    if (cleanItems.length === 0) return { written: false, filePath, addedItems: 0 };

    return withDailyFileLock(filePath, async () => {
      let existing = '';
      try {
        existing = await fs.readFile(filePath, 'utf8');
      } catch {
        existing = '';
      }

      if (existing.includes(`session_id: ${session.sessionId}`)) {
        console.log(`[MEMORY M2] duplicate flush ignored: session=${session.sessionId}`);
        return { written: false, filePath, addedItems: 0 };
      }

      const knownKeys = existingSummaryKeys(existing);
      const newItems = cleanItems.filter((item) => !knownKeys.has(summaryItemKey(item)));
      if (newItems.length === 0) {
        console.log(`[MEMORY M2] duplicate summary ignored: session=${session.sessionId}`);
        return { written: false, filePath, addedItems: 0 };
      }

      const now = new Date().toISOString();
      const cleanSession = { ...session, items: newItems };
      let updated: string;
      if (!existing.trim()) {
        updated = buildNewDailyDocument(date, cleanSession, now);
      } else {
        const sessions = countSessionIds(existing) + 1;
        updated = `${updateFrontmatter(existing.trimEnd(), date, now, sessions).trimEnd()}\n\n${atomicSessionFile(cleanSession)}`;
      }

      await writeAtomic(filePath, updated.trimEnd() + '\n');
      console.log(`[MEMORY M2] daily file=${filePath}`);
      console.log('[MEMORY M2] write success');
      return { written: true, filePath, addedItems: newItems.length };
    });
  }

  static filterDailyContent(content: string, tombstones: ForgetTombstone[]): string {
    return filterDailyContent(content, tombstones);
  }

  static async readIndexedMemories(vaultPath: string, tombstones?: ForgetTombstone[]): Promise<MemoryItem[]> {
    const dailyDir = path.join(vaultPath, '70 Daily');
    const result: MemoryItem[] = [];
    let entries;
    try {
      entries = await fs.readdir(dailyDir, { withFileTypes: true });
    } catch {
      return result;
    }

    const activeTombstones = tombstones ?? await TombstoneStore.load(vaultPath).catch(() => []);

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const filePath = path.join(dailyDir, entry.name);
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const idMatch = /^id:\s*(mem_\S+)/mu.exec(raw);
        const typeMatch = /^type:\s*episodic\b/mu.exec(raw);
        if (idMatch && typeMatch) continue;

        const date = /^date:\s*(\d{4}-\d{2}-\d{2})/mu.exec(raw)?.[1]
          ?? /^(\d{4}-\d{2}-\d{2})\.md$/u.exec(entry.name)?.[1]
          ?? entry.name.replace(/\.md$/u, '');
        const updatedAt = /^updated_at:\s*(.+)$/mu.exec(raw)?.[1]?.trim() || new Date().toISOString();
        const sessionIds = [...raw.matchAll(/^session_id:\s*(\S+)/gmu)].map((match) => match[1]);
        const id = `daily:${date}:${sessionIds.join(',') || 'legacy'}`.slice(0, 180);
        const rawBody = raw
          .replace(/^---[\s\S]*?\n---\s*/u, '')
          .replace(/^#\s+[^\n]+\n*/mu, '')
          .trim();
        if (!rawBody) continue;

        const content = activeTombstones.length > 0
          ? filterDailyContent(rawBody, activeTombstones)
          : rawBody;
        if (!content) continue;

        result.push({
          id,
          type: 'episodic',
          subject: `Daily ${date}`,
          content: SecretSanitizer.sanitize(content).slice(0, 12_000),
          context: `Session/daily memory for ${date}`,
          createdAt: updatedAt,
          updatedAt,
          status: 'active',
          confidence: 0.9,
          tags: ['daily', 'episodic', date, ...sessionIds.slice(0, 8)],
          source: 'manual',
          filePath: path.join('70 Daily', entry.name),
        });
      } catch {
        // A malformed daily file is ignored by the index; it cannot affect Live.
      }
    }
    return result;
  }
}

export function filterDailyContent(content: string, tombstones: ForgetTombstone[]): string {
  if (!tombstones || tombstones.length === 0 || !content) return content;

  const lines = content.split(/\r?\n/gu);
  const resultLines: string[] = [];
  let currentSessionHeader: string[] = [];
  let sessionBullets: string[] = [];
  let lastBulletKept = false;

  const flushSession = () => {
    if (sessionBullets.length > 0) {
      if (resultLines.length > 0 && currentSessionHeader.length > 0) {
        resultLines.push('');
      }
      resultLines.push(...currentSessionHeader);
      resultLines.push('');
      resultLines.push(...sessionBullets);
    }
    currentSessionHeader = [];
    sessionBullets = [];
    lastBulletKept = false;
  };

  for (const line of lines) {
    if (line.startsWith('## Session')) {
      flushSession();
      currentSessionHeader.push(line);
    } else if (line.startsWith('session_id:') || line.startsWith('content_fingerprint:')) {
      if (currentSessionHeader.length > 0) {
        currentSessionHeader.push(line);
      }
    } else if (/^\s*[-*]\s+/u.test(line)) {
      const claimText = line.replace(/^\s*[-*]\s*(?:\[[^\]]+\]\s*)*\s*/u, '').trim();
      const isForgotten = TombstoneStore.matchesTombstone(claimText || line, tombstones)
        || TombstoneStore.restatesForgottenContent(claimText || line, tombstones)
        || TombstoneStore.mentionsForgottenProjectEntity(claimText || line, tombstones);
      if (!isForgotten) {
        sessionBullets.push(line);
        lastBulletKept = true;
      } else {
        lastBulletKept = false;
      }
    } else if (/^\s{2,}\S/u.test(line) && currentSessionHeader.length > 0) {
      if (lastBulletKept) {
        sessionBullets.push(line);
      }
    } else if (line.trim() === '') {
      // Blank lines are handled when flushing sessions
    } else {
      if (currentSessionHeader.length === 0) {
        const isForgotten = TombstoneStore.matchesTombstone(line, tombstones);
        if (!isForgotten) {
          resultLines.push(line);
        }
      } else {
        const isForgotten = TombstoneStore.matchesTombstone(line, tombstones);
        if (!isForgotten) {
          sessionBullets.push(line);
        }
      }
    }
  }

  flushSession();
  return resultLines.join('\n').trim();
}

