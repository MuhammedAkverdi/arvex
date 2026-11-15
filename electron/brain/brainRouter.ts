import { ARVEX_CONFIG } from '../../shared/arvexConfig';
import { SecretSanitizer } from '../memory/secretSanitizer';
import { BrainProvider } from './brainProvider';
import type {
  BrainDelegateRequest,
  BrainDelegateResponse,
  BrainProviderLike,
  BrainRoute,
  BrainRouterMemorySource,
  BrainRouterOptions,
} from './brainTypes';

// Conservative explicit Turkish and English override patterns.
// Broad regexes that could hijack normal conversation are strictly avoided.
const EXPLICIT_DEEP_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)(?:derin\s+düşün(?:erek)?|derinlemesine\s+düşün)(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)güçlü\s+modeli\s+kullan(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)think\s+deeply\b/iu,
  /(?:^|\s)use\s+strong(?:er)?\s+model\b/iu,
];

const EXPLICIT_RESEARCH_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)(?:bunu\s+)?(?:web'?den|internetten)\s+(?:kontrol\s+et|araştır|ara)(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:bunu\s+)?araştır(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:internette|web'de|webde)\s+en\s+son\s+ne\s+var(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)güncel\s+olarak\s+(?:kontrol\s+et|araştır)(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)search\s+(?:the\s+)?web\b/iu,
];

const EXPLICIT_AGENT_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)(?:bunu\s+)?detaylı(?:ca|\s+olarak)?\s+analiz\s+et(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:kod\s+mimarisi|kodu|mimariyi)\s+(?:açısından\s+)?(?:detaylı\s+)?analiz\s+et(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:kodu\s+debug\s+et|hata\s+ayıklama\s+yap)(?:\s|$|[.?!,:])/iu,
];

const GREETING_OR_SMALL_TALK_PATTERNS: readonly RegExp[] = [
  /^(?:merhaba|selam(?:lar)?|günaydın|iyi\s+(?:günler|akşamlar|geceler)|hey|hello|hi)\b/iu,
  /^(?:nasılsın|ne\s+haber|naber|how\s+are\s+you)\b/iu,
  /^(?:teşekkür(?:ler|\s+ederim)?|sağ\s*ol|thanks|thank\s+you)\b/iu,
  /^(?:tamam|anladım|peki|ok|okay|evet|hayır|görüşürüz|hoşça\s*kal|bye)\b/iu,
];

const BRAIN_STATUS_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)(?:analiz\s+(?:ediyor\s+musun|ediyor\s+mu|mi\s+ediyorsun))(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:düşünüyor\s+(?:musun|mu)|derin\s+düşünüyor\s+musun)(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:araştırıyor\s+(?:musun|mu)|inceliyor\s+(?:musun|mu))(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:bitti\s+mi|tamamlandı\s+mı|sonuç\s+(?:çıktı|geldi)\s+mi)(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:ne\s+durumda|durum\s+(?:ne|nedir)|nasıl\s+gidiyor)(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:devam\s+ediyor\s+mu|h[aâ]l[aâ]\s+(?:devam\s+ediyor\s+mu|analiz\s+ediyor\s+musun|düşünüyor\s+musun|araştırıyor\s+musun|inceliyor\s+musun))(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:are\s+you\s+(?:still\s+)?(?:thinking|analyzing|researching))(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:is\s+it\s+(?:done|finished|still\s+running|in\s+progress))(?:\s|$|[.?!,:])/iu,
  /(?:^|\s)(?:what(?:'s|\s+is)\s+the\s+status)(?:\s|$|[.?!,:])/iu,
];

const BRAIN_CANCEL_PATTERNS: readonly RegExp[] = [
  /^(?:(?:lütfen|tamam|peki|bunu|artık|hayır|yok)\s+)?(?:dur(?:dur)?|boş\s*ver(?: gitsin)?|bosver|iptal\s+et|iptal|vazgeç(?:tim)?|vazgec(?:tim)?|cancel|stop)(?:[,\s]+(?:lütfen|artık|tamam|dur(?:dur)?|boş\s*ver|bosver|iptal\s+et|iptal|vazgeç|vazgec))?[.!?…]*$/iu,
  /(?:^|\s)(?:analizi\s+iptal\s+et|analizden\s+vazgeç|araştırmayı\s+iptal\s+et|düşünmeyi\s+bırak|işlemi\s+iptal\s+et|bunu\s+iptal\s+et|boş\s*ver[,\s]+iptal\s+et|boşver[,\s]+iptal\s+et|hepsini\s+iptal\s+et)(?:\s|$|[.!?…])/iu,
  /(?:^|\s)(?:iptal\s+et|vazgeçtim|vazgec|durdur)(?:\s+(?:lütfen|artık|hepsini))?[.!?…]*$/iu,
];

export class BrainRouter {
  private readonly memoryManager?: BrainRouterMemorySource;
  private readonly provider: BrainProviderLike;
  private readonly maxContextChars: number;
  private readonly enabled: boolean;

  constructor(options: BrainRouterOptions = {}) {
    this.memoryManager = options.memoryManager;
    this.provider = options.provider ?? new BrainProvider({
      config: {
        flashModel: options.config?.flashModel ?? ARVEX_CONFIG.brainFlashModel,
        proModel: options.config?.proModel ?? ARVEX_CONFIG.brainProModel,
        timeoutMs: options.config?.timeoutMs ?? ARVEX_CONFIG.brainTimeoutMs,
      },
    });
    this.maxContextChars = options.config?.maxContextChars ?? ARVEX_CONFIG.brainMaxContextChars;
    this.enabled = options.config?.enabled ?? ARVEX_CONFIG.brainEnabled;
  }

  /**
   * Evaluates if a given input should trigger delegation.
   * Explicit override triggers take precedence; small talk, status checks, and cancel requests return false.
   */
  static shouldDelegate(text: string): boolean {
    if (!text || typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 3) return false;

    // Status queries and cancel requests must never trigger delegation
    if (BrainRouter.isStatusQuery(trimmed) || BrainRouter.isCancelRequest(trimmed)) return false;

    // Explicit override triggers always take precedence over greetings
    if (BrainRouter.classifyManualOverride(trimmed) !== null) return true;

    // Reject obvious greetings and pleasantries when no override is present
    const normalized = trimmed.normalize('NFC').toLocaleLowerCase('tr-TR');
    for (const pattern of GREETING_OR_SMALL_TALK_PATTERNS) {
      if (pattern.test(normalized) || pattern.test(trimmed)) return false;
    }

    return false;
  }

  /**
   * Conservative manual override classifier. Returns null if no explicit trigger matched.
   */
  static classifyManualOverride(text: string): BrainRoute | null {
    if (!text || typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed) return null;
    const normalized = trimmed.normalize('NFC').toLocaleLowerCase('tr-TR');

    for (const pattern of EXPLICIT_DEEP_PATTERNS) {
      if (pattern.test(normalized) || pattern.test(trimmed)) return 'deep';
    }
    for (const pattern of EXPLICIT_RESEARCH_PATTERNS) {
      if (pattern.test(normalized) || pattern.test(trimmed)) return 'research';
    }
    for (const pattern of EXPLICIT_AGENT_PATTERNS) {
      if (pattern.test(normalized) || pattern.test(trimmed)) return 'agent';
    }

    return null;
  }

  /**
   * Checks if an incoming question is a conversational status inquiry about an active job.
   */
  static isStatusQuery(text: string): boolean {
    if (!text || typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    const normalized = trimmed.normalize('NFC').toLocaleLowerCase('tr-TR');
    for (const pattern of BRAIN_STATUS_PATTERNS) {
      if (pattern.test(normalized) || pattern.test(trimmed)) return true;
    }
    return false;
  }

  /**
   * Checks if an incoming user request is an explicit cancellation command for an active job.
   */
  static isCancelRequest(text: string): boolean {
    if (!text || typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    const normalized = trimmed.normalize('NFC').toLocaleLowerCase('tr-TR');
    for (const pattern of BRAIN_CANCEL_PATTERNS) {
      if (pattern.test(normalized) || pattern.test(trimmed)) return true;
    }
    return false;
  }

  /**
   * Normalizes a query for exact/duplicate detection.
   */
  static normalizeQuery(query: string): string {
    if (!query || typeof query !== 'string') return '';
    return query
      .trim()
      .normalize('NFC')
      .toLocaleLowerCase('tr-TR')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  /**
   * Authoritative route resolver: explicit user override always takes precedence over requested mode.
   */
  classifyRoute(query: string, requestedMode?: BrainRoute): BrainRoute {
    const override = BrainRouter.classifyManualOverride(query);
    if (override !== null) {
      return override;
    }

    if (requestedMode === 'research' || requestedMode === 'agent' || requestedMode === 'deep') {
      return requestedMode;
    }

    return 'agent';
  }

  /**
   * Obtains strictly bounded, canonical, read-only memory context through MemoryManager.
   * Respects tombstones, forgotten families, superseded claims, and active rules.
   * Never scans raw vault markdown directly.
   */
  buildBoundedMemoryContext(query: string): { memoryContext: string; activeRulesContext: string } {
    if (!this.memoryManager) {
      return { memoryContext: '', activeRulesContext: '' };
    }

    try {
      const recalled = this.memoryManager.buildContext(query);
      const activeRules = this.memoryManager.buildActiveRulesContext?.() ?? '';
      const boundedMemory = recalled.length > this.maxContextChars
        ? recalled.slice(0, this.maxContextChars)
        : recalled;

      return {
        memoryContext: SecretSanitizer.sanitize(boundedMemory),
        activeRulesContext: SecretSanitizer.sanitize(activeRules),
      };
    } catch (error) {
      console.warn('[BRAIN] memory context retrieval failed safely:', error);
      return { memoryContext: '', activeRulesContext: '' };
    }
  }

  async delegate(request: BrainDelegateRequest): Promise<BrainDelegateResponse> {
    const startTime = Date.now();
    const query = request.query?.trim() || '';

    if (!this.enabled) {
      return {
        route: 'agent',
        model: ARVEX_CONFIG.brainFlashModel,
        thinkingLevel: 'LOW',
        answer: 'Strong Brain sistemi şu anda devre dışı bırakılmıştır.',
        grounded: false,
        fallbackUsed: false,
        durationMs: Date.now() - startTime,
        error: 'Strong Brain is disabled in configuration.',
      };
    }

    if (!query) {
      return {
        route: 'agent',
        model: ARVEX_CONFIG.brainFlashModel,
        thinkingLevel: 'LOW',
        answer: 'Geçersiz veya boş istek iletildi.',
        grounded: false,
        fallbackUsed: false,
        durationMs: Date.now() - startTime,
        error: 'Empty query passed to brain_delegate',
      };
    }

    const route = this.classifyRoute(query, request.mode);
    const { memoryContext, activeRulesContext } = this.buildBoundedMemoryContext(query);

    return this.provider.execute({
      route,
      query,
      memoryContext,
      activeRulesContext,
      abortSignal: request.abortSignal,
    });
  }
}
