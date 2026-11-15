import type { MemoryItem, MemoryInput } from '../../shared/memoryTypes';
import { conflictsWithProjectCorrection, isPersonalPropertyFact, projectFactIdentity } from './projectFacts';
import { extractSemanticSlot, areSameSemanticSlot } from './semanticSlot';

function normalize(text: string): string {
  return text
    .toLocaleLowerCase('tr-TR')
    .replace(/[.!?,;:'"()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fold(text: string): string {
  return normalize(text)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/ı/g, 'i');
}

function calculateWordOverlap(textA: string, textB: string): number {
  const wordsA = new Set(normalize(textA).split(' ').filter((w) => w.length > 2));
  const wordsB = new Set(normalize(textB).split(' ').filter((w) => w.length > 2));

  if (wordsA.size === 0 || wordsB.size === 0) return 0;

  let common = 0;
  for (const word of wordsA) {
    if (wordsB.has(word)) common += 1;
  }

  const unionSize = new Set([...wordsA, ...wordsB]).size;
  return unionSize > 0 ? common / unionSize : 0;
}

type MemoryTopic = {
  key: string;
  value?: string;
};

function extractProfileTopic(item: MemoryInput | MemoryItem): MemoryTopic | null {
  if (item.type !== 'profile') return null;

  const combined = fold(`${item.subject || ''} ${item.content}`);
  const subject = fold(item.subject || '');

  if (
    /(?:universite|university|egitim|education)/u.test(subject) &&
    /\b(?:ytu|yildiz teknik(?: universitesi)?|yildiz technical university)\b/u.test(combined)
  ) {
    return { key: 'profile:education-institution', value: 'ytu' };
  }

  const yearMatch = /\b(10|[1-9])\s*\.?\s*(?:sinif\w*|class(?:es)?|year)\b/u.exec(combined);
  if (yearMatch) return { key: 'profile:education-year', value: yearMatch[1] };

  if (/\b(?:ytu|yildiz teknik(?: universitesi)?|yildiz technical university)\b/u.test(combined)) {
    return { key: 'profile:education-institution', value: 'ytu' };
  }

  if (/\b(?:bolum\w*|department|major)\b/u.test(combined)) {
    const departmentMatch = /\b(?:bolum\w*|department|major)\b\s*[:,-]?\s+(.+)/u.exec(combined);
    return {
      key: 'profile:department',
      value: departmentMatch?.[1]?.replace(/[.!?]+$/gu, '').trim(),
    };
  }

  if (/(?:yasiyorum|oturuyorum|ikamet|live in|living in|wohne in|lebe in)/u.test(combined)) {
    return { key: 'profile:location', value: combined };
  }

  return null;
}

function isDurableType(type: MemoryItem['type'] | MemoryInput['type']): boolean {
  return type === 'decision' || type === 'preference' || type === 'profile' || type === 'task' || type === 'project';
}

export type DeduplicationDecision =
  | { action: 'duplicate'; existingItem: MemoryItem }
  | { action: 'supersede'; supersededItem: MemoryItem }
  | { action: 'create' };

export class MemoryDeduplicator {
  static evaluate(candidate: MemoryInput, existingMemories: MemoryItem[]): DeduplicationDecision {
    const candidateNormSubject = normalize(candidate.subject || '');
    const candidateNormContent = normalize(candidate.content);

    const activeMemories = existingMemories.filter((m) => m.status === 'active');

    // 1. Check for exact duplicate
    for (const item of activeMemories) {
      const itemNormContent = normalize(item.content);
      if (itemNormContent === candidateNormContent) {
        if (candidate.type === 'project' && projectFactIdentity(candidate)?.entity !== projectFactIdentity(item)?.entity) continue;
        return { action: 'duplicate', existingItem: item };
      }
    }

    // 2. Check for semantic slot match across write paths & types (generic conservative slot identity)
    if (candidate.type !== 'project') {
      const candidateSlot = extractSemanticSlot(candidate);
      if (candidateSlot) {
        for (const item of activeMemories) {
          if (item.type === 'project' && !isPersonalPropertyFact(item.subject || '', item.content) && projectFactIdentity(item)?.entity) continue;
          const itemSlot = extractSemanticSlot(item);
          if (itemSlot && areSameSemanticSlot(candidateSlot, itemSlot)) {
            const candVal = candidateSlot.value?.toLowerCase().replace(/\s+/gu, '');
            const itemVal = itemSlot.value?.toLowerCase().replace(/\s+/gu, '');
            // If both slot and value are identical, it is a duplicate
            if (candVal && itemVal && candVal === itemVal) {
              return { action: 'duplicate', existingItem: item };
            }
            // Values differ -> supersede older truth across categories (e.g. DECISION vs PROFILE, or fake PROJECT)
            return { action: 'supersede', supersededItem: item };
          }
        }
      }
    }

    // 3. Check for supersede (same subject or strong topic overlap in decisions/preferences/projects)
    for (const item of activeMemories) {
      const itemNormSubject = normalize(item.subject);

      // Exact or near-identical subject in decisions, preferences, or tasks
      const sameSubject = candidateNormSubject && itemNormSubject && (
        candidateNormSubject === itemNormSubject ||
        candidateNormSubject.includes(itemNormSubject) ||
        itemNormSubject.includes(candidateNormSubject)
      );

      const sameDurableType = item.type === candidate.type && isDurableType(item.type);

      if (sameDurableType && candidate.type === 'project') {
        const next = projectFactIdentity(candidate);
        const prior = projectFactIdentity(item);
        if (next?.entity && next.entity === prior?.entity && candidate.tags?.includes('correction')
            && conflictsWithProjectCorrection(item.content, candidate)) {
          return { action: 'supersede', supersededItem: item };
        }
        // Generic subjects are not semantic slots. Unbound or distinct dimensions coexist.
        if (!next?.entity || next.entity !== prior?.entity || next.slot !== prior.slot) continue;
        if (next.stage === prior.stage && calculateWordOverlap(candidate.content, item.content) > 0.85) {
          return { action: 'duplicate', existingItem: item };
        }
        if (next.kind === 'status') return { action: 'supersede', supersededItem: item };
        continue;
      }

      // Stable profile topics make equivalent paraphrases and state changes
      // deterministic even when the classifier chooses different subjects.
      if (sameDurableType) {
        const candidateTopic = extractProfileTopic(candidate);
        const existingTopic = extractProfileTopic(item);
        if (candidateTopic && existingTopic && candidateTopic.key === existingTopic.key) {
          if (candidateTopic.value && existingTopic.value && candidateTopic.value === existingTopic.value) {
            return { action: 'duplicate', existingItem: item };
          }
          if (!candidateTopic.value && !existingTopic.value && calculateWordOverlap(candidate.content, item.content) > 0.55) {
            return { action: 'duplicate', existingItem: item };
          }
          return { action: 'supersede', supersededItem: item };
        }
      }

      if (sameSubject && sameDurableType) {
        return { action: 'supersede', supersededItem: item };
      }

      // Semantic subject overlap + contradictory terms (e.g. Codex vs Antigravity for development)
      const subjectOverlap = calculateWordOverlap(candidate.subject || candidate.content, item.subject || item.content);
      if (sameDurableType && subjectOverlap > 0.45) {
        const candidateSlot = extractSemanticSlot(candidate);
        const itemSlot = extractSemanticSlot(item);
        if (candidateSlot && itemSlot && !areSameSemanticSlot(candidateSlot, itemSlot)) {
          continue;
        }
        return { action: 'supersede', supersededItem: item };
      }
    }

    return { action: 'create' };
  }
}
