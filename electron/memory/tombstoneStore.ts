import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MemoryInput, MemoryItem } from '../../shared/memoryTypes';
import { extractSemanticSlot, areSameSemanticSlot, type SemanticSlotInfo } from './semanticSlot';
import { foldProjectText, projectFactIdentity, validProjectName } from './projectFacts';

export interface ForgetTombstone {
  id: string;
  slotKey: string;
  slotTokens: string[];
  values: string[];
  sourceItemIds: string[];
  entity?: string;
  subject?: string;
  forgottenAt: string;
  query?: string;
  /**
   * "fact" (default, also for legacy tombstones without scope): only the
   * forgotten fact is sealed. "project_entity": the forgotten record was the
   * identity record of `projectEntity`, so derived Daily presentation also
   * seals reworded mentions of that exact project name.
   */
  scope?: 'fact' | 'project_entity';
  projectEntity?: string;
  /** Hashes (never text) of the forgotten records' normalized content. */
  contentFingerprints?: string[];
}

/** Case/punctuation-insensitive fingerprint of a sentence; stores no text. */
export function forgottenContentFingerprint(text: string): string {
  const normalized = foldProjectText(text || '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}

export interface TombstoneFilePayload {
  version: string;
  updatedAt: string;
  tombstones: ForgetTombstone[];
}

export class TombstoneStore {
  static filePath(vaultPath: string): string {
    return path.join(vaultPath, '00 System', 'tombstones.json');
  }

  static async load(vaultPath: string): Promise<ForgetTombstone[]> {
    const file = this.filePath(vaultPath);
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TombstoneFilePayload>;
      if (Array.isArray(parsed.tombstones)) {
        return parsed.tombstones.filter((t) => (
          typeof t.slotKey === 'string' &&
          Array.isArray(t.slotTokens) &&
          t.slotTokens.length > 0
        ));
      }
      return [];
    } catch {
      return [];
    }
  }

  static async save(vaultPath: string, tombstones: ForgetTombstone[]): Promise<void> {
    const file = this.filePath(vaultPath);
    const parent = path.dirname(file);
    await fs.mkdir(parent, { recursive: true });

    const payload: TombstoneFilePayload = {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      tombstones,
    };
    const content = JSON.stringify(payload, null, 2) + '\n';
    const tempPath = `${file}.tmp.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;

    try {
      await fs.writeFile(tempPath, content, 'utf8');
      try {
        await fs.rename(tempPath, file);
      } catch {
        await fs.copyFile(tempPath, file);
        await fs.unlink(tempPath).catch(() => undefined);
      }
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Canonical project binding for project_entity tombstones: true when a
   * PROJECT record is structurally bound (project:<NAME> tag, or the existing
   * projectFactIdentity() entity) to a forgotten project entity. Unbound
   * project facts and other projects never match; fact-scoped and legacy
   * tombstones never reach this check.
   */
  static bindsForgottenProjectEntity(item: Pick<MemoryInput, 'type' | 'subject' | 'content' | 'tags'>, tombstones: ForgetTombstone[]): boolean {
    if (item.type !== 'project' || !tombstones || tombstones.length === 0) return false;
    const forgotten = new Set(tombstones
      .filter((tombstone) => tombstone.scope === 'project_entity' && tombstone.projectEntity)
      .map((tombstone) => validProjectName(tombstone.projectEntity!))
      .filter(Boolean));
    if (forgotten.size === 0) return false;
    const entity = projectFactIdentity({ type: item.type, subject: item.subject, content: item.content, tags: item.tags })?.entity;
    const bound = entity ? validProjectName(entity) : undefined;
    return Boolean(bound && forgotten.has(bound));
  }

  /** A derived line that restates a forgotten record verbatim (modulo case/punctuation). */
  static restatesForgottenContent(text: string, tombstones: ForgetTombstone[]): boolean {
    if (!text || !tombstones || tombstones.length === 0) return false;
    const fingerprint = forgottenContentFingerprint(text);
    return tombstones.some((tombstone) => tombstone.contentFingerprints?.includes(fingerprint) ?? false);
  }

  /**
   * Derived-presentation check for project_entity tombstones only: true when
   * the text names the forgotten project as a whole token (optionally with an
   * apostrophe suffix: "SİLTES'in"). Fact-scoped and legacy tombstones never
   * match here, so forgetting one fact about TRACE cannot hide TRACE history.
   */
  static mentionsForgottenProjectEntity(text: string, tombstones: ForgetTombstone[]): boolean {
    if (!text || !tombstones || tombstones.length === 0) return false;
    const folded = foldProjectText(text);
    return tombstones.some((tombstone) => {
      if (tombstone.scope !== 'project_entity' || !tombstone.projectEntity) return false;
      const name = foldProjectText(tombstone.projectEntity).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      return new RegExp(`(?<![\\p{L}\\p{N}_])${name}(?:['’]\\p{L}+)?(?![\\p{L}\\p{N}_])`, 'u').test(folded);
    });
  }

  static async addTombstone(vaultPath: string, tombstone: ForgetTombstone): Promise<void> {
    const current = await this.load(vaultPath);
    const existingIndex = current.findIndex((t) => t.slotKey === tombstone.slotKey);
    if (existingIndex >= 0) {
      // Merge values and sourceItemIds into existing tombstone
      const existing = current[existingIndex]!;
      const mergedValues = [...new Set([...(existing.values || []), ...(tombstone.values || [])])];
      const mergedIds = [...new Set([...(existing.sourceItemIds || []), ...(tombstone.sourceItemIds || [])])];
      current[existingIndex] = {
        ...existing,
        ...tombstone,
        values: mergedValues,
        sourceItemIds: mergedIds,
        contentFingerprints: [...new Set([...(existing.contentFingerprints || []), ...(tombstone.contentFingerprints || [])])],
        forgottenAt: tombstone.forgottenAt || new Date().toISOString(),
        // A later fact-scoped forget must never downgrade an entity seal.
        ...(existing.scope === 'project_entity' && tombstone.scope !== 'project_entity'
          ? { scope: existing.scope, projectEntity: existing.projectEntity }
          : {}),
      };
    } else {
      current.push(tombstone);
    }
    await this.save(vaultPath, current);
  }

  /**
   * Evaluates whether a memory item, semantic slot, or text matches any forgotten tombstone.
   * Conservative: only returns true when confident the claim belongs to the forgotten fact family.
   */
  static matchesTombstone(
    candidate: MemoryItem | SemanticSlotInfo | string,
    tombstones: ForgetTombstone[],
  ): boolean {
    if (!tombstones || tombstones.length === 0) return false;

    // 1. If candidate is a MemoryItem, check direct ID matching first
    if (typeof candidate === 'object' && candidate !== null && 'id' in candidate) {
      const item = candidate as MemoryItem;
      for (const tombstone of tombstones) {
        if (tombstone.sourceItemIds && tombstone.sourceItemIds.includes(item.id)) {
          return true;
        }
      }
      // Every canonical record of a forgotten project entity (identity,
      // stage, progress, details) is sealed from all active read surfaces.
      if (this.bindsForgottenProjectEntity(item, tombstones)) return true;
    }

    // 2. Extract semantic slot for candidate
    let candidateSlot: SemanticSlotInfo | null = null;
    let candidateText = '';
    if (typeof candidate === 'string') {
      candidateText = candidate;
      candidateSlot = extractSemanticSlot(candidate);
    } else if ('slotKey' in candidate) {
      candidateSlot = candidate as SemanticSlotInfo;
      candidateText = candidateSlot.normalizedSource || candidateSlot.slotKey;
    } else {
      const item = candidate as MemoryItem;
      candidateText = `${item.subject} ${item.content}`;
      candidateSlot = extractSemanticSlot(item);
    }

    const foldedCandidateText = foldProjectText(candidateText);

    for (const tombstone of tombstones) {
      const tombstoneSlot: SemanticSlotInfo = {
        slotKey: tombstone.slotKey,
        slotTokens: tombstone.slotTokens,
        value: tombstone.values[0],
        normalizedSource: '',
      };

      // Exact or conservative semantic slot match
      if (candidateSlot && areSameSemanticSlot(tombstoneSlot, candidateSlot)) {
        // If tombstone has specific known values and candidate also has a value:
        // they must match. If candidate has no specific value, the whole slot was targeted.
        if (candidateSlot.value && tombstone.values && tombstone.values.length > 0) {
          const cleanCandVal = foldProjectText(candidateSlot.value).replace(/\s+/gu, '');
          const valMatches = tombstone.values.some((v) => {
            const cleanTombVal = foldProjectText(v).replace(/\s+/gu, '');
            return cleanTombVal === cleanCandVal || cleanCandVal.includes(cleanTombVal) || cleanTombVal.includes(cleanCandVal);
          });
          if (valMatches) return true;
        } else {
          return true;
        }
      }

      // Value mention + property token co-occurrence guard:
      // If candidate mentions a known forgotten value (e.g. "orion72" or "orion 72")
      // AND also contains at least 2 tokens of the forgotten slot (e.g. "m5", "anahtar", "final")
      if (tombstone.values && tombstone.values.length > 0) {
        const cleanCandidateNoSpace = foldedCandidateText.replace(/\s+/gu, '');
        for (const val of tombstone.values) {
          // Only identifier-like values (orion72, "nova 41", 83) are specific
          // enough to suppress a DIFFERENT record by mention. A plain word
          // picked as a slot "value" (e.g. the verb "geliştiriyorum") would
          // otherwise hide every unrelated "X adında bir proje geliştiriyorum".
          if (!/\d/u.test(val)) continue;
          const foldedVal = foldProjectText(val);
          const cleanVal = foldedVal.replace(/\s+/gu, '');
          const spacedVal = foldedVal;
          if (
            cleanVal.length >= 2 &&
            (foldedCandidateText.includes(cleanVal) ||
             foldedCandidateText.includes(spacedVal) ||
             cleanCandidateNoSpace.includes(cleanVal))
          ) {
            const commonTokens = tombstone.slotTokens.filter((token) => foldedCandidateText.includes(token));
            if (commonTokens.length >= 2 || (tombstone.slotTokens.length === 1 && commonTokens.length === 1)) {
              return true;
            }
          }
        }
      }
    }

    return false;
  }
}
