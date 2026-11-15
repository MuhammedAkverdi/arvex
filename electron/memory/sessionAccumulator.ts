import crypto from 'node:crypto';
import type { MemoryItem, MemorySource, MemoryType } from '../../shared/memoryTypes';
import { ARVEX_CONFIG } from '../../shared/arvexConfig';
import { MemoryClassifier } from './memoryClassifier';
import { SecretSanitizer } from './secretSanitizer';
import { ProjectSessionContext } from './projectFacts';

export type SessionMemoryEventKind =
  | 'memory_written'
  | 'memory_updated'
  | 'memory_forgotten';

export interface SessionMemoryEvent {
  kind: SessionMemoryEventKind;
  memoryId?: string;
  type?: MemoryType;
  source?: MemorySource;
  subject?: string;
  content?: string;
  supersededIds?: string[];
  forgottenIds?: string[];
  tags?: string[];
}

export interface SessionTurn {
  turnId?: number;
  text: string;
  recordedAt: string;
  projectEntity?: string;
}

export interface SessionAccumulatorSnapshot {
  sessionId: string;
  startedAt: string;
  lastActivityAt: string;
  turns: SessionTurn[];
  memoryEvents: SessionMemoryEvent[];
  truncatedTurnCount: number;
  contentFingerprint: string;
}

export interface SessionAccumulatorOptions {
  sessionId?: string;
  startedAt?: Date;
  now?: () => Date;
  maxTurns?: number;
  maxChars?: number;
  maxDurationMs?: number;
}

function makeSessionId(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const timestamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
  return `session_${timestamp}_${crypto.randomBytes(2).toString('hex')}`;
}

function boundedText(value: string, maxChars: number): string {
  return SecretSanitizer.sanitize(value.normalize('NFC').replace(/\s+/gu, ' ').trim()).slice(0, maxChars);
}

function compactMemoryEvent(event: SessionMemoryEvent): SessionMemoryEvent {
  return {
    kind: event.kind,
    memoryId: event.memoryId?.slice(0, 120),
    type: event.type,
    source: event.source,
    subject: event.subject ? boundedText(event.subject, 160) : undefined,
    content: event.content ? boundedText(event.content, 320) : undefined,
    supersededIds: event.supersededIds?.map((id) => id.slice(0, 120)).slice(0, 8),
    forgottenIds: event.forgottenIds?.map((id) => id.slice(0, 120)).slice(0, 8),
    tags: event.tags?.map((tag) => boundedText(tag, 100)).slice(0, 16),
  };
}

export class SessionAccumulator {
  readonly sessionId: string;
  readonly startedAt: Date;
  private readonly now: () => Date;
  private readonly maxTurns: number;
  private readonly maxChars: number;
  private readonly maxDurationMs: number;
  private turns: SessionTurn[] = [];
  private readonly projectContext = new ProjectSessionContext();
  private memoryEvents: SessionMemoryEvent[] = [];
  private totalChars = 0;
  private truncatedTurnCount = 0;
  private lastActivityAt: Date;

  constructor(options: SessionAccumulatorOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.startedAt = new Date(options.startedAt ?? this.now());
    this.lastActivityAt = new Date(this.startedAt);
    this.sessionId = options.sessionId ?? makeSessionId(this.startedAt);
    this.maxTurns = Math.max(1, Math.floor(options.maxTurns ?? ARVEX_CONFIG.memorySessionMaxTurns));
    this.maxChars = Math.max(256, Math.floor(options.maxChars ?? ARVEX_CONFIG.memorySessionMaxChars));
    this.maxDurationMs = Math.max(1_000, Math.floor(options.maxDurationMs ?? ARVEX_CONFIG.memorySessionMaxDurationMs));
  }

  get lastActivity(): Date {
    return new Date(this.lastActivityAt);
  }

  get turnCount(): number {
    return this.turns.length;
  }

  get characterCount(): number {
    return this.totalChars;
  }

  get ageMs(): number {
    return Math.max(0, this.now().getTime() - this.startedAt.getTime());
  }

  recordUserTurn(text: string, recordedAt: Date = this.now(), turnId?: number): boolean {
    const cleanText = boundedText(text, Math.min(4_000, this.maxChars));
    if (!cleanText) return false;

    // Reuse the proven M1 cheap noise guard. It is only a quality filter here;
    // semantic importance still belongs to the consolidation model.
    const candidate = MemoryClassifier.automaticCandidate(cleanText);
    if (!candidate.plausible) return false;

    const turn: SessionTurn = {
      turnId,
      text: cleanText,
      recordedAt: recordedAt.toISOString(),
      projectEntity: this.projectContext.observe(cleanText, recordedAt.getTime()),
    };
    this.turns.push(turn);
    this.totalChars += cleanText.length;
    this.lastActivityAt = new Date(recordedAt);
    this.compactBounds();
    return true;
  }

  discardLastTurn(): boolean {
    const removed = this.turns.pop();
    if (!removed) return false;
    this.totalChars = Math.max(0, this.totalChars - removed.text.length);
    return true;
  }

  discardTurn(turnId: number): boolean {
    for (let i = this.turns.length - 1; i >= 0; i--) {
      if (this.turns[i]?.turnId === turnId) {
        const [removed] = this.turns.splice(i, 1);
        if (removed) {
          this.totalChars = Math.max(0, this.totalChars - removed.text.length);
          return true;
        }
      }
    }
    return false;
  }

  discardUserTurn(text: string, turnId?: number): boolean {
    if (turnId !== undefined) {
      return this.discardTurn(turnId);
    }
    const cleanText = boundedText(text, Math.min(4_000, this.maxChars));
    for (let i = this.turns.length - 1; i >= 0; i--) {
      if (this.turns[i]?.text === cleanText) {
        const [removed] = this.turns.splice(i, 1);
        if (removed) {
          this.totalChars = Math.max(0, this.totalChars - removed.text.length);
          return true;
        }
      }
    }
    return false;
  }

  recordMemoryEvent(event: SessionMemoryEvent): void {
    const compacted = compactMemoryEvent(event);
    if (!compacted.kind) return;
    this.memoryEvents.push(compacted);
    this.lastActivityAt = this.now();
    if (this.memoryEvents.length > 24) this.memoryEvents.splice(0, this.memoryEvents.length - 24);
  }

  shouldFlushForSize(): boolean {
    return this.turns.length >= this.maxTurns || this.totalChars >= this.maxChars;
  }

  shouldFlushForDuration(): boolean {
    return this.ageMs >= this.maxDurationMs;
  }

  hasContent(): boolean {
    return this.turns.length > 0 || this.memoryEvents.length > 0;
  }

  snapshot(): SessionAccumulatorSnapshot {
    const stableContent = JSON.stringify({
      sessionId: this.sessionId,
      startedAt: this.startedAt.toISOString(),
      turns: this.turns,
      memoryEvents: this.memoryEvents,
      truncatedTurnCount: this.truncatedTurnCount,
    });
    return {
      sessionId: this.sessionId,
      startedAt: this.startedAt.toISOString(),
      lastActivityAt: this.lastActivityAt.toISOString(),
      turns: this.turns.map((turn) => ({ ...turn })),
      memoryEvents: this.memoryEvents.map((event) => ({
        ...event,
        supersededIds: event.supersededIds ? [...event.supersededIds] : undefined,
        forgottenIds: event.forgottenIds ? [...event.forgottenIds] : undefined,
      })),
      truncatedTurnCount: this.truncatedTurnCount,
      contentFingerprint: crypto.createHash('sha256').update(stableContent, 'utf8').digest('hex').slice(0, 24),
    };
  }

  private compactBounds(): void {
    while (this.turns.length > this.maxTurns || this.totalChars > this.maxChars) {
      const removed = this.turns.shift();
      if (!removed) break;
      this.totalChars -= removed.text.length;
      this.truncatedTurnCount += 1;
    }
  }
}

export function sessionMemoryEventFromItem(
  kind: SessionMemoryEventKind,
  item: Pick<MemoryItem, 'id' | 'type' | 'source' | 'subject' | 'content'> & { tags?: string[] },
  supersededIds: string[] = [],
): SessionMemoryEvent {
  return {
    kind,
    memoryId: item.id,
    type: item.type,
    source: item.source,
    subject: item.subject,
    content: item.content,
    tags: item.tags,
    supersededIds,
  };
}
