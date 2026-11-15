import { createHash, randomBytes } from 'node:crypto';

const CHAT_REF = /^wa_chat_[0-9a-f]{16}$/;
const MAX_CHATS = 512;

/** Internal only. Binds an opaque chatRef to the exact observed UI element of one target. */
export interface ChatRecord {
  chatRef: string;
  targetId: string;
  /** Opaque Windows-bridge element id (never a backend id). */
  elementId: string;
  /** Display title at observation time. Metadata only, used for conversation verification. */
  title: string;
  createdAt: number;
}

/**
 * Session-scoped chat identity. A chatRef is bound to the exact bridge element (structural
 * identity), NOT to the contact's display name. Names are only ever display metadata.
 */
export class ChatRegistry {
  readonly #byRef = new Map<string, ChatRecord>();
  readonly #byElement = new Map<string, string>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  registerOrGet(targetId: string, elementId: string, title: string): ChatRecord {
    const key = `${targetId}|${elementId}`;
    const existing = this.#byElement.get(key);
    const known = existing ? this.#byRef.get(existing) : undefined;
    if (known) {
      known.title = title;
      return known;
    }
    if (this.#byRef.size >= MAX_CHATS) {
      const oldest = this.#byRef.keys().next().value;
      if (oldest !== undefined) {
        const record = this.#byRef.get(oldest);
        this.#byRef.delete(oldest);
        if (record) this.#byElement.delete(`${record.targetId}|${record.elementId}`);
      }
    }
    const record: ChatRecord = { chatRef: `wa_chat_${randomBytes(8).toString('hex')}`, targetId, elementId, title, createdAt: this.#now() };
    this.#byRef.set(record.chatRef, record);
    this.#byElement.set(key, record.chatRef);
    return record;
  }

  /** Unknown, malformed or forged refs return undefined. */
  get(chatRef: unknown): ChatRecord | undefined {
    if (typeof chatRef !== 'string' || !CHAT_REF.test(chatRef)) return undefined;
    return this.#byRef.get(chatRef);
  }
}

/** Opaque, stable-per-element message reference. Derived from the (already opaque) bridge element id. */
export function messageRefFor(elementId: string): string {
  return `wa_msg_${createHash('sha256').update(elementId).digest('hex').slice(0, 16)}`;
}
