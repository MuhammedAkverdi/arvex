import type { MemoryItem, MemoryInput } from '../../shared/memoryTypes';

function normalizeText(text: string): string {
  return text
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/gu, 'i')
    .replace(/İ/gu, 'i')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/['’`"]/gu, '')
    .replace(/[.!?,;:\-_()]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Words that provide zero semantic slot distinction across write paths. */
export const USER_NOISE_WORDS = new Set([
  'kullanici',
  'kullanicinin',
  'kullaniciya',
  'kullanicida',
  'kullanicidan',
  'benim',
  'ben',
  'bana',
  'bende',
  'benden',
  'benimle',
  'my',
  'i',
  'me',
  'user',
  'users',
  'the',
  'a',
  'an',
  'is',
  'are',
  'sunu',
  'bunu',
  'bunun',
  'sunun',
  'bir',
  've',
  'ile',
  'icin',
  'olan',
  'olarak',
  'artik',
  'duzelt',
  'duzeltme',
  'duzeltiyorum',
  'guncelle',
  'degistir',
  'degistirildi',
  'degistirildigi',
  'aslinda',
  'lutfen',
  'please',
  'correct',
  'actually',
  'hatirla',
  'kaydet',
  'unutma',
  'aklında',
  'tut',
  'belirlenmis',
  'belirlenmistir',
  'belirlendi',
  'oldugunu',
  'oldugu',
  'belirtti',
  'soyledi',
  'yaz',
  'not',
  'et',
  'guncellendi',
  'guncellendigi',
  'duzeltildi',
  'duzeltildigi',
  'edildi',
  'edildigi',
  'yapildi',
  'yapildigi',
]);

/**
 * Conservative Turkish noun stemmer for semantic slots.
 * Strips common possessive, copula, and case suffixes without destroying roots.
 */
export function stemTurkishNoun(token: string): string {
  let w = token.trim();
  if (w.length <= 2) return w;

  // 1. Copula endings: -dir, -tir, -dur, -tur, etc.
  w = w.replace(/(?:[dt][iu]r)$/u, '');

  // 2. Possessive + accusative (e.g. -umu, -ümü, -ımı, -imi, -unu, -ünü, -ını, -ini, -sini, -sunu)
  w = w.replace(/(?:[iu]m[iu]|[iu]n[iu]|s[iu]n[iu])$/u, '');
  if (w.length > 4) {
    w = w.replace(/(?:[aeiou]m[iu])$/u, (m) => m[0] || '');
  }

  // 3. Genitive (-nın, -nin, -nun, -nün, -ın, -in, -un, -ün)
  w = w.replace(/(?:n?[iu]n)$/u, '');

  // 4. Ablative / locative / dative (-dan, -den, -tan, -ten, -da, -de, -ta, -te, -ya, -ye, -a, -e)
  if (w.length > 4) {
    w = w.replace(/(?:[dt][ae]n|[dt][ae]|[yY][ae])$/u, '');
  }

  // 5. Possessive 1sg / 3sg (-ım, -im, -um, -üm, -m, -sı, -si, -su, -sü, -ı, -i, -u, -ü)
  if (w.length > 3) {
    // Check two-letter possessive first: -um, -im, -si, -su
    if (/(?:[iu]m|s[iu])$/u.test(w)) {
      w = w.replace(/(?:[iu]m|s[iu])$/u, '');
    } else if (/(?:[iu])$/u.test(w)) {
      w = w.slice(0, -1);
    } else if (/(?:[aeiou]m)$/u.test(w)) {
      w = w.slice(0, -1);
    }
  }

  return w;
}

export interface SemanticSlotInfo {
  /** Deterministic sorted key of the attribute stems, e.g. "kabul:kod:m5" */
  slotKey: string;
  /** Individual stemmed tokens defining the attribute */
  slotTokens: string[];
  /** Value string or code asserted for this slot */
  value?: string;
  /** Full normalized source string */
  normalizedSource: string;
}

function isStageOrVersionModifier(token: string): boolean {
  return /^[mv]\d+$/iu.test(token);
}

/**
 * Checks if a token is likely a value identifier (alphanumeric code, proper key, or distinct data).
 * e.g. "ATLAS27", "ATLAS28", "NOVA41", "NOVA42", "XYZ99"
 */
function isCodeOrIdentifierValue(token: string): boolean {
  if (isStageOrVersionModifier(token)) return false;
  // Contains both letters and digits, e.g. ATLAS27, NOVA41
  if (/[a-zA-Z]/u.test(token) && /\d/u.test(token)) return true;
  // Pure numbers
  if (/^\d+$/u.test(token)) return true;
  return false;
}

function cleanValueToken(token: string): string {
  return token.replace(/(?:[dt][iu]r)$/u, '').trim();
}

export interface ExtractSemanticSlotOptions {
  /** When true (e.g. in forget queries), the entire phrase specifies the target slot */
  isTargetSlotOnly?: boolean;
}

/**
 * Extracts the canonical semantic slot and value from a MemoryItem or MemoryInput.
 */
export function extractSemanticSlot(
  item: MemoryItem | MemoryInput | string,
  options: ExtractSemanticSlotOptions = {},
): SemanticSlotInfo | null {
  const rawSubject = typeof item === 'string' ? '' : (item.subject || '');
  const rawContent = typeof item === 'string' ? item : item.content;

  const normSubject = normalizeText(rawSubject);
  const normContent = normalizeText(rawContent);
  const combined = normSubject ? `${normSubject} ${normContent}` : normContent;

  const allTokens = combined
    .split(/\s+/u)
    .filter((t) => t.length > 0 && !USER_NOISE_WORDS.has(t));

  if (allTokens.length === 0) return null;

  // If this is a target slot query (forget command), the entire query describes the slot
  if (options.isTargetSlotOnly) {
    const stemmedTokens = [
      ...new Set(
        allTokens
          .map((t) => stemTurkishNoun(t))
          .filter((t) => t.length > 1 && !USER_NOISE_WORDS.has(t)),
      ),
    ].sort();

    if (stemmedTokens.length === 0) return null;
    return {
      slotKey: stemmedTokens.join(':'),
      slotTokens: stemmedTokens,
      normalizedSource: combined,
    };
  }

const PROPERTY_NOUN_WORDS = new Set([
  'anahtar',
  'kod',
  'sifre',
  'sinif',
  'yil',
  'yas',
  'tarih',
  'ay',
  'gun',
  'ad',
  'isim',
  'renk',
  'meyve',
  'sehir',
  'ulke',
  'dil',
  'test',
  'kabul',
]);

  // Identify candidate code or specific value token (e.g. atlas27, nova41, nova 42, etc.)
  let rawValueTokens: string[] = [];
  let valueToken: string | undefined;

  // 1. Check for two-token value at end: [nameToken, numberToken] e.g. "nova 41", "atlas 28", "no 41"
  if (allTokens.length >= 2) {
    const lastTok = cleanValueToken(allTokens[allTokens.length - 1]!);
    const prevTok = cleanValueToken(allTokens[allTokens.length - 2]!);
    if (
      /^\d+$/u.test(lastTok) &&
      /^[a-zA-Z]+$/u.test(prevTok) &&
      !isStageOrVersionModifier(prevTok) &&
      !PROPERTY_NOUN_WORDS.has(stemTurkishNoun(prevTok))
    ) {
      rawValueTokens = [allTokens[allTokens.length - 2]!, allTokens[allTokens.length - 1]!];
      valueToken = `${prevTok}${lastTok}`.toLowerCase();
    }
  }

  // 2. If not found, check single token from the end (alphanumeric code or pure number)
  if (rawValueTokens.length === 0) {
    for (let i = allTokens.length - 1; i >= 0; i--) {
      const tok = allTokens[i]!;
      const cleaned = cleanValueToken(tok);
      if (isCodeOrIdentifierValue(cleaned)) {
        rawValueTokens = [tok];
        valueToken = cleaned.toLowerCase();
        break;
      }
    }
  }

  // If subject is distinct from content (e.g. subject: "Kullanıcı M5 Kabul Kodu", content: "... ATLAS28"),
  // subject contains the slot tokens and content contains the value.
  // Note: if subject is merely a truncated prefix of content (e.g. content.slice(0, 40)), ignore it.
  let slotCandidateTokens: string[] = [];
  if (normSubject && normSubject !== normContent && !normContent.startsWith(normSubject)) {
    const subjectTokens = normSubject
      .split(/\s+/u)
      .filter((t) => t.length > 0 && !USER_NOISE_WORDS.has(t));
    if (subjectTokens.length > 0) {
      slotCandidateTokens = subjectTokens;
    }
  }

  if (slotCandidateTokens.length === 0) {
    // If value tokens were found, slot tokens are everything except the value tokens
    if (rawValueTokens.length > 0) {
      slotCandidateTokens = allTokens.filter((t) => !rawValueTokens.includes(t));
    } else if (allTokens.length >= 2) {
      // Last token might be a single-word value (e.g. "renk mavi", "meyve erik")
      valueToken = cleanValueToken(allTokens[allTokens.length - 1]!).toLowerCase();
      slotCandidateTokens = allTokens.slice(0, -1);
    } else {
      slotCandidateTokens = allTokens;
    }
  } else if (rawValueTokens.length > 0) {
    slotCandidateTokens = slotCandidateTokens.filter((t) => !rawValueTokens.includes(t));
  }

  // Stem each slot token
  const stemmedSlotTokens = [
    ...new Set(
      slotCandidateTokens
        .map((t) => stemTurkishNoun(t))
        .filter((t) => t.length > 1 && !USER_NOISE_WORDS.has(t)),
    ),
  ].sort();

  if (stemmedSlotTokens.length === 0) return null;

  const slotKey = stemmedSlotTokens.join(':');

  return {
    slotKey,
    slotTokens: stemmedSlotTokens,
    value: valueToken,
    normalizedSource: combined,
  };
}

const GENERIC_CATEGORY_WORDS = new Set([
  'karar',
  'tercih',
  'not',
  'bilgi',
  'durum',
  'asama',
  'test',
  'proje',
  'gorev',
  'kural',
  'sey',
  'konu',
]);

/**
 * Returns true if two items represent the exact same semantic slot.
 * Conservative: requires exact token set equivalence or strict subset equivalence.
 */
export function areSameSemanticSlot(slotA: SemanticSlotInfo, slotB: SemanticSlotInfo): boolean {
  if (slotA.slotKey === slotB.slotKey) return true;

  // Stage or version modifier mismatch must never match: e.g. m5 vs m4, v1 vs v2
  const stageA = slotA.slotTokens.filter(isStageOrVersionModifier);
  const stageB = slotB.slotTokens.filter(isStageOrVersionModifier);
  if (stageA.length > 0 && stageB.length > 0 && stageA.some((s, idx) => s !== stageB[idx])) {
    return false;
  }

  // If both contain code tokens or multiple tokens, require token set equality
  if (slotA.slotTokens.length === slotB.slotTokens.length) {
    return slotA.slotTokens.every((t, i) => t === slotB.slotTokens[i]);
  }

  // Subset check with high precision: e.g. "m5 kabul kod" vs "kabul kod" when both refer to m5
  const setA = new Set(slotA.slotTokens);
  const setB = new Set(slotB.slotTokens);

  let common = 0;
  for (const t of setA) {
    if (setB.has(t)) common++;
  }

  const minLen = Math.min(slotA.slotTokens.length, slotB.slotTokens.length);
  const maxLen = Math.max(slotA.slotTokens.length, slotB.slotTokens.length);

  // If one of the slots has only 1 token and that token is a specific non-generic term (e.g. "antigravity")
  if (minLen === 1 && common === 1) {
    const singleToken = slotA.slotTokens.length === 1 ? slotA.slotTokens[0]! : slotB.slotTokens[0]!;
    if (!GENERIC_CATEGORY_WORDS.has(singleToken) && !isStageOrVersionModifier(singleToken) && singleToken.length > 2) {
      return true;
    }
  }

  // If at least 2 tokens match and similarity >= 0.66
  return common >= 2 && (common / maxLen >= 0.66 || (common === minLen && maxLen - minLen <= 1));
}
