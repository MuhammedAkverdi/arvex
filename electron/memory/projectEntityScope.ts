import type { MemoryItem } from '../../shared/memoryTypes';
import { explicitNamedProject } from './explicitRemember';
import { hasNegatedProjectAssertion } from './polarityGuard';
import { projectFactIdentity, validProjectName } from './projectFacts';

// "SİLTES benim projem.", "TRACE kullanıcının projesidir."
const OWNERSHIP = /^\s*([\p{L}][\p{L}\d_-]{2,79})\s+(?:benim|kullanıcının|kullanicinin)\s+proje(?:m|si)(?:dir)?\s*[.!]?\s*$/iu;
// Subject of an identity record: exactly the name, or "<NAME> Projesi".
const IDENTITY_SUBJECT = /^\s*([\p{L}][\p{L}\d_-]{2,79})(?:\s+(?:projesi|project))?\s*$/iu;

/**
 * Returns the project name when a canonical record is the IDENTITY record of a
 * project (the user has / develops project X), otherwise undefined.
 *
 * Deterministic and strict: type=project, subject is the project name, any
 * project: tag agrees, the content itself asserts existence/ownership of that
 * same name, and it carries no stage, milestone, status or negation. Records
 * such as "TRACE v0.4 tamamlandı", "TRACE şu anda M5 aşamasında" or
 * "TRACE PostgreSQL kullanıyor" are facts ABOUT a project and never qualify.
 */
export function projectEntityOfIdentityRecord(item: Pick<MemoryItem, 'type' | 'subject' | 'content' | 'tags'>): string | undefined {
  if (item.type !== 'project') return undefined;
  const subjectName = validProjectName(IDENTITY_SUBJECT.exec(item.subject || '')?.[1] ?? '');
  if (!subjectName) return undefined;
  const tagged = (item.tags || []).filter((tag) => tag.startsWith('project:')).map((tag) => validProjectName(tag.slice(8)));
  if (tagged.some((name) => name !== subjectName)) return undefined;

  const content = (item.content || '').normalize('NFC').trim();
  if (!content || hasNegatedProjectAssertion(content)) return undefined;
  const identity = projectFactIdentity({ type: item.type, subject: item.subject, content, tags: [] });
  if (!identity || identity.kind !== 'fact' || identity.stage) return undefined;

  const asserted = explicitNamedProject(content)?.name ?? validProjectName(OWNERSHIP.exec(content)?.[1] ?? '');
  return asserted === subjectName ? subjectName : undefined;
}
