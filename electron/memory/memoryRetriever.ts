import type { MemoryItem, MemorySearchResult } from '../../shared/memoryTypes';
import { ARVEX_CONFIG } from '../../shared/arvexConfig';

const TURKISH_MONTHS = new Map([
  ['ocak', 0], ['şubat', 1], ['mart', 2], ['nisan', 3],
  ['mayıs', 4], ['haziran', 5], ['temmuz', 6], ['ağustos', 7],
  ['eylül', 8], ['ekim', 9], ['kasım', 10], ['aralık', 11],
]);

function localDateToken(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function expandDateQuery(query: string): string {
  const lower = query.toLocaleLowerCase('tr-TR');
  const dates: string[] = [];
  if (/\bbugün\b/u.test(lower)) dates.push(localDateToken(new Date()));
  if (/\bdün\b/u.test(lower)) {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    dates.push(localDateToken(yesterday));
  }

  const monthDate = /\b(\d{1,2})\s+(ocak|şubat|mart|nisan|mayıs|haziran|temmuz|ağustos|eylül|ekim|kasım|aralık)\b/u.exec(lower);
  if (monthDate) {
    const date = new Date(new Date().getFullYear(), TURKISH_MONTHS.get(monthDate[2]) ?? 0, Number(monthDate[1]));
    dates.push(localDateToken(date));
  }

  return dates.length > 0 ? `${query} ${dates.join(' ')}` : query;
}

function tokenize(text: string): string[] {
  const words = text
    .toLocaleLowerCase('tr-TR')
    .replace(/[.!?,;:'"()[\]{}<>/\\|`~*#&^%$@+=_-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !['ben', 'benim', 'bana', 'kullanıcı', 'kullanıcının', 'ne', 'nerede', 'hangi', 'nasıl', 'zaman', 'bir', 'bu', 've', 'de', 'da', 'için', 'the', 'user', 'my', 'where'].includes(w));
  // Small bilingual topic aliases bridge factual wording and natural recall questions.
  const lower = text.toLocaleLowerCase('tr-TR');
  if (/okuyor|okudu|öğrenci|üniversite|eğitim|ytü|yıldız teknik|\b(?:study|studies|school|university|education)\b/u.test(lower)) words.push('education_topic');
  return [...new Set(words)];
}

export class MemoryRetriever {
  static search(
    query: string,
    memories: MemoryItem[],
    options?: { maxResults?: number; minScore?: number; filterType?: string },
  ): MemorySearchResult[] {
    const maxResults = options?.maxResults ?? ARVEX_CONFIG.maxRecalledMemories;
    const minScore = options?.minScore ?? 3.5;
    const filterType = options?.filterType;

    const queryTokens = tokenize(expandDateQuery(query));
    if (queryTokens.length === 0) return [];

    const activeMemories = memories.filter((m) => {
      if (m.status !== 'active') return false;
      if (filterType && m.type !== filterType) return false;
      return true;
    });

    const results: MemorySearchResult[] = [];
    const now = Date.now();

    for (const item of activeMemories) {
      let score = 0;
      const reasons: string[] = [];

      const subjectTokens = new Set(tokenize(item.subject));
      const contentTokens = new Set(tokenize(item.content));
      const tagTokens = new Set((item.tags || []).flatMap((t) => tokenize(t)));

      // 1. Check ID exact match
      if (query.includes(item.id)) {
        score += 50;
        reasons.push('exact_id_match');
      }

      // 2. Token matches across subject, tags, content
      let subjectMatches = 0;
      let tagMatches = 0;
      let contentMatches = 0;

      for (const token of queryTokens) {
        if (subjectTokens.has(token)) {
          score += 12;
          subjectMatches += 1;
        } else {
          // Partial / substring match in subject
          for (const sToken of subjectTokens) {
            if (sToken.includes(token) || token.includes(sToken)) {
              score += 6;
              subjectMatches += 1;
              break;
            }
          }
        }

        if (tagTokens.has(token)) {
          score += 10;
          tagMatches += 1;
        }

        if (contentTokens.has(token)) {
          score += 4;
          contentMatches += 1;
        } else {
          for (const cToken of contentTokens) {
            if (
              (cToken.length >= 3 && token.length >= 3 && (cToken.includes(token) || token.includes(cToken))) ||
              (cToken.startsWith(token) && token.length >= 3) ||
              (token.startsWith(cToken) && cToken.length >= 3)
            ) {
              score += 3;
              contentMatches += 1;
              break;
            }
          }
        }
      }

      // Broad profile recall is reserved for "who am I", not every name question.
      const isIdentityQuery = /(?:^|\s)(?:kimim|hakkımda|who am i)(?:\s|[?!.]|$)/iu.test(query);
      if (isIdentityQuery && item.type === 'profile') {
        score += 8;
        reasons.push('profile_intent_match');
      }

      if (subjectMatches > 0) reasons.push(`subject_match(${subjectMatches})`);
      if (tagMatches > 0) reasons.push(`tag_match(${tagMatches})`);
      if (contentMatches > 0) reasons.push(`content_match(${contentMatches})`);

      // Recency may rank relevant results, but must never create relevance by itself.
      if (score === 0) continue;

      // 3. Type boost
      if (item.type === 'profile') score *= 1.25;
      else if (item.type === 'decision') score *= 1.2;
      else if (item.type === 'project') score *= 1.15;
      else if (item.type === 'preference') score *= 1.1;

      // Derived Knowledge is a synthesis layer for broad project questions,
      // while exact profile questions retain the canonical type boost above.
      const lowerQuery = query.toLocaleLowerCase('tr-TR');
      const broadKnowledgeQuery = /proje|durum|mimari|özet|özetle|bağlantı|knowledge|architecture|status|completed|tamamladık/iu.test(lowerQuery);
      const dailyQuery = /\b(?:bugün|dün|yaptık|daily|session|oturum)\b/iu.test(lowerQuery);
      if (item.source === 'derived' && broadKnowledgeQuery) {
        score *= 1.35;
        reasons.push('derived_knowledge_match');
      }
      if (dailyQuery && item.tags.includes('daily')) {
        score *= 1.4;
        reasons.push('daily_query_match');
      }

      // 4. Recency boost (within 7 days)
      const ageHours = Math.max(0, (now - new Date(item.updatedAt).getTime()) / (1000 * 60 * 60));
      if (ageHours < 24) {
        score += 3.0;
        reasons.push('recent_24h');
      } else if (ageHours < 168) {
        score += 1.5;
        reasons.push('recent_7d');
      }

      if (score >= minScore) {
        results.push({
          item,
          score,
          matchReason: reasons.join(', ') || 'text_relevance',
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, maxResults);
  }
}
