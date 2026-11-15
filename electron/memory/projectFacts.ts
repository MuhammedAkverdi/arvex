import crypto from 'node:crypto';
import type { MemoryInput, MemoryItem } from '../../shared/memoryTypes';
import { USER_NOISE_WORDS, stemTurkishNoun } from './semanticSlot';

export function foldProjectText(text: string): string {
  return text.toLocaleLowerCase('tr-TR').normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/ı/gu, 'i');
}

export const GENERIC_PROJECT_TOKENS = new Set([
  // Temporal words
  'bugun', 'bugün', 'dun', 'dün', 'yarin', 'yarın', 'simdi', 'şimdi',
  'suan', 'suanda', 'şu an', 'şu anda', 'artik', 'artık',
  'today', 'yesterday', 'tomorrow', 'now', 'current',
  // Generic nouns & system categories
  'proje', 'project', 'projects', 'status', 'stage', 'asama', 'aşama', 'asamasi', 'durum',
  'test', 'testler', 'testi', 'milestone', 'acceptance', 'kabul',
  'memory', 'hafiza', 'hafıza', 'brain', 'beyin', 'asistan', 'assistant', 'sistem', 'system',
  'model', 'ai', 'development', 'gelistirme', 'geliştirme',
  'task', 'gorev', 'görev', 'karar', 'decision', 'not', 'note',
  'daily', 'gunluk', 'günlük', 'session', 'oturum', 'consolidation',
  'topic', 'konu', 'profile', 'profil',
  // Pronouns & generic possessives
  'user', 'users', 'kullanici', 'kullanıcı', 'kullanicinin', 'kullanıcının',
  'kullaniciya', 'kullanıcıya', 'kullanicida', 'kullanıcıda', 'kullanicidan', 'kullanıcıdan',
  'benim', 'ben', 'bana', 'bende', 'benden', 'benimle',
  'sen', 'senin', 'biz', 'bizim', 'siz', 'sizin', 'o', 'onun', 'onlar',
  'my', 'mine', 'me', 'i', 'you', 'your', 'we', 'our', 'they', 'their',
  // Discourse & correction tokens
  'duzeltme', 'düzeltme', 'correction', 'actually', 'hayir', 'evet', 'tamam', 'ok',
]);

export function validProjectName(value: string): string | undefined {
  const name = value.trim().replace(/^["'“”]+|["'“”.,:;]+$/gu, '');
  if (!/^[\p{L}][\p{L}\d_-]{2,79}$/u.test(name)) return undefined;
  const folded = foldProjectText(name);
  const stemmed = stemTurkishNoun(folded);
  if (
    GENERIC_PROJECT_TOKENS.has(folded) ||
    GENERIC_PROJECT_TOKENS.has(stemmed) ||
    USER_NOISE_WORDS.has(folded) ||
    USER_NOISE_WORDS.has(stemmed) ||
    /^(?:m|v)\d+$/iu.test(name)
  ) {
    return undefined;
  }
  return name.toLocaleUpperCase('tr-TR');
}

/** Named markers only; a generic subject or an isolated proper-looking noun is insufficient. */
export function explicitProjectNames(text: string): string[] {
  const names = new Set<string>();
  const patterns = [
    /\b([\p{L}][\p{L}\d_-]{2,})\s+projes(?:i|inde|inin|ine|ini|inden)\b/giu,
    /\b(?:[Pp]roject|[Pp]roje)\s+([\p{Lu}][\p{L}\d_-]{2,})(?![\p{L}\p{N}_])/gu,
    /(?:^|[.!?]\s+)(?:(?:bugün|dün|yarın|şimdi|şu\s+anda|aslında|ayrıca|bugun|dun|yarin|simdi)\s+)?([\p{L}][\p{L}\d_-]{2,})(?:['’](?:in|ın|un|ün|te|ta|de|da))?\s*(?:üzerinde|için|icin)?\s+(?:[Mm]\d+\b|hafıza\b|memory\b|geliştirme\b|development\b)/giu,
    /(?:^|[.!?]\s+)([\p{L}][\p{L}\d_-]{2,})\s*[—–]\s*/gu,
    /(?:^|[.!?]\s+)([\p{Lu}][\p{L}\d_-]{2,})\s+(?:şu anda|currently|is currently|current)\s+[Mm]\d+/gu,
  ];
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) {
    const name = validProjectName(match[1]);
    if (name) names.add(name);
  }
  return [...names];
}

export function isExplicitCorrection(text: string): boolean {
  return /\b(?:duzeltme|correction|actually|hayir[, ]+dogrusu)\b/u.test(foldProjectText(text));
}

export class ProjectSessionContext {
  private entity?: string;
  private updatedAt = 0;
  constructor(private readonly ttlMs = 20 * 60_000) {}
  observe(text: string, now = Date.now()): string | undefined {
    const names = explicitProjectNames(text);
    if (names.length > 0) {
      this.entity = names.length === 1 ? names[0] : undefined;
      this.updatedAt = now;
    }
    if (now - this.updatedAt > this.ttlMs) this.entity = undefined;
    return this.entity;
  }
  reset(): void { this.entity = undefined; this.updatedAt = 0; }
}

export interface ProjectFactIdentity {
  entity?: string;
  kind: 'milestone' | 'status' | 'fact';
  stage?: string;
  family: string;
  slot: string;
}

export function projectFactIdentity(item: MemoryInput | MemoryItem): ProjectFactIdentity | undefined {
  if (item.type !== 'project') return undefined;
  const entityTag = item.tags?.find((tag) => tag.startsWith('project:'))?.slice(8);
  const names = explicitProjectNames(`${item.subject || ''}. ${item.content}`);
  const subjectToken = item.subject?.trim().split(/\s+/u)[0];
  const namedSubject = subjectToken && /^[\p{Lu}\d_-]+$/u.test(subjectToken) ? validProjectName(subjectToken) : undefined;
  const entity = (entityTag && validProjectName(entityTag)) || (names.length === 1 ? names[0] : namedSubject);
  const text = foldProjectText(item.content);
  const subjectFolded = foldProjectText(item.subject || '');
  const stage = /\b(?:m\d+(?:\.\d+)*|v\d+(?:\.\d+)*)\b/u.exec(text)?.[0]?.toUpperCase();
  const completed = /tamamla|completed|passed|basariyla|acceptance.*success/u.test(text);
  const current = /su anda|simdi|currently|current|aktif|active|stage|siradaki\s+asama|mevcut\s+asama|asamasinday\w*/u.test(text);
  const isExplicitStageSlot = item.tags?.includes('project-slot:current-stage') || /current[- ]stage|mevcut\s+asama/u.test(subjectFolded);
  const kind = isExplicitStageSlot || (current && /siradaki|mevcut/u.test(text)) || (stage && current && !completed)
    ? 'status'
    : completed
      ? 'milestone'
      : 'fact';
  const family = /session.*daily|daily.*consolidation/u.test(text) ? 'session-daily-consolidation'
    : /knowledge.*compiler/u.test(text) ? 'knowledge-compiler'
    : 'fact-' + crypto.createHash('sha256').update(text.replace(/\b(?:m\d+(?:\.\d+)*|v\d+(?:\.\d+)*)\b/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).digest('hex').slice(0, 12);
  const slot = kind === 'status' ? 'current-stage' : kind === 'milestone' ? `milestone:${stage || 'unversioned'}:${family}` : family;
  return { entity, kind, stage, family, slot };
}

export function isPersonalPropertyFact(subject: string, content: string): boolean {
  const combined = `${subject} ${content}`.toLowerCase();
  const folded = foldProjectText(combined);

  // 1. Explicit user/possessive qualifiers on credentials or attributes
  if (/\b(?:kullanici\w*|benim|bana|profil\w*)\s+(?:test\s+)?(?:anahtar\w*|sifre\w*|kod\w*|bilgi\w*|durum\w*|tercih\w*|okul\w*|bolum\w*|sinif\w*)\b/u.test(folded)) {
    return true;
  }

  // 2. Clear personal property nouns
  if (/\b(?:anahtar\w*|sifre\w*|adim\w*|ismim\w*|soyadim\w*|yasim\w*|telefon\w*|adres\w*|eposta\w*|mail\w*|ogrenci\w*|mezun\w*|kimlik\w*|password\w*|credential\w*|api[_-]?key\w*)\b/u.test(folded)) {
    return true;
  }

  // 3. Specific compound personal codes/keys (e.g. test anahtarı, test kodu, kabul kodu, onay kodu)
  if (/\b(?:test\s+anahtar\w*|test\s+kod\w*|kabul\s+kod\w*|onay\s+kod\w*|dogrulama\s+kod\w*|erisim\s+kod\w*|pin\s+kod\w*)\b/u.test(folded)) {
    return true;
  }

  // 4. Academic attributes when not referring to code structure
  if (/\b(?:dogum\s+tarih\w*|okul\w*|universite\w*|bolum\w*|sinif\w*)\b/u.test(folded) && /\b(?:kullanici|ben|benim|ogrenci|mezun|okuy|lisans)\b/u.test(folded)) {
    return true;
  }

  return false;
}

export function normalizeProjectFact(input: MemoryInput, binding?: string, correction = false): MemoryInput {
  if (input.type !== 'project') return input;
  // Do not trust a model-generated entity tag that is absent from supplied text/context.
  const tags = (input.tags || []).filter((tag) => !/^project:|^project-slot:|^correction$/u.test(tag));
  const identity = projectFactIdentity({ ...input, tags });
  if (!identity) return input;
  const entity = identity.entity || (binding && validProjectName(binding));

  // Structural guard: Personal attribute / user property facts must NEVER become PROJECT
  if (isPersonalPropertyFact(input.subject || '', input.content)) {
    const cleanSubject = input.subject && !/^kullanici\b/iu.test(input.subject.trim())
      ? input.subject
      : (input.content.slice(0, 40).trim() || 'Profile');
    return {
      ...input,
      type: 'profile',
      tags: tags.filter((t) => !/^project:/u.test(t)),
      subject: cleanSubject,
    };
  }

  if (entity) tags.push(`project:${entity}`);
  tags.push(`project-slot:${identity.slot}`);
  if (correction) tags.push('correction');
  const label = identity.kind === 'status' ? 'current stage'
    : identity.kind === 'milestone' ? `${identity.stage || ''} milestone — ${identity.family}` : identity.slot;
  const subject = identity.kind === 'fact' && input.subject && validProjectName(input.subject.split(/\s+/u)[0])
    ? input.subject : `${entity || 'Project (unbound)'} — ${label}`;
  return { ...input, tags, subject };
}

/** A newer explicit correction can replace the stage attributed to the same named milestone family. */
export function conflictsWithProjectCorrection(text: string, correction: MemoryInput | MemoryItem): boolean {
  const next = projectFactIdentity(correction);
  const old = projectFactIdentity({ type: 'project', content: text });
  return Boolean(next?.kind === 'milestone' && old?.kind === 'milestone' && next.stage && old.stage
    && next.family === old.family && !next.family.startsWith('fact-') && next.stage !== old.stage);
}
