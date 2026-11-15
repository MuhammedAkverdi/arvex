import type { MemoryClassificationCandidate } from '../../shared/memoryTypes';
import { foldProjectText } from './projectFacts';

/**
 * Deterministic source-polarity guard for project memories.
 *
 * A user clause that talks about a project AND negates it ("Kanlı Zincir
 * adında bir projem yok", "TRACE benim projem değil", "X projesini
 * geliştirmiyorum") must never become a project memory. The guard is
 * intentionally narrow: it only looks at clauses containing a project word,
 * and it only rejects project candidates that share a name with such a clause.
 */

const PROJECT_WORD = /(?<![\p{L}])(?:proje\p{L}*|project\p{L}*)/u;
const NEGATION = /(?<![\p{L}'])(?:yok\p{L}*|degil\p{L}*|gelistirmiyor\p{L}*|gelistirmeyeceg\p{L}*|calismiyor\p{L}*|yapmiyor\p{L}*|yurutmuyor\p{L}*|sahip\s+degil\p{L}*|not(?!\s+(?:et|al)\p{L}*)|no|never|don'?t|doesn'?t|isn'?t|aren'?t|haven'?t)(?![\p{L}'])/u;
// Words that do not identify which project a clause is about.
const NON_NAME_TOKENS = new Set([
  'bir', 'adinda', 'adli', 'isimli', 'diye', 'benim', 'ben', 'bizim', 'artik', 'baska', 'disinda',
  'hic', 'daha', 'tane', 'yeni', 'kullanici', 'kullanicinin', 'user', 'the', 'named', 'called',
  'have', 'has', 'any', 'another', 'other', 'than', 'working', 'work', 'develop', 'developing',
]);

function clauses(text: string): string[] {
  return foldProjectText(text.normalize('NFC'))
    .split(/[.!?;\n]+|\s+(?:ama|ancak|fakat|but|however)\s+/u)
    .map((clause) => clause.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
}

function nameTokens(foldedText: string): Set<string> {
  const tokens = foldedText.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
  return new Set(tokens.filter((token) => token.length >= 3
    && !NON_NAME_TOKENS.has(token)
    && !PROJECT_WORD.test(token)
    && !NEGATION.test(token)));
}

/** Clauses (folded) where the user negates having / developing a project. */
export function negatedProjectClauses(text: string): string[] {
  return clauses(text || '').filter((clause) => PROJECT_WORD.test(clause) && NEGATION.test(clause));
}

export function hasNegatedProjectAssertion(text: string): boolean {
  return negatedProjectClauses(text).length > 0;
}

export interface PolarityDecision {
  allowed: boolean;
  reason: string;
}

/**
 * Rejects a project candidate that shares a name with a negated project
 * clause of the same user turn. Non-project candidates are untouched.
 */
export function validateCandidateAgainstUserPolarity(
  userText: string,
  candidate: Pick<MemoryClassificationCandidate, 'type' | 'subject' | 'memory'>,
): PolarityDecision {
  const candidateText = foldProjectText(`${candidate.subject || ''} ${candidate.memory || ''}`);
  const aboutProject = candidate.type === 'project' || PROJECT_WORD.test(candidateText);
  if (!aboutProject) return { allowed: true, reason: 'not a project candidate' };

  const negated = negatedProjectClauses(userText);
  if (negated.length === 0) return { allowed: true, reason: 'no negated project clause' };

  const candidateNames = nameTokens(candidateText);
  for (const clause of negated) {
    const clauseNames = nameTokens(clause);
    const shared = [...clauseNames].some((token) => candidateNames.has(token));
    // A negated clause without any identifiable name ("başka projem yok")
    // conflicts with every project candidate of the turn.
    if (shared || clauseNames.size === 0) {
      return { allowed: false, reason: 'user negated this project; positive project memory rejected' };
    }
  }
  return { allowed: true, reason: 'negated clause concerns a different project' };
}
