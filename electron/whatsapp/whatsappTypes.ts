import type { ActionFailureCode } from '../windowsBridge';

/**
 * ARVEX v0.5.2 — WhatsApp Desktop READ (phase 1). Safe local models.
 *
 * Content returned here (chat titles, message text) is private user data. It is returned to the
 * local caller only. Nothing in this module logs, persists or transmits it.
 */

export type WhatsAppFailureCode = ActionFailureCode | 'NOT_WHATSAPP' | 'CLICK_FAILED';

/** Target-level problems shared by every operation. */
type TargetProblem =
  | { status: 'NOT_AVAILABLE' } // WhatsApp has no window and could not be opened
  | { status: 'AMBIGUOUS_TARGET'; candidates: number }
  | { status: 'NOT_WHATSAPP' } // window found but WhatsApp identity could not be corroborated
  | { status: 'FAILED'; code: WhatsAppFailureCode };

export type EnsureTargetResult = { status: 'READY' } | TargetProblem;

export interface ChatSummary {
  /** Session-scoped opaque reference (`wa_chat_…`). The ONLY handle to a chat. */
  chatRef: string;
  /** Display metadata only, never authority. Best effort from the visible row. */
  title: string;
  /** Time/date token exactly as WhatsApp shows it, or null when none is visible. */
  timeText: string | null;
  /** Another visible chat has the same title: resolving by title is ambiguous. */
  ambiguousTitle: boolean;
}

export type ListVisibleChatsResult =
  | { status: 'OK'; chats: ChatSummary[]; truncated: boolean }
  /** The WhatsApp window is reachable but no chat list is on screen (e.g. a conversation-only layout). */
  | { status: 'CHAT_LIST_NOT_VISIBLE' }
  | TargetProblem;

export type ResolveChatResult =
  | { status: 'RESOLVED'; chat: ChatSummary }
  | { status: 'AMBIGUOUS'; candidates: number }
  | { status: 'NOT_FOUND' }
  | { status: 'REJECTED'; code: 'INVALID_INPUT' }
  | { status: 'CHAT_LIST_NOT_VISIBLE' }
  | TargetProblem;

export type ConversationVerification = 'VERIFIED' | 'UNVERIFIED';

export type OpenChatResult =
  | { status: 'OPENED'; verification: ConversationVerification }
  | { status: 'STALE_CHAT' }
  | { status: 'AMBIGUOUS_CHAT' }
  | { status: 'NOT_FOREGROUND' }
  | { status: 'CLICK_REFUSED'; reason: 'DISABLED' | 'NOT_VISIBLE' | 'SENSITIVE' | 'WINDOW_CHROME' }
  | TargetProblem;

export type MessageDirection = 'incoming' | 'outgoing' | 'unknown';
export type MessageKind = 'text' | 'media' | 'system' | 'unknown';

export interface WhatsAppMessage {
  /** Session-scoped opaque reference (`wa_msg_…`). */
  messageRef: string;
  /** `unknown` unless the UI proves it. */
  direction: MessageDirection;
  /** The accessible text WhatsApp exposes for the message row (bounded). Absent if none is exposed. */
  text?: string;
  /** Time token exactly as displayed, or null. */
  timestampText: string | null;
  kind: MessageKind;
}

export type ReadMessagesResult =
  | { status: 'OK'; messages: WhatsAppMessage[]; truncated: boolean }
  /** No conversation message area could be positively identified in the accessibility tree. */
  | { status: 'MESSAGES_NOT_RECOGNIZED' }
  /** A chat was requested but the active conversation could not be proven to be that chat. */
  | { status: 'CONVERSATION_UNVERIFIED' }
  | { status: 'REJECTED'; code: 'INVALID_INPUT' }
  | Exclude<OpenChatResult, { status: 'OPENED' }>;

export const MAX_RECENT_MESSAGES = 20;
export const MAX_VISIBLE_CHATS = 60;
