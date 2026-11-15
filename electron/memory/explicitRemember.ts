import type { MemoryInput } from '../../shared/memoryTypes';
import { validProjectName } from './projectFacts';
import { hasNegatedProjectAssertion } from './polarityGuard';

/**
 * Deterministic, zero-provider normalization of an explicit remember payload.
 *
 * Only one structure is recognized: the user asserting that they have or
 * develop a project AND naming it unambiguously. Everything else is returned
 * unchanged, so simple explicit facts keep their existing behavior.
 */
export interface ExplicitRememberPayload {
  content: string;
  subject?: string;
  type?: MemoryInput['type'];
  tags?: string[];
}

const NAME = '([\\p{L}][\\p{L}\\d_-]{2,79})';
const END = '(?=\\s*(?:[.;,!?]|$))';
const START = '(?:^|[.;,!?]\\s*)';
const NAMING_WORD = '(?:ad[ıi]|ism[ıi])';

// "TRACE adında bir proje ..." — the name is grammatically the project's name.
const NAMED_PROJECT = new RegExp(`(?<![\\p{L}\\d_-])${NAME}\\s+(?:adında|adlı|isimli|isminde)\\s+(?:bir\\s+)?(?:yeni\\s+)?proje`, 'giu');
// "TRACE projesini geliştiriyorum" — possessed project noun directly followed by a development verb.
const PROJECT_DEVELOP = new RegExp(`(?<![\\p{L}\\d_-])${NAME}\\s+projes(?:i|ini)\\s+(?:da\\s+|de\\s+)?(geliştir\\p{L}*|yapıyorum|yürütüyorum)`, 'giu');
// Naming sentences, only valid together with a project assertion below.
const NAMING_PATTERNS = [
  // "Adı TRACE." / "Adı da TRACE." / "Projemin adı: TRACE"
  new RegExp(`${START}(?:proje(?:min|nin)\\s+)?${NAMING_WORD}(?:\\s+da|\\s+de)?\\s*:?\\s+${NAME}${END}`, 'giu'),
  // "TRACE. Adı." (ASR order) / "TRACE adı."
  new RegExp(`${START}${NAME}\\s*[.;,!]?\\s+${NAMING_WORD}${END}`, 'giu'),
];
// "Bir proje (daha) geliştiriyorum", "Bir projem daha var", "bir tane daha proje geliştiriyorum"
const PROJECT_ASSERTION = /(?<![\p{L}])(?:bir\s+(?:tane\s+)?(?:daha\s+)?)?proje(m)?(\s+daha)?\s+(geliştir\p{L}*|var(?![\p{L}])|yapıyorum|yürütüyorum)/iu;

function collectNames(pattern: RegExp, text: string, names: Set<string>): void {
  for (const match of text.matchAll(pattern)) {
    const name = validProjectName(match[1] ?? '');
    if (name) names.add(name);
  }
}

/** Returns the single structurally named project, or undefined (fail closed). */
export function explicitNamedProject(text: string): { name: string; content: string } | undefined {
  const normalized = text.normalize('NFC').replace(/\s+/gu, ' ').trim();
  // "… adında bir projem yok", "… projesini geliştirmiyorum": never a positive project.
  if (hasNegatedProjectAssertion(normalized)) return undefined;
  const names = new Set<string>();
  collectNames(NAMED_PROJECT, normalized, names);
  collectNames(PROJECT_DEVELOP, normalized, names);
  const assertion = PROJECT_ASSERTION.exec(normalized);
  if (assertion) for (const pattern of NAMING_PATTERNS) collectNames(pattern, normalized, names);
  if (names.size !== 1) return undefined;

  const [name] = [...names];
  const also = /\b(?:daha)\b/iu.test(assertion?.[0] ?? '') ? ' daha' : '';
  const verb = assertion?.[3]?.toLocaleLowerCase('tr-TR')
    ?? new RegExp(PROJECT_DEVELOP.source, 'iu').exec(normalized)?.[2]?.toLocaleLowerCase('tr-TR')
    ?? /(?<![\p{L}])(geliştir\p{L}*|yapıyorum|yürütüyorum)/iu.exec(normalized)?.[1]?.toLocaleLowerCase('tr-TR');
  const content = verb === 'var' || (!verb && assertion?.[1])
    ? `${name} adında bir projem${also} var.`
    : `${name} adında bir proje${also} ${verb ?? 'geliştiriyorum'}.`;
  return { name, content };
}

export function normalizeExplicitRemember(extractedText: string): ExplicitRememberPayload {
  const project = explicitNamedProject(extractedText);
  if (!project) return { content: extractedText };
  return {
    content: project.content,
    subject: project.name,
    type: 'project',
    tags: [`project:${project.name}`],
  };
}
