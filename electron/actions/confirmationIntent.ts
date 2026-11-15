/**
 * Confirmation Intent Classifier for ARVEX v0.5.1
 *
 * Conservative evaluation of spoken Turkish confirmation responses.
 *
 * Rules:
 * - Affirmative speech authorizes ONLY the exact pending action_id
 * - Negative speech denies ONLY that pending action_id
 * - Cancel speech cancels ONLY that pending action_id
 * - Ambiguous speech never assumes approval
 * - Conversational change speech invalidates the pending proposal
 */

export type ConfirmationIntentType =
  | 'POSITIVE'
  | 'NEGATIVE'
  | 'CANCEL'
  | 'CHANGE'
  | 'AMBIGUOUS'
  | 'UNRELATED';

export interface ConfirmationIntent {
  type: ConfirmationIntentType;
  rawText: string;
  normalizedText: string;
  reason?: string;
}

const AMBIGUOUS_WORDS = [
  'belki',
  'bilmiyorum',
  'emin değilim',
  'emin degilim',
  'ne bileyim',
  'fark etmez',
  'farketmez',
  'kararsızım',
  'kararsizim',
  'sonra bakarız',
  'sonra',
  'düşünmem lazım',
  'dusunmem lazim',
  'bakalım',
  'bakalim',
];

const CHANGE_PATTERNS = [
  /(?<!\p{L})mesajı\s+.+\s+yap(?!\p{L})/u,
  /(?<!\p{L})mesajı\s+değiştir(?!\p{L})/u,
  /(?<!\p{L})mesaji\s+degistir(?!\p{L})/u,
  /(?<!\p{L})şöyle\s+(?:yaz|gönder|yap)(?!\p{L})/u,
  /(?<!\p{L})soyle\s+(?:yaz|gonder|yap)(?!\p{L})/u,
  /(?<!\p{L})metni\s+değiştir(?!\p{L})/u,
  /(?<!\p{L})metni\s+.+\s+yap(?!\p{L})/u,
  /(?<!\p{L})değiştir(?!\p{L})/u,
  /(?<!\p{L})degistir(?!\p{L})/u,
  /(?<!\p{L})yerine\s+.+\s+yaz(?!\p{L})/u,
];

const POSITIVE_PHRASES = new Set([
  'evet',
  'evet gönder',
  'evet gonder',
  'evet lütfen',
  'evet lutfen',
  'evet yap',
  'evet onayla',
  'onaylıyorum',
  'onayliyorum',
  'onay veriyorum',
  'onayla',
  'tamam onayla',
  'tamamdır onayla',
  'tamamdir onayla',
  'tamam yap',
  'tamamdır',
  'tamamdir',
  'tamam',
  'yap',
  'gönder',
  'gonder',
  'olur',
  'tabii',
  'tabii ki',
  'tabi',
  'tabiki',
]);

const NEGATIVE_PHRASES = new Set([
  'hayır',
  'hayir',
  'gönderme',
  'gonderme',
  'yapma',
  'istemiyorum',
  'hayır gönderme',
  'hayir gonderme',
  'hayır yapma',
  'hayir yapma',
  'hayır istemiyorum',
  'hayir istemiyorum',
  'olmaz',
  'bunu yapma',
]);

const CANCEL_PHRASES = new Set([
  'iptal',
  'iptal et',
  'vazgeç',
  'vazgec',
  'vazgeçtim',
  'vazgectim',
  'boşver',
  'bosver',
  'boş ver',
  'bos ver',
  'durdur',
]);

export function normalizeUtterance(text: string): string {
  return text
    .trim()
    .normalize('NFC')
    .toLocaleLowerCase('tr-TR')
    .replace(/[.,/#!$%^&*;:{}=\-_`~()?"'’]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function parseConfirmationIntent(rawText: string): ConfirmationIntent {
  const normalized = normalizeUtterance(rawText);

  if (!normalized) {
    return { type: 'UNRELATED', rawText, normalizedText: normalized };
  }

  // 1. Check for change/correction intent before simple yes/no
  for (const pattern of CHANGE_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        type: 'CHANGE',
        rawText,
        normalizedText: normalized,
        reason: 'User requested a change or correction to arguments.',
      };
    }
  }

  // 2. Check for conflicting or ambiguous language
  const hasPositiveToken = /(?<!\p{L})(?:evet|onay|tamam|yap|gönder|olur)(?!\p{L})/u.test(normalized);
  const hasNegativeToken = /(?<!\p{L})(?:hayır|hayir|gönderme|gonderme|yapma|iptal|vazgeç|olmaz)(?!\p{L})/u.test(normalized);
  if (hasPositiveToken && hasNegativeToken) {
    return {
      type: 'AMBIGUOUS',
      rawText,
      normalizedText: normalized,
      reason: 'Utterance contains both positive and negative tokens.',
    };
  }

  for (const ambig of AMBIGUOUS_WORDS) {
    if (normalized.includes(ambig)) {
      return {
        type: 'AMBIGUOUS',
        rawText,
        normalizedText: normalized,
        reason: `Utterance contains ambiguous phrase "${ambig}".`,
      };
    }
  }

  // 3. Exact matching against known positive phrases
  if (POSITIVE_PHRASES.has(normalized)) {
    return { type: 'POSITIVE', rawText, normalizedText: normalized };
  }

  // 4. Exact matching against known negative phrases
  if (NEGATIVE_PHRASES.has(normalized)) {
    return { type: 'NEGATIVE', rawText, normalizedText: normalized };
  }

  // 5. Exact matching against known cancel phrases
  if (CANCEL_PHRASES.has(normalized)) {
    return { type: 'CANCEL', rawText, normalizedText: normalized };
  }

  // 6. Leading word matching for short confirmations (e.g. "evet teşekkürler")
  const words = normalized.split(' ');
  if (words.length <= 3) {
    if (words[0] === 'evet') {
      return { type: 'POSITIVE', rawText, normalizedText: normalized };
    }
    if (words[0] === 'hayır' || words[0] === 'hayir') {
      return { type: 'NEGATIVE', rawText, normalizedText: normalized };
    }
    if (words[0] === 'iptal') {
      return { type: 'CANCEL', rawText, normalizedText: normalized };
    }
  }

  // 7. Compound confirmation with secondary clause or explicit memory
  // e.g. "Evet, ayrıca kardeşimin adı Ahmet, bunu kaydet."
  if (/^(?:evet|onaylıyorum|onayliyorum|tamam)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]+/iu.test(rawText.trim())) {
    const remainder = rawText.trim().replace(/^(?:evet|onaylıyorum|onayliyorum|tamam)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]*/iu, '');
    if (/(?:bunu|şunu|onu)?\s*(?:kaydet|hatırla|hafızana kaydet|hafızana al|hafızama kaydet|hafızama al|aklında tut|not et|unutma)\b/iu.test(remainder)) {
      return { type: 'POSITIVE', rawText, normalizedText: normalized };
    }
  }

  if (/^(?:hayır|hayir)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]+/iu.test(rawText.trim())) {
    const remainder = rawText.trim().replace(/^(?:hayır|hayir)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]*/iu, '');
    if (/(?:bunu|şunu|onu)?\s*(?:kaydet|hatırla|hafızana kaydet|hafızana al|hafızama kaydet|hafızama al|aklında tut|not et|unutma)\b/iu.test(remainder)) {
      return { type: 'NEGATIVE', rawText, normalizedText: normalized };
    }
  }

  if (/^(?:iptal|vazgeç|vazgec)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]+/iu.test(rawText.trim())) {
    const remainder = rawText.trim().replace(/^(?:iptal|vazgeç|vazgec)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]*/iu, '');
    if (/(?:bunu|şunu|onu)?\s*(?:kaydet|hatırla|hafızana kaydet|hafızana al|hafızama kaydet|hafızama al|aklında tut|not et|unutma)\b/iu.test(remainder)) {
      return { type: 'CANCEL', rawText, normalizedText: normalized };
    }
  }

  return { type: 'UNRELATED', rawText, normalizedText: normalized };
}

