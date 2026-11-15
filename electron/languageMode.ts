import {
  DEFAULT_LANGUAGE,
  LANGUAGE_PROFILES,
  type SupportedLanguageCode,
} from '../shared/languageConfig';

export interface LanguageModeState {
  activeLanguage: SupportedLanguageCode;
  pendingLanguageChange: SupportedLanguageCode | null;
}

export type LanguageInputResult =
  | { type: 'none' }
  | { type: 'request'; target: SupportedLanguageCode }
  | { type: 'confirmed'; previous: SupportedLanguageCode; active: SupportedLanguageCode }
  | { type: 'cancelled'; active: SupportedLanguageCode }
  | { type: 'already-active'; active: SupportedLanguageCode };

function normalize(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/[.!?,;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function requestedLanguage(text: string): SupportedLanguageCode | null {
  for (const profile of Object.values(LANGUAGE_PROFILES)) {
    if (profile.requestPatterns.some((pattern) => pattern.test(text))) return profile.code;
  }
  return null;
}

function isConfirmation(text: string): boolean {
  return /^(?:evet(?: değiştir)?|evet onaylıyorum|onaylıyorum|değiştir|tamam|olur|yes|i confirm|confirm|do it|switch it)$/.test(text);
}

export class LanguageMode {
  private state: LanguageModeState;

  constructor(activeLanguage: SupportedLanguageCode = DEFAULT_LANGUAGE) {
    this.state = { activeLanguage, pendingLanguageChange: null };
  }

  get snapshot(): Readonly<LanguageModeState> {
    return { ...this.state };
  }

  handleFinishedInput(rawText: string): LanguageInputResult {
    const text = normalize(rawText);
    if (!text) return { type: 'none' };

    const requested = requestedLanguage(text);
    if (requested) {
      if (requested === this.state.activeLanguage) {
        this.state.pendingLanguageChange = null;
        return { type: 'already-active', active: this.state.activeLanguage };
      }
      this.state.pendingLanguageChange = requested;
      return { type: 'request', target: requested };
    }

    const pending = this.state.pendingLanguageChange;
    if (!pending) return { type: 'none' };

    if (isConfirmation(text)) {
      const previous = this.state.activeLanguage;
      this.state = { activeLanguage: pending, pendingLanguageChange: null };
      return { type: 'confirmed', previous, active: pending };
    }

    this.state.pendingLanguageChange = null;
    return { type: 'cancelled', active: this.state.activeLanguage };
  }
}
