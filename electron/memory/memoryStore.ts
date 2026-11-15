import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { MemoryItem, MemoryStatus, MemoryType, MemorySource } from '../../shared/memoryTypes';
import { getCategoryFolder, VAULT_DIRECTORIES } from './vaultPath';
import { SecretSanitizer } from './secretSanitizer';
import { DailyMemory } from './dailyMemory';
import { KnowledgeStore } from './knowledgeStore';
import { TombstoneStore, type ForgetTombstone } from './tombstoneStore';

export function generateMemoryId(): string {
  const timestamp = Date.now().toString(36);
  const randomSuffix = crypto.randomBytes(4).toString('hex');
  return `mem_${timestamp}_${randomSuffix}`;
}

export function sanitizeFilename(name: string): string {
  return name
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

export interface ParsedMarkdownNote {
  frontmatter: Record<string, unknown>;
  content: string;
  raw: string;
}

export function parseMarkdownNote(raw: string): ParsedMarkdownNote {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---')) {
    return { frontmatter: {}, content: normalized.trim(), raw };
  }

  const endMatch = normalized.indexOf('\n---', 3);
  if (endMatch === -1) {
    return { frontmatter: {}, content: normalized.trim(), raw };
  }

  const yamlBlock = normalized.slice(4, endMatch);
  const content = normalized.slice(endMatch + 4).trim();
  const frontmatter: Record<string, unknown> = {};

  const lines = yamlBlock.split('\n');
  let currentArrayKey: string | null = null;
  const currentArrayValues: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Array item inside a list
    if (trimmed.startsWith('- ') && currentArrayKey) {
      currentArrayValues.push(trimmed.slice(2).replace(/^['"]|['"]$/g, '').trim());
      continue;
    }

    if (currentArrayKey) {
      frontmatter[currentArrayKey] = [...currentArrayValues];
      currentArrayKey = null;
      currentArrayValues.length = 0;
    }

    const colonIndex = line.indexOf(':');
    if (colonIndex !== -1) {
      const key = line.slice(0, colonIndex).trim();
      const value = line.slice(colonIndex + 1).trim();

      if (!value) {
        currentArrayKey = key;
        currentArrayValues.length = 0;
      } else if (value.startsWith('[') && value.endsWith(']')) {
        // Inline YAML array: [a, b, c]
        const items = value
          .slice(1, -1)
          .split(',')
          .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
        frontmatter[key] = items;
      } else {
        const cleanValue = value.replace(/^['"]|['"]$/g, '');
        if (cleanValue === 'true') frontmatter[key] = true;
        else if (cleanValue === 'false') frontmatter[key] = false;
        else if (!Number.isNaN(Number(cleanValue)) && cleanValue !== '') {
          frontmatter[key] = Number(cleanValue);
        } else {
          frontmatter[key] = cleanValue;
        }
      }
    }
  }

  if (currentArrayKey) {
    frontmatter[currentArrayKey] = [...currentArrayValues];
  }

  return { frontmatter, content, raw };
}

export function serializeMarkdownNote(item: MemoryItem): string {
  const cleanSubject = SecretSanitizer.sanitize(item.subject);
  const cleanContent = SecretSanitizer.sanitize(item.content);
  const cleanContext = item.context ? SecretSanitizer.sanitize(item.context) : undefined;

  const tagsList = item.tags && item.tags.length > 0
    ? `\ntags:\n${item.tags.map((tag) => `  - ${tag}`).join('\n')}`
    : '\ntags: []';

  const contextSection = cleanContext ? `\n\n## Context\n${cleanContext}` : '';

  return `---
id: ${item.id}
type: ${item.type}
created_at: ${item.createdAt}
updated_at: ${item.updatedAt}
status: ${item.status}
confidence: ${item.confidence.toFixed(2)}
source: ${item.source}${tagsList}
---

# ${cleanSubject}

${cleanContent}${contextSection}
`;
}

export class MemoryStore {
  readonly vaultPath: string;

  constructor(vaultPath: string) {
    this.vaultPath = vaultPath;
  }

  async writeMemory(item: MemoryItem): Promise<string> {
    console.log('[REAL MEMORY] memoryStore.write() entered');
    const categoryFolder = getCategoryFolder(item.type);
    const filename = `${sanitizeFilename(item.subject || item.id)}.md`;
    let relativePath = path.join(categoryFolder, filename);
    let absolutePath = path.join(this.vaultPath, relativePath);
    if (item.type === 'project') {
      try {
        const prior = parseMarkdownNote(await fs.readFile(absolutePath, 'utf8'));
        if (prior.frontmatter.id !== item.id) {
          relativePath = path.join(categoryFolder, `${sanitizeFilename(item.subject).slice(0, 55)} — ${item.id}.md`);
          absolutePath = path.join(this.vaultPath, relativePath);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    console.log(`[REAL MEMORY] target absolute path: ${absolutePath}`);

    item.filePath = relativePath;
    const serialized = serializeMarkdownNote(item);

    await this.atomicWriteFile(absolutePath, serialized);
    return relativePath;
  }

  async readAllMemories(tombstones?: ForgetTombstone[]): Promise<MemoryItem[]> {
    const items: MemoryItem[] = [];
    const activeTombstones = tombstones ?? await TombstoneStore.load(this.vaultPath).catch(() => []);

    for (const dirName of VAULT_DIRECTORIES) {
      if (dirName === '00 System' || dirName === '70 Daily' || dirName === '80 Knowledge') continue;
      const dirPath = path.join(this.vaultPath, dirName);

      try {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;

          const absolutePath = path.join(dirPath, entry.name);
          const relativePath = path.join(dirName, entry.name);

          try {
            const rawContent = await fs.readFile(absolutePath, 'utf-8');
            const parsed = parseMarkdownNote(rawContent);

            // Infer ID or generate if missing
            const id = (typeof parsed.frontmatter.id === 'string' && parsed.frontmatter.id.trim())
              ? parsed.frontmatter.id.trim()
              : generateMemoryId();

            // Infer type
            const type = (typeof parsed.frontmatter.type === 'string' && parsed.frontmatter.type)
              ? (parsed.frontmatter.type.toLowerCase() as MemoryType)
              : this.inferTypeFromDirectory(dirName);

            // Infer status
            const status: MemoryStatus = dirName === '90 Archive'
              ? 'archived'
              : (parsed.frontmatter.status as MemoryStatus) || 'active';

            // Infer subject & content
            const subject = this.extractTitle(parsed.content, entry.name);
            const content = this.extractBody(parsed.content);
            const context = this.extractContext(parsed.content);

            const item: MemoryItem = {
              id,
              type,
              subject,
              content,
              context,
              createdAt: (typeof parsed.frontmatter.created_at === 'string' && parsed.frontmatter.created_at)
                ? parsed.frontmatter.created_at
                : new Date().toISOString(),
              updatedAt: (typeof parsed.frontmatter.updated_at === 'string' && parsed.frontmatter.updated_at)
                ? parsed.frontmatter.updated_at
                : new Date().toISOString(),
              status,
              confidence: typeof parsed.frontmatter.confidence === 'number'
                ? parsed.frontmatter.confidence
                : 0.9,
              tags: Array.isArray(parsed.frontmatter.tags)
                ? parsed.frontmatter.tags.map(String)
                : [],
              source: (parsed.frontmatter.source as MemorySource) || 'manual',
              filePath: relativePath,
            };

            if (activeTombstones.length > 0 && TombstoneStore.matchesTombstone(item, activeTombstones)) {
              continue;
            }

            items.push(item);
          } catch (fileError) {
            console.warn(`[MemoryStore] Skipped unreadable note: ${relativePath}`, fileError);
          }
        }
      } catch {
        // Directory may not exist yet or be empty
      }
    }

    // 70 Daily can contain individual episodic memory notes (created by writeMemory)
    // alongside daily consolidation journals (managed by DailyMemory).
    try {
      const dailyDirPath = path.join(this.vaultPath, '70 Daily');
      const dailyEntries = await fs.readdir(dailyDirPath, { withFileTypes: true });
      for (const entry of dailyEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const absolutePath = path.join(dailyDirPath, entry.name);
        const relativePath = path.join('70 Daily', entry.name);
        try {
          const rawContent = await fs.readFile(absolutePath, 'utf-8');
          const parsed = parseMarkdownNote(rawContent);
          if (typeof parsed.frontmatter.id === 'string' && parsed.frontmatter.id.trim() && parsed.frontmatter.type === 'episodic') {
            const subject = this.extractTitle(parsed.content, entry.name);
            const content = this.extractBody(parsed.content);
            const context = this.extractContext(parsed.content);
            const item: MemoryItem = {
              id: parsed.frontmatter.id.trim(),
              type: 'episodic',
              subject,
              content,
              context,
              createdAt: (typeof parsed.frontmatter.created_at === 'string' && parsed.frontmatter.created_at)
                ? parsed.frontmatter.created_at
                : new Date().toISOString(),
              updatedAt: (typeof parsed.frontmatter.updated_at === 'string' && parsed.frontmatter.updated_at)
                ? parsed.frontmatter.updated_at
                : new Date().toISOString(),
              status: (parsed.frontmatter.status as MemoryStatus) || 'active',
              confidence: typeof parsed.frontmatter.confidence === 'number'
                ? parsed.frontmatter.confidence
                : 0.9,
              tags: Array.isArray(parsed.frontmatter.tags)
                ? parsed.frontmatter.tags.map(String)
                : [],
              source: (parsed.frontmatter.source as MemorySource) || 'manual',
              filePath: relativePath,
            };
            if (activeTombstones.length > 0 && TombstoneStore.matchesTombstone(item, activeTombstones)) {
              continue;
            }
            items.push(item);
          }
        } catch (fileError) {
          console.warn(`[MemoryStore] Skipped unreadable daily note: ${relativePath}`, fileError);
        }
      }
    } catch {
      // Directory may not exist yet or be empty
    }

    // Daily/session summaries are episodic search material, but they remain
    // outside the canonical profile/project folders and are never eligible for
    // HOT MEMORY because their type is episodic.
    items.push(...await DailyMemory.readIndexedMemories(this.vaultPath, activeTombstones));
    // Knowledge documents are derived search material. They are deliberately
    // indexed after canonical/daily sources and remain excluded from the
    // compiler's source collector and from HOT MEMORY.
    items.push(...await KnowledgeStore.readIndexedKnowledge(this.vaultPath, activeTombstones));
    return items;
  }

  async archiveMemory(item: MemoryItem): Promise<void> {
    if (!item.filePath) return;
    const currentAbsPath = path.join(this.vaultPath, item.filePath);
    const filename = path.basename(item.filePath);
    let archiveRelPath = path.join('90 Archive', filename);
    let archiveAbsPath = path.join(this.vaultPath, archiveRelPath);
    if (item.type === 'project' && currentAbsPath !== archiveAbsPath) {
      try {
        const prior = parseMarkdownNote(await fs.readFile(archiveAbsPath, 'utf8'));
        if (prior.frontmatter.id !== item.id) {
          archiveRelPath = path.join('90 Archive', `${sanitizeFilename(item.subject).slice(0, 55)} — ${item.id}.md`);
          archiveAbsPath = path.join(this.vaultPath, archiveRelPath);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

    item.status = 'archived';
    item.updatedAt = new Date().toISOString();
    item.filePath = archiveRelPath;

    const serialized = serializeMarkdownNote(item);

    try {
      await this.atomicWriteFile(archiveAbsPath, serialized);
      if (currentAbsPath !== archiveAbsPath) {
        await fs.unlink(currentAbsPath);
      }
    } catch (err) {
      console.error(`[MemoryStore] Failed to archive ${item.id}:`, err);
    }
  }

  async deleteMemory(item: MemoryItem): Promise<boolean> {
    if (!item.filePath) return false;
    const absPath = path.join(this.vaultPath, item.filePath);
    try {
      await fs.unlink(absPath);
      return true;
    } catch {
      return false;
    }
  }

  private async atomicWriteFile(targetPath: string, data: string): Promise<void> {
    const parentDir = path.dirname(targetPath);
    try {
      await fs.mkdir(parentDir, { recursive: true });
      console.log(`[REAL MEMORY] mkdir result: success (${parentDir})`);
    } catch (mkdirError) {
      console.error(`[REAL MEMORY] mkdir result: failed (${parentDir})`, mkdirError);
      console.error(`[REAL MEMORY] write error: ${mkdirError instanceof Error ? mkdirError.message : String(mkdirError)}`);
      throw mkdirError;
    }

    const tempPath = `${targetPath}.tmp.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.writeFile(tempPath, data, 'utf-8');
      console.log(`[REAL MEMORY] temp file created: ${tempPath}`);
    } catch (writeError) {
      console.error(`[REAL MEMORY] write error: failed to write temp file: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
      throw writeError;
    }

    try {
      await fs.rename(tempPath, targetPath);
      console.log(`[REAL MEMORY] rename/atomic replace result: success (${targetPath})`);
    } catch {
      // Windows file replacement fallback
      try {
        await fs.copyFile(tempPath, targetPath);
        await fs.unlink(tempPath);
        console.log(`[REAL MEMORY] rename/atomic replace result: success via copy fallback (${targetPath})`);
      } catch (copyError) {
        console.error(`[REAL MEMORY] write error: rename and copy failed: ${copyError instanceof Error ? copyError.message : String(copyError)}`);
        throw copyError;
      }
    }

    const fileExists = fsSync.existsSync(targetPath);
    console.log(`[REAL MEMORY] fs.existsSync(final path): ${fileExists}`);
    if (!fileExists) {
      console.error(`[REAL MEMORY] write error: file missing immediately after atomic write!`);
    }
  }

  private inferTypeFromDirectory(dirName: string): MemoryType {
    if (dirName.includes('Profile')) return 'profile';
    if (dirName.includes('People')) return 'person';
    if (dirName.includes('Projects')) return 'project';
    if (dirName.includes('Decisions')) return 'decision';
    if (dirName.includes('Tasks')) return 'task';
    if (dirName.includes('Preferences')) return 'preference';
    if (dirName.includes('Daily')) return 'episodic';
    return 'decision';
  }

  private extractTitle(content: string, filename: string): string {
    const match = /^#\s+(.+)$/m.exec(content);
    if (match && match[1]) return match[1].trim();
    return filename.replace(/\.md$/, '');
  }

  private extractBody(content: string): string {
    const withoutHeading = content.replace(/^#\s+[^\n]+\n*/m, '');
    const contextSplit = withoutHeading.split(/\n##\s+Context/i);
    return (contextSplit[0] ?? withoutHeading).trim();
  }

  private extractContext(content: string): string | undefined {
    const contextSplit = content.split(/\n##\s+Context/i);
    if (contextSplit.length > 1) {
      return contextSplit.slice(1).join('\n## Context').trim();
    }
    return undefined;
  }
}
