import type { MemoryItem } from '../../shared/memoryTypes';
import { extractSemanticSlot, areSameSemanticSlot } from './semanticSlot';

export interface ForgetResolutionResult {
  matched: boolean;
  reason: 'MATCHED' | 'NOT_FOUND' | 'AMBIGUOUS';
  targetItems: MemoryItem[];
  slotKey?: string;
  slotTokens?: string[];
  values?: string[];
}

/**
 * Strips forget command affixes from user query to isolate the target phrase.
 */
function cleanForgetQuery(query: string): string {
  return query
    .replace(/^(?:lütfen\s+)?(?:şunu|bunu|şu|bu)?\s*/iu, '')
    .replace(/\s+(?:hakkındaki|ile ilgili|konusundaki|adındaki)?\s*(?:bilgiyi|bilgisini|bilgileri|kararını|notu|notları|tercihini)?\s*(?:unut|sil|hafızandan sil)[.!?]*$/iu, '')
    .replace(/^(?:unut|sil|hafızandan sil)\s+/iu, '')
    .replace(/^(?:please\s+)?(?:forget about|forget|delete from memory)\s+/iu, '')
    .replace(/[.!?]+$/u, '')
    .trim();
}

function isNonCanonicalTarget(item: MemoryItem): boolean {
  if (item.id.startsWith('knowledge:') || item.id.startsWith('daily:')) return true;
  if (item.type === ('knowledge' as unknown) || item.type === 'episodic') return true;
  if (item.filePath && (item.filePath.includes('80 Knowledge') || item.filePath.includes('70 Daily') || item.filePath.includes('00 System'))) return true;
  return false;
}

function stripAccusative(text: string): string {
  return text
    .replace(/['’](?:[yYnN]?[ıiuüeEaA])?$/u, '')
    .replace(/(?:[yYnN][ıiuüeE])$/u, '')
    .trim();
}

/**
 * Resolves forget targets conservatively using semantic slots.
 * Retrieval ranking is NEVER used as deletion authorization.
 */
export function resolveForgetTargets(
  queryOrId: string,
  cache: MemoryItem[],
): ForgetResolutionResult {
  const clean = queryOrId.trim();
  if (!clean) {
    return { matched: false, reason: 'NOT_FOUND', targetItems: [] };
  }

  // 1. Direct ID match
  const directItem = cache.find((m) => m.id === clean && m.status === 'active');
  if (directItem) {
    if (isNonCanonicalTarget(directItem)) {
      return { matched: false, reason: 'NOT_FOUND', targetItems: [] };
    }
    const directSlot = extractSemanticSlot(directItem);
    return {
      matched: true,
      reason: 'MATCHED',
      targetItems: [directItem],
      slotKey: directSlot?.slotKey || directItem.id,
      slotTokens: directSlot?.slotTokens,
      values: directSlot?.value ? [directSlot.value] : [],
    };
  }

  const targetPhrase = cleanForgetQuery(clean);
  if (!targetPhrase) {
    return { matched: false, reason: 'NOT_FOUND', targetItems: [] };
  }

  // Only canonical memories can be targeted (never derived knowledge or daily journal notes)
  const canonicalMemories = cache.filter((m) => !isNonCanonicalTarget(m));
  const activeCanonical = canonicalMemories.filter((m) => m.status === 'active');

  // 2. Value / code target resolution (e.g. "Nova42'yi unut", "Nova 42 unut")
  const cleanValueTarget = stripAccusative(targetPhrase).toLowerCase().replace(/\s+/gu, '');
  if (cleanValueTarget.length >= 2 && !['bu', 'su', 'bunu', 'sunu', 'last', 'hepsi', 'tum'].includes(cleanValueTarget)) {
    const matchedByValue: { item: MemoryItem; slotKey: string; slot: NonNullable<ReturnType<typeof extractSemanticSlot>> }[] = [];
    for (const item of activeCanonical) {
      const itemSlot = extractSemanticSlot(item);
      const val = itemSlot?.value?.toLowerCase().replace(/\s+/gu, '');
      if (val && (val === cleanValueTarget || cleanValueTarget === val)) {
        matchedByValue.push({ item, slotKey: itemSlot!.slotKey, slot: itemSlot! });
      }
    }
    if (matchedByValue.length > 0) {
      const uniqueKeys = [...new Set(matchedByValue.map((m) => m.slotKey))];
      if (uniqueKeys.length > 1) {
        return { matched: false, reason: 'AMBIGUOUS', targetItems: [] };
      }
      const primarySlotKey = uniqueKeys[0]!;
      const primarySlot = matchedByValue[0]!.slot;
      const targets: MemoryItem[] = matchedByValue.map((m) => m.item);

      // Collect historical / superseded items in that exact same fact family
      const historicalCanonical = canonicalMemories.filter((m) => m.status === 'superseded' || m.status === 'archived');
      for (const item of historicalCanonical) {
        const itemSlot = extractSemanticSlot(item);
        if (itemSlot && (itemSlot.slotKey === primarySlotKey || areSameSemanticSlot(primarySlot, itemSlot))) {
          if (!targets.some((t) => t.id === item.id)) targets.push(item);
        }
      }

      const values = [...new Set(targets.map((t) => extractSemanticSlot(t)?.value).filter(Boolean) as string[])];
      if (cleanValueTarget && !values.some((v) => v.toLowerCase().replace(/\s+/gu, '') === cleanValueTarget)) {
        values.push(cleanValueTarget);
      }

      return {
        matched: true,
        reason: 'MATCHED',
        targetItems: targets,
        slotKey: primarySlotKey,
        slotTokens: primarySlot.slotTokens,
        values,
      };
    }
  }

  // 3. Exact semantic slot target resolution
  const targetSlot = extractSemanticSlot(targetPhrase, { isTargetSlotOnly: true });
  if (!targetSlot) {
    return { matched: false, reason: 'NOT_FOUND', targetItems: [] };
  }

  let matchedActive: { item: MemoryItem; slotKey: string; slot: NonNullable<ReturnType<typeof extractSemanticSlot>> }[] = [];
  for (const item of activeCanonical) {
    const itemSlot = extractSemanticSlot(item);
    if (itemSlot && areSameSemanticSlot(targetSlot, itemSlot)) {
      matchedActive.push({ item, slotKey: itemSlot.slotKey, slot: itemSlot });
    }
  }

  // 4. ASR-robust resolution: unknown noisy prefix + stable semantic property core
  // (e.g. "Lambo test anahtarımı unut" -> common property core "test anahtarı")
  if (matchedActive.length === 0 && targetSlot.slotTokens.length >= 2) {
    const robustCandidates: { item: MemoryItem; slotKey: string; slot: NonNullable<ReturnType<typeof extractSemanticSlot>> }[] = [];
    for (const item of activeCanonical) {
      const itemSlot = extractSemanticSlot(item);
      if (!itemSlot) continue;
      const common = targetSlot.slotTokens.filter((t) => itemSlot.slotTokens.includes(t));
      const diffTarget = targetSlot.slotTokens.filter((t) => !itemSlot.slotTokens.includes(t));
      // At least 2 common tokens forming a stable property core, and at most 1 unknown noisy prefix
      if (common.length >= 2 && diffTarget.length <= 1) {
        robustCandidates.push({ item, slotKey: itemSlot.slotKey, slot: itemSlot });
      }
    }

    if (robustCandidates.length > 0) {
      const candidateKeys = [...new Set(robustCandidates.map((m) => m.slotKey))];
      if (candidateKeys.length > 1) {
        return { matched: false, reason: 'AMBIGUOUS', targetItems: [] };
      }
      matchedActive = robustCandidates;
    }
  }

  if (matchedActive.length === 0) {
    return { matched: false, reason: 'NOT_FOUND', targetItems: [] };
  }

  // Ambiguity check: do matched items belong to distinct slot families?
  const uniqueSlotKeys = [...new Set(matchedActive.map((m) => m.slotKey))];
  if (uniqueSlotKeys.length > 1) {
    return { matched: false, reason: 'AMBIGUOUS', targetItems: [] };
  }

  const primarySlotKey = uniqueSlotKeys[0]!;
  const primarySlot = matchedActive[0]!.slot;

  // Collect the active matched items
  const targets: MemoryItem[] = matchedActive.map((m) => m.item);

  // Also include any historical / superseded items in that exact same slot family
  const historicalCanonical = canonicalMemories.filter((m) => m.status === 'superseded' || m.status === 'archived');
  for (const item of historicalCanonical) {
    const itemSlot = extractSemanticSlot(item);
    if (itemSlot && (itemSlot.slotKey === primarySlotKey || areSameSemanticSlot(primarySlot, itemSlot) || areSameSemanticSlot(targetSlot, itemSlot))) {
      if (!targets.some((t) => t.id === item.id)) {
        targets.push(item);
      }
    }
  }

  const values = [...new Set(targets.map((t) => extractSemanticSlot(t)?.value).filter(Boolean) as string[])];

  return {
    matched: true,
    reason: 'MATCHED',
    targetItems: targets,
    slotKey: primarySlotKey,
    slotTokens: primarySlot.slotTokens,
    values,
  };
}
