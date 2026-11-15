import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { GoogleGenAIOptions, Schema } from '@google/genai';
import { ARVEX_CONFIG } from '../../shared/arvexConfig';
import type {
  MemoryClassificationCandidate,
  MemoryClassificationResult,
  MemoryType,
} from '../../shared/memoryTypes';
import { SecretSanitizer } from './secretSanitizer';
import {
  developmentPreview,
  isDevelopmentDiagnosticsEnabled,
  temporarilyHideDeveloperApiKeys,
} from '../debugDiagnostics';
import {
  VERTEX_MEMORY_PROVIDER_ENDPOINT,
  diagnoseMemoryProviderError,
  formatMemoryProviderDiagnostics,
  type MemoryProviderDiagnostics,
} from './memoryProviderDiagnostics';

export interface ExplicitCommandResult {
  isExplicit: boolean;
  action: 'remember' | 'forget' | 'none';
  extractedText?: string;
  query?: string;
}

export interface VertexMemoryProviderConfig {
  project: string;
  location: string;
  thinkingLevel: ThinkingLevel;
}

export interface MemoryClassifierClient {
  models: {
    generateContent(parameters: {
      model: string;
      contents: string;
      config: {
        responseMimeType: string;
        responseSchema: Schema;
        thinkingConfig: { thinkingLevel: ThinkingLevel };
        httpOptions: {
          timeout: number;
          retryOptions: { attempts: number };
        };
      };
    }): Promise<{ text?: string | null }>;
  };
}

export type MemoryClassifierClientFactory = (
  config: VertexMemoryProviderConfig,
) => MemoryClassifierClient;

export const MEMORY_CLASSIFIER_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    shouldRemember: { type: Type.BOOLEAN },
    memories: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          type: {
            type: Type.STRING,
            enum: ['profile', 'preference', 'person', 'project', 'decision', 'task', 'episodic'],
          },
          subject: { type: Type.STRING },
          memory: { type: Type.STRING },
          context: { type: Type.STRING },
          confidence: { type: Type.NUMBER },
          tags: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ['type', 'subject', 'memory', 'context', 'confidence', 'tags'],
      },
    },
  },
  required: ['shouldRemember', 'memories'],
};

export function resolveVertexMemoryProviderConfig(
  environment: NodeJS.ProcessEnv = process.env,
): VertexMemoryProviderConfig {
  return {
    project: environment.GOOGLE_CLOUD_PROJECT?.trim() ?? '',
    location: environment.GOOGLE_CLOUD_LOCATION?.trim() || 'global',
    thinkingLevel: ThinkingLevel.LOW,
  };
}

export function buildVertexMemoryClientOptions(
  config: VertexMemoryProviderConfig,
): GoogleGenAIOptions {
  return {
    vertexai: true,
    project: config.project,
    location: config.location,
  };
}

export function createVertexMemoryClassifierClient(
  config: VertexMemoryProviderConfig,
): MemoryClassifierClient {
  // Deliberately omit apiKey: the Node SDK uses Application Default
  // Credentials for Vertex when project/location are supplied. The installed
  // SDK also inspects API-key environment variables and prints a misleading
  // precedence warning, so hide those variables only during synchronous client
  // construction; the existing Live client keeps its explicit key unchanged.
  return temporarilyHideDeveloperApiKeys(() => (
    new GoogleGenAI(buildVertexMemoryClientOptions(config)) as unknown as MemoryClassifierClient
  ));
}

export interface MemoryClassifierOptions {
  /** The caller already ran the cheap local gate before enqueueing the job. */
  prefiltered?: boolean;
  /** Preserve the legacy fallback contract unless the bounded worker asks for errors. */
  throwOnApiError?: boolean;
  /** Attempt number supplied by the bounded background worker for diagnostics. */
  attempt?: number;
  /** Total bounded attempts supplied by the bounded background worker. */
  maxAttempts?: number;
  /** Injectable Vertex client for deterministic tests; production uses the SDK factory above. */
  clientFactory?: MemoryClassifierClientFactory;
  /** Injectable provider settings for deterministic tests. */
  providerConfig?: VertexMemoryProviderConfig;
}

export class MemoryClassifierApiError extends Error {
  readonly status?: number;
  readonly diagnostics: MemoryProviderDiagnostics;

  constructor(diagnosticsOrStatus: MemoryProviderDiagnostics | number | undefined) {
    const diagnostics = typeof diagnosticsOrStatus === 'number' || diagnosticsOrStatus === undefined
      ? diagnoseMemoryProviderError(
        diagnosticsOrStatus === undefined ? new Error('Memory classifier provider failed.') : { status: diagnosticsOrStatus },
        ARVEX_CONFIG.memoryModel,
      )
      : diagnosticsOrStatus;
    super(`Memory classifier provider failed: ${diagnostics.failureClass}${diagnostics.status ? ` (${diagnostics.status})` : ''}.`);
    this.name = 'MemoryClassifierApiError';
    this.status = diagnostics.status;
    this.diagnostics = diagnostics;
  }
}

// "Hatırla: benim adım Ali", "Bunu hatırla: ...", "Şunu hatırla. ...", "Şunu hatırla X"
const PREFIX_REMEMBER_PATTERNS = [
  /(?:^|\s)(?:(?:bunu|şunu|bunu da|şunu da)\s+)?hatırla\s*(?:ki\s+)?[:.,;!\s]+(.+)$/iu,
  /(?:^|\s)(?:(?:bunu|şunu|bunu da|şunu da)\s+)?(?:hafızana kaydet|aklında\s+(?:tut|kalsın)|aklına\s+yaz)\s*[:.,;!\s]+(.+)$/iu,
  /(?:^|\s)(?:bunu|şunu|bunu da|şunu da)\s+kaydet\s*[:.,;!\s]+(.+)$/iu,
  /^\s*kaydet\s*[:.,;!]+\s*(.+)$/iu,
  /(?:^|\s)(?:bunu|şunu|bunu da|şunu da)\s+unutma\s*(?:ki\s+)?[:.,;!\s]+(.+)$/iu,
  /^\s*unutma\s*(?:ki\s+)?[:.,;!]+\s*(.+)$/iu,
  /(?:^|\s)(?:bunu|şunu|bunu da|şunu da)\s+not\s+et\s*[:.,;!\s]+(.+)$/iu,
  /^\s*not\s+et\s*[:.,;!]+\s*(.+)$/iu,
  /(?:^|\s)(?:remember\s+(?:this|that)|remember|keep in mind)\s*[:.,;!\s]+(.+)$/iu,
];

// ── Suffix patterns: fact BEFORE command word ──
// "Benim adım Ali, bunu kaydet", "Benim adım Ali hatırla"
// Captures group 1 = the fact (everything before the trailing command)
const SUFFIX_REMEMBER_PATTERNS = [
  // "<fact>, bunu kaydet/hatırla/aklında tut", "<fact>. Onu da hafızama kaydet"
  /^(.+?)[,،;.!]*\s+(?:bunu|şunu|onu)(?:\s+d[ae])?\s+(?:kaydet|hatırla|aklında tut|hafızana kaydet|hafızana al|hafızama kaydet|hafızama al|not et)\s*[.!]*$/i,
  // "<fact>, hatırla" / "<fact>, kaydet" / "<fact>, aklında tut" (without bunu/şunu)
  /^(.+?)[,،;.!]+\s*(?:hatırla|kaydet|aklında tut|aklında kalsın|hafızana kaydet|hafızana al|hafızama kaydet|hafızama al|not et)\s*[.!]*$/i,
  // "<fact> hatırla" / "<fact> kaydet" (no comma, but command is clearly a suffix)
  /^(.+?)\s+(?:hatırla|kaydet|aklında tut|aklında kalsın|hafızana kaydet|hafızana al|hafızama kaydet|hafızama al)\s*[.!]*$/i,
  // "<fact> olarak kaydet/hatırla"
  /^(.+?)\s+olarak\s+(?:kaydet|hatırla|hafızana kaydet|not et)\s*[.!]*$/i,
  // English: "<fact>, remember this" / "<fact>, save this"
  /^(.+?)[,،;.!]*\s+(?:remember\s+(?:this|that)|save\s+(?:this|that))\s*[.!]*$/i,
];

// Words that are command-only and should be stripped from extracted fact text
const COMMAND_NOISE_WORDS = /\b(?:bunu|şunu|lütfen|please)\b/gi;

const CONFIRMATION_PREAMBLE_PATTERN = /^(?:(?:evet|tamam|onaylıyorum|onayliyorum|peki|olur|tabii|tabi)(?:[,\s!.:]+(?:ayrıca|ayrica|ve|bir de))?[,\s!.:]+|(?:ayrıca|ayrica|bir de)[,\s!.:]+)/iu;

// Referential forget: the FINAL clause is only a pronoun or a "just saved"
// reference plus the forget verb. It maps to query "last", which the Live
// service resolves solely to the exact ID of its latest explicit write.
// "Bunu sil", "Onu hafızandan sil", "…kaydettin ya. Onu sil", "Unut onu"
const REFERENTIAL_LAST_FORGET_PATTERN = /^(?:lütfen\s+)?(?:bunu|şunu|onu)(?:\s+d[ae])?\s+(?:unut|sil|hafızandan\s+sil|hafızadan\s+sil)(?:\s+lütfen)?$|^(?:lütfen\s+)?(?:unut|sil)\s+(?:bunu|şunu|onu)$/iu;
// "Az önce kaydettiğimi sil", "Demin hafızana kaydettiğimi unut", "Son kaydettiğimi sil"
const DEICTIC_LAST_FORGET_PATTERN = /^(?:lütfen\s+)?(?:az\s+önce|demin|biraz\s+önce|en\s+son|son)\s+(?:(?:hafızana|hafızaya|hafızama)\s+)?(?:kaydettiğim|kaydettiğin|söylediğim|eklediğim|eklediğin|yazdığın)\p{L}*\s+(?:unut|sil|hafızandan\s+sil)$/iu;

// Same referential command as the TERMINAL clause of a longer utterance, after
// punctuation ("…kaydettin ya, onu sil", "Kaydetmiştik; onu unut") or after a
// discourse word ("Tamam onu sil"). A plain space after an arbitrary word is
// not enough, so "<target> onu sil" never silently becomes "last".
const TERMINAL_REFERENTIAL_FORGET_PATTERN = /(?:[,;:.!?]\s*|(?:^|[\s,;:.!?])(?:tamam|peki|evet|hadi|şimdi|o\s+zaman)\s*,?\s+)(?:lütfen\s+)?(?:bunu|şunu|onu)(?:\s+d[ae])?\s+(?:unut|sil|hafızandan\s+sil|hafızadan\s+sil)(?:\s+lütfen)?$/iu;

/** Last sentence/clause of an utterance, without terminal punctuation. */
function finalClause(text: string): string {
  const parts = text.split(/[.!?;]+\s*/u).map((part) => part.trim()).filter(Boolean);
  return (parts.at(-1) ?? '').replace(/^[,\s]+/u, '').trim();
}

const EXPLICIT_FORGET_PATTERNS = [
  // Direct generic: "Bunu unut", "Şunu hafızandan sil", "Unut bunu"
  /^(?:lütfen\s+)?(?:bunu|şunu|bunu da|şunu da)?\s*(?:unut|hafızandan sil|sil)$/i,
  /^(?:lütfen\s+)?(?:unut|sil|hafızandan sil)\s+(?:bunu|şunu)$/i,
  // English: "forget this", "forget about X"
  /^(?:please\s+)?(?:forget about|forget|delete from memory)\s+(.+)$/i,
  // Turkish targeted: "Antigravity kararını unut", "Antigravity hakkındaki bilgiyi sil", "Antigravity unut"
  /(?:^|\s)(.+?)\s+(?:hakkındaki|ile ilgili|konusundaki|adındaki)?\s*(?:bilgiyi|bilgisini|bilgileri|hafızayı|hafızanı|kararı|kararını|notu|notları|tercihi|tercihini)?\s*(?:unut|sil|hafızandan sil)$/i,
];

const MEMORY_TYPES: MemoryType[] = [
  'profile',
  'preference',
  'person',
  'project',
  'decision',
  'task',
  'episodic',
];

const GREETING_OR_PLEASANTRY_PATTERN = /^(?:merhaba|selam|hello|hi|hey|günaydın|iyi akşamlar|iyi geceler|good morning|good evening|hoş geldin)(?:\s+\p{L}{2,}){0,3}(?:\s+(?:nasılsın|naber|how are you))?$/iu;
const ACKNOWLEDGEMENT_PATTERN = /^(?:tamam|olur|evet|hayır|hmm+|hm+|peki|anladım|teşekkür ederim|teşekkürler|sağ ol|sağol|okay|ok|yes|no|got it|sure|thanks|thank you|right)$/iu;
const TEMPORARY_CHATTER_PATTERN = /^(?:(?:ben de\s+)?(?:iyiyim|iyi gidiyor|yorgunum|uykum var|sıkıldım)|güzel bir gün geçiriyorum|(?:bugün\s+)?hava\s+(?:çok\s+)?güzel)$/iu;
const GENERIC_REQUEST_PATTERN = /^(?:(?:lütfen|please)\s+)?(?:.*\s+)?(?:anlat|açıkla|özetle|göster|yardım et|düzelt|çöz|tanımla|cevapla|explain|show|tell me|summarize|fix|correct|help)(?:\s+.*)?[.!?]*$/iu;
const IMPERATIVE_BRAIN_PATTERN = /^(?:(?:bana|bunu|lütfen|please)\s+)?(?:.*\s+)?(?:araştır(?:ır\s+mısın|sana|ın|ınız)?|web'?den\s+kontrol\s+et|internetten\s+kontrol\s+et|kontrol\s+(?:et(?:sene|in|iniz)?|ed(?:er\s+misin|ebilir\s+misin)?)|(?:detaylı(?:ca)?\s+)?analiz\s+(?:et(?:sene|in|iniz)?|ed(?:er\s+misin|ebilir\s+misin)?)|derin(?:lemesine)?\s+düşün(?:erek|sene|ür\s+müsün|ün|ünüz)?|(?:detaylı(?:ca)?\s+)?incele(?:sene|r\s+misin|yin|yiniz)?|(?:detaylı(?:ca)?\s+)?değerlendir(?:sene|ir\s+misin|in|iniz)?|(?:detaylı(?:ca)?\s+)?karşılaştır(?:sana|ır\s+mısın|ın|ınız)?|analyze|investigate|think\s+deeply|evaluate|compare)(?![\p{L}\p{N}])(?:\s+.*)?[.!?]*$/iu;
const QUESTION_WORD_PATTERN = /(?:^|\s)(?:ne|nedir|nasıl|nasılsın|nerede|nereden|hangi|kim|kimim|neden|kaç|mı|mi|mu|mü|what|where|when|who|why|how|which|is it|do i|am i)(?:\s|$)/iu;
const SHORT_FACT_SIGNAL_PATTERN = /(?:^|\s)(?:ben|benim|adım|ismim|i|i'm|i am|my|ich|mein|öğrenci|okuy\w*|study\w*|live\w*|work\w*|wohne\w*|lebe\w*|tercih\w*|prefer\w*|favori|favorite|kullan\w*|use\w*|plan\w*|hedef\w*)(?:\s|$)/iu;

function normalizeWhitespace(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function stripTerminalPunctuation(text: string): string {
  return text.replace(/[.!?…。]+$/gu, '').trim();
}

function splitCandidateClauses(text: string): string[] {
  return text
    .split(/(?<!\p{N}[.!?])(?<=[.!?])\s+|\n+/gu)
    .flatMap((sentence) => sentence.split(/[,;،:]/u))
    .map(normalizeWhitespace)
    .filter(Boolean);
}

function isGreetingOrPleasantry(text: string): boolean {
  return GREETING_OR_PLEASANTRY_PATTERN.test(stripTerminalPunctuation(text));
}

function isAcknowledgement(text: string): boolean {
  return ACKNOWLEDGEMENT_PATTERN.test(stripTerminalPunctuation(text));
}

function isTemporaryChatter(text: string): boolean {
  return TEMPORARY_CHATTER_PATTERN.test(stripTerminalPunctuation(text));
}

function isGenericRequest(text: string): boolean {
  return GENERIC_REQUEST_PATTERN.test(text.trim());
}

function isImperativeBrainRequest(text: string): boolean {
  return IMPERATIVE_BRAIN_PATTERN.test(stripTerminalPunctuation(text.trim()));
}

function isQuestionLike(text: string): boolean {
  const trimmed = text.trim();
  return /\?\s*$/u.test(trimmed) || QUESTION_WORD_PATTERN.test(stripTerminalPunctuation(trimmed));
}

function looksLikeTranscriptNoise(text: string): boolean {
  const characters = Array.from(text);
  const lettersOrNumbers = characters.filter((character) => /[\p{L}\p{N}]/u.test(character)).length;
  if (lettersOrNumbers < 2) return true;

  const nonWhitespace = characters.filter((character) => !/\s/u.test(character)).length;
  if (nonWhitespace > 0 && lettersOrNumbers / nonWhitespace < 0.45) return true;

  const words = text
    .split(/[^\p{L}\p{N}'’-]+/u)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length <= 2 && !SHORT_FACT_SIGNAL_PATTERN.test(text)) return true;

  const normalizedWords = words.map((word) => word.toLocaleLowerCase('tr-TR'));
  const uniqueWords = new Set(normalizedWords);
  if (normalizedWords.length >= 3 && uniqueWords.size === 1) return true;

  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeClassifierCandidate(value: unknown): MemoryClassificationCandidate | null {
  if (!isRecord(value) || value.shouldRemember === false) return null;

  const memory = typeof value.memory === 'string' ? value.memory.trim() : '';
  if (!memory) return null;

  const subject = typeof value.subject === 'string' && value.subject.trim()
    ? value.subject.trim()
    : memory.slice(0, 60);
  const type = typeof value.type === 'string' && MEMORY_TYPES.includes(value.type as MemoryType)
    ? value.type as MemoryType
    : 'decision';
  const confidence = typeof value.confidence === 'number' && Number.isFinite(value.confidence)
    ? Math.min(1, Math.max(0, value.confidence))
    : 0;
  const context = typeof value.context === 'string' && value.context.trim()
    ? value.context.trim()
    : undefined;
  const tags = Array.isArray(value.tags)
    ? value.tags.map((tag) => String(tag).toLowerCase().trim()).filter(Boolean)
    : [];

  return { type, subject, memory, context, confidence, tags };
}

function emptyClassification(candidateCount = 0): MemoryClassificationResult {
  return {
    shouldRemember: false,
    type: 'decision',
    subject: '',
    memory: '',
    confidence: 0,
    tags: [],
    memories: [],
    classifierCandidateCount: candidateCount,
  };
}

function vertexConfigurationDiagnostics(
  model: string,
  config: VertexMemoryProviderConfig,
  reason: string,
  message: string,
  attempt: number,
  maxAttempts: number,
): MemoryProviderDiagnostics {
  const normalizedAttempt = Math.max(1, Math.floor(attempt));
  return {
    provider: 'vertex',
    providerCode: 'CONFIGURATION',
    providerStatus: 'CONFIGURATION_ERROR',
    providerReason: reason,
    providerMessage: message,
    failureClass: 'UNKNOWN_PROVIDER_ERROR',
    model,
    endpointFamily: VERTEX_MEMORY_PROVIDER_ENDPOINT.family,
    endpointBase: VERTEX_MEMORY_PROVIDER_ENDPOINT.baseUrl,
    apiVersion: VERTEX_MEMORY_PROVIDER_ENDPOINT.apiVersion,
    location: config.location,
    thinkingLevel: config.thinkingLevel,
    attempt: normalizedAttempt,
    maxAttempts: Math.max(normalizedAttempt, Math.floor(maxAttempts)),
  };
}

function parseClassifierPayload(payload: unknown): {
  candidates: MemoryClassificationCandidate[];
  candidateCount: number;
} {
  if (Array.isArray(payload)) {
    const candidates = payload
      .map(normalizeClassifierCandidate)
      .filter((item): item is MemoryClassificationCandidate => Boolean(item))
      .filter((item) => item.confidence >= 0.7);
    return { candidates, candidateCount: payload.length };
  }

  if (!isRecord(payload)) return { candidates: [], candidateCount: 0 };

  const nested = Array.isArray(payload.memories)
    ? payload.memories
    : Array.isArray(payload.candidates)
      ? payload.candidates
      : (payload.shouldRemember === true ? [payload] : []);
  if (payload.shouldRemember === false) return { candidates: [], candidateCount: nested.length };
  const candidates = nested
    .map(normalizeClassifierCandidate)
    .filter((item): item is MemoryClassificationCandidate => Boolean(item))
    .filter((item) => item.confidence >= 0.7);

  return { candidates, candidateCount: nested.length };
}

export class MemoryClassifier {
  // Cheap gate only: reject obvious non-memory input and let the model make the semantic decision.
  static automaticCandidate(text: string): { plausible: boolean; reason: string } {
    const explicit = MemoryClassifier.checkExplicit(text);
    if (explicit.isExplicit) {
      return { plausible: false, reason: 'explicit memory command handled by explicit router' };
    }

    const normalized = normalizeWhitespace(text || '');
    if (!normalized) return { plausible: false, reason: 'empty turn' };
    if (normalized.length < 3) return { plausible: false, reason: 'short filler' };

    if (isImperativeBrainRequest(normalized) && !SHORT_FACT_SIGNAL_PATTERN.test(normalized)) {
      return { plausible: false, reason: 'generic or imperative task request' };
    }

    const clauses = splitCandidateClauses(normalized);
    if (clauses.length === 0) return { plausible: false, reason: 'empty turn' };

    const meaningfulClauses = clauses.filter((clause) => !looksLikeTranscriptNoise(clause));
    if (meaningfulClauses.length === 0) return { plausible: false, reason: 'likely transcript fragment or noise' };

    const assertedClauses = meaningfulClauses.filter((clause) => {
      if (isGreetingOrPleasantry(clause) || isAcknowledgement(clause)) return false;
      if (isQuestionLike(clause) || isGenericRequest(clause) || isImperativeBrainRequest(clause)) return false;
      if (isTemporaryChatter(clause)) return false;
      return true;
    });

    if (assertedClauses.length === 0) {
      if (meaningfulClauses.every(isQuestionLike)) return { plausible: false, reason: 'pure question with no user assertion' };
      if (meaningfulClauses.every((clause) => isGreetingOrPleasantry(clause) || isAcknowledgement(clause))) {
        return { plausible: false, reason: 'greeting, pleasantry, or acknowledgement' };
      }
      if (meaningfulClauses.every((clause) => isGenericRequest(clause) || isImperativeBrainRequest(clause))) {
        return { plausible: false, reason: 'generic or imperative task request' };
      }
      if (meaningfulClauses.every(isTemporaryChatter)) return { plausible: false, reason: 'temporary conversational chatter' };
      return { plausible: false, reason: 'no user assertion' };
    }

    if (looksLikeTranscriptNoise(normalized)) return { plausible: false, reason: 'likely transcript fragment or noise' };

    return { plausible: true, reason: 'asserted or ambiguous user content; semantic classifier required' };
  }

  static checkExplicit(text: string): ExplicitCommandResult {
    if (!text || typeof text !== 'string') return { isExplicit: false, action: 'none' };

    const rawTrimmed = text.trim();
    if (!rawTrimmed) return { isExplicit: false, action: 'none' };

    // ── 1. Prefix Remember: "Hatırla: benim adım Ali" ──
    for (const pattern of PREFIX_REMEMBER_PATTERNS) {
      const match = pattern.exec(rawTrimmed);
      if (match && match[1]) {
        let cleaned = match[1]
          .trim()
          .replace(/^[.:,;!\s]+/gu, '')
          .trim();
        if (CONFIRMATION_PREAMBLE_PATTERN.test(cleaned)) {
          cleaned = cleaned.replace(CONFIRMATION_PREAMBLE_PATTERN, '').trim();
          if (cleaned.length > 0) {
            cleaned = cleaned.charAt(0).toLocaleUpperCase('tr-TR') + cleaned.slice(1);
          }
        }
        if (cleaned.length > 3) {
          return {
            isExplicit: true,
            action: 'remember',
            extractedText: cleaned,
          };
        }
      }
    }

    // ── 2. Suffix Remember: "Benim adım Ali, bunu kaydet" ──
    // Strip trailing punctuation for matching, but preserve fact content
    const cleanedForSuffix = rawTrimmed.replace(/[.!?]+$/, '').trim();
    for (const pattern of SUFFIX_REMEMBER_PATTERNS) {
      const match = pattern.exec(cleanedForSuffix);
      if (match && match[1]) {
        let fact = match[1].trim()
          .replace(COMMAND_NOISE_WORDS, '')
          .replace(/\s+olarak$/i, '')
          .replace(/\s+/g, ' ')
          .replace(/[,،;]+$/, '')
          .trim();
        if (CONFIRMATION_PREAMBLE_PATTERN.test(fact)) {
          fact = fact.replace(CONFIRMATION_PREAMBLE_PATTERN, '').trim();
          if (fact.length > 0) {
            fact = fact.charAt(0).toLocaleUpperCase('tr-TR') + fact.slice(1);
          }
        }
        if (fact.length > 3) {
          return {
            isExplicit: true,
            action: 'remember',
            extractedText: fact,
          };
        }
      }
    }

    // ── 3. Explicit Forget (punctuation-tolerant) ──
    const trimmedForForget = rawTrimmed.replace(/[.!?]+$/, '').trim();
    // Must precede the broad targeted pattern, which would otherwise swallow the
    // preceding sentence ("...kaydettin ya. Onu sil" -> query "... O").
    const lastClause = finalClause(trimmedForForget);
    if (
      REFERENTIAL_LAST_FORGET_PATTERN.test(lastClause)
      || DEICTIC_LAST_FORGET_PATTERN.test(lastClause)
      || TERMINAL_REFERENTIAL_FORGET_PATTERN.test(trimmedForForget)
    ) {
      return { isExplicit: true, action: 'forget', query: 'last' };
    }
    for (const pattern of EXPLICIT_FORGET_PATTERNS) {
      const match = pattern.exec(trimmedForForget);
      if (match) {
        const rawTarget = match[1] ? match[1].trim() : 'last';
        const cleanTarget = rawTarget
          .replace(/['']?(?:[yY]ı|[yY]i|[yY]u|[yY]ü|[nN]ı|[nN]i|[nN]u|[nN]ü)$/, '')
          .trim();

        const query = (cleanTarget === 'this' || cleanTarget === 'that' || ['bunu', 'şunu', 'bunu da', 'şunu da'].includes(cleanTarget.toLowerCase()))
          ? 'last'
          : (cleanTarget || 'last');

        return {
          isExplicit: true,
          action: 'forget',
          query,
        };
      }
    }

    return { isExplicit: false, action: 'none' };
  }

  static async evaluateTurn(
    userText: string,
    assistantText: string,
    _apiKey: string,
    options: MemoryClassifierOptions = {},
  ): Promise<MemoryClassificationResult> {
    const fallback = emptyClassification();

    const candidate = options.prefiltered
      ? { plausible: true, reason: 'prefilter passed before async enqueue' }
      : this.automaticCandidate(userText || '');
    if (!options.prefiltered) {
      console.log(`[MEMORY M1] prefilter: ${candidate.plausible ? 'CLASSIFY' : 'SKIP'}`);
      console.log(`[MEMORY M1] reason: ${candidate.reason}`);
    }
    if (!candidate.plausible) {
      return fallback;
    }

    const sanitizedUser = SecretSanitizer.sanitize(userText);
    const sanitizedAssistant = SecretSanitizer.sanitize(assistantText);
    const model = ARVEX_CONFIG.memoryModel;
    if (isDevelopmentDiagnosticsEnabled()) {
      console.log(`[MEMORY DEBUG] classifier input: ${developmentPreview(sanitizedUser)}`);
    }
    const providerConfig = options.providerConfig ?? resolveVertexMemoryProviderConfig();
    const attempt = options.attempt ?? 1;
    const maxAttempts = options.maxAttempts ?? (options.throwOnApiError ? 3 : 1);

    if (ARVEX_CONFIG.memoryProvider !== 'vertex') {
      const diagnostics = vertexConfigurationDiagnostics(
        model,
        providerConfig,
        'UNSUPPORTED_MEMORY_PROVIDER',
        `Unsupported automatic memory provider: ${ARVEX_CONFIG.memoryProvider}.`,
        attempt,
        maxAttempts,
      );
      console.warn(formatMemoryProviderDiagnostics(diagnostics));
      if (options.throwOnApiError) throw new MemoryClassifierApiError(diagnostics);
      return fallback;
    }

    if (!providerConfig.project) {
      const diagnostics = vertexConfigurationDiagnostics(
        model,
        providerConfig,
        'MISSING_GOOGLE_CLOUD_PROJECT',
        'GOOGLE_CLOUD_PROJECT is required for the Vertex memory classifier.',
        attempt,
        maxAttempts,
      );
      console.warn(formatMemoryProviderDiagnostics(diagnostics));
      if (options.throwOnApiError) throw new MemoryClassifierApiError(diagnostics);
      return fallback;
    }

    if (!providerConfig.location) {
      const diagnostics = vertexConfigurationDiagnostics(
        model,
        providerConfig,
        'MISSING_GOOGLE_CLOUD_LOCATION',
        'GOOGLE_CLOUD_LOCATION is required for the Vertex memory classifier.',
        attempt,
        maxAttempts,
      );
      console.warn(formatMemoryProviderDiagnostics(diagnostics));
      if (options.throwOnApiError) throw new MemoryClassifierApiError(diagnostics);
      return fallback;
    }

    try {
      const ai = options.clientFactory?.(providerConfig)
        ?? createVertexMemoryClassifierClient(providerConfig);

      const prompt = `You are the Second Brain memory classifier for the ARVEX AI companion.
Analyze one finalized conversational turn and extract only durable, long-term information that is explicitly asserted by the USER.

<USER_TURN>
${sanitizedUser}
</USER_TURN>
<ASSISTANT_RESPONSE>
${sanitizedAssistant}
</ASSISTANT_RESPONSE>

CRITICAL RULES:
1. Memory MUST come from the USER's explicit statements, plans, decisions, preferences, relationships, tasks, or personal facts.
2. NEVER store assistant claims, guesses, speculation, trivia, jokes, temporary conversational state, greetings, generic requests, or questions with no new user fact.
3. A question mark does not cancel an asserted fact. For example, "Ben YTÜ'de okuyorum, bunu biliyor muydun?" contains a durable profile fact.
4. Split independent facts into separate memories. For "Bölümüm mekatronik mühendisliği. 1. sınıfa geçtim." return one profile memory for the department and one profile memory for the current class/year. Do not combine independent facts into one vague item.
5. Do not infer a third fact. In particular, do not infer an institution, age, location, or preference unless the USER states it.
6. Normalize each memory to a concise fact while preserving the user's meaning and language. Use stable subjects such as "Kullanıcı Üniversitesi", "Kullanıcı Bölümü", or "Kullanıcı Sınıfı" when applicable so repeated facts can be deduplicated or updated.
7. User identity, education, profile, and personal facts (for example "Adım Ali", "Benim adım Ali", "YTÜ'de okuyorum", "Yazılım geliştiriciyim") are durable profile facts: type "profile", confidence at least 0.90.
8. Allowed types: "profile", "preference", "person", "project", "decision", "task", "episodic".
9. Set confidence between 0.0 and 1.0. If nothing is durable or confidence is below 0.70, return an empty memories array and shouldRemember false.
10. The input may be multilingual. Do not reject a fact merely because it is not Turkish.

Output ONLY valid JSON with this exact structure:
{
  "shouldRemember": boolean,
  "memories": [
    {
      "type": "decision" | "project" | "preference" | "profile" | "person" | "task" | "episodic",
      "subject": string,
      "memory": string,
      "context": string,
      "confidence": number,
      "tags": string[]
    }
  ]
}`;

      console.log(`[MEMORY M1] classifier API started: provider=vertex model=${model} location=${providerConfig.location} thinking=${providerConfig.thinkingLevel}`);
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: MEMORY_CLASSIFIER_RESPONSE_SCHEMA,
          thinkingConfig: { thinkingLevel: providerConfig.thinkingLevel },
          // The background worker owns bounded retries. Keep the provider call
          // itself single-attempt in that mode so retry count stays predictable.
          httpOptions: {
            timeout: ARVEX_CONFIG.memoryClassifierTimeoutMs,
            retryOptions: { attempts: options.throwOnApiError ? 1 : 2 },
          },
        },
      });

      const text = response.text?.trim();
      if (!text) return fallback;

      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(text) as unknown;
      } catch {
        console.warn('[MemoryClassifier] Structured Vertex response was malformed; failing closed');
        return fallback;
      }
      const parsed = parseClassifierPayload(parsedPayload);
      console.log(`[MEMORY M1] classifier candidates: ${parsed.candidateCount}`);
      console.log(`[MEMORY M1] classifier API succeeded: model=${model}, candidates=${parsed.candidateCount}, accepted=${parsed.candidates.length}`);

      if (parsed.candidates.length === 0) return emptyClassification(parsed.candidateCount);

      const [first] = parsed.candidates;
      return {
        shouldRemember: true,
        ...first,
        memories: parsed.candidates,
        classifierCandidateCount: parsed.candidateCount,
      };
    } catch (error) {
      const diagnostics = diagnoseMemoryProviderError(
        error,
        model,
        attempt,
        maxAttempts,
        VERTEX_MEMORY_PROVIDER_ENDPOINT,
        { location: providerConfig.location, thinkingLevel: providerConfig.thinkingLevel },
      );
      console.warn(formatMemoryProviderDiagnostics(diagnostics));
      console.warn('[MemoryClassifier] Automatic turn evaluation failed safely');
      if (options.throwOnApiError) {
        throw new MemoryClassifierApiError(diagnostics);
      }
      return fallback;
    }
  }
}
