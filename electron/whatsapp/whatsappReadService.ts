import type {
  ClickUiElementResult,
  FocusWindowResult,
  OpenApplicationResult,
  ResolveApplicationResult,
  SafeUiElement,
  SafeWindowInfo,
  UiSnapshotResult,
} from '../windowsBridge';
import { createHmac, randomBytes } from 'node:crypto';
import { ChatRegistry } from './whatsappChatRegistry';
import { cleanText, conversationShowsTitle, findChatGrid, normalizeForCompare, parseChatRows } from './whatsappModel';
import { WHATSAPP_APP_ID, WHATSAPP_ROOT_PROCESS } from './whatsappTarget';
import { parseConversation } from './whatsappUiaModel';
import type { WhatsAppConversationReader } from './whatsappUiaTree';
import {
  MAX_RECENT_MESSAGES,
  MAX_VISIBLE_CHATS,
  type ChatSummary,
  type EnsureTargetResult,
  type ListVisibleChatsResult,
  type OpenChatResult,
  type ReadMessagesResult,
  type ResolveChatResult,
  type WhatsAppMessage,
} from './whatsappTypes';

/**
 * The ONLY surface the WhatsApp service has to the Windows bridge. It deliberately contains no
 * typeIntoUiElement, sendUiKey, closeWindow or generic call: WhatsApp READ cannot type, send or
 * press keys because the methods do not exist on this type.
 */
export interface WhatsAppBridgePort {
  resolveApplicationWindow(appId: string): Promise<ResolveApplicationResult>;
  openApplication(appId: string): Promise<OpenApplicationResult>;
  listWindows(): Promise<SafeWindowInfo[]>;
  getUiSnapshot(targetId: string): Promise<UiSnapshotResult>;
  focusWindow(targetId: string): Promise<FocusWindowResult>;
  clickUiElement(targetId: string, elementId: string): Promise<ClickUiElementResult>;
}

export interface WhatsAppReadServiceOptions {
  /**
   * Diagnostic sink. Receives METADATA ONLY (counts and statuses): never a chat title, contact
   * name, message text, or any other WhatsApp content.
   */
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** How many times / how long to wait for the conversation to appear after opening a chat. */
  verifyAttempts?: number;
  verifyIntervalMs?: number;
  /** Wait after bringing WhatsApp forward before retrying a failed snapshot. */
  wakeDelayMs?: number;
  /**
   * Read-only raw-UIA conversation reader (see whatsappUiaTree.ts). When present, messages are read
   * through it instead of the bridge snapshot, whose depth cap cuts WhatsApp's message text off.
   */
  conversationReader?: WhatsAppConversationReader;
}

type Snapshot = { status: 'OK'; elements: SafeUiElement[]; truncated: boolean } | Exclude<EnsureTargetResult, { status: 'READY' }>;

/**
 * v0.5.2 WhatsApp Desktop READ service. Read-only app adapter over the accepted Windows bridge:
 *   WhatsAppReadService -> bridge (targetId / elementId) -> sbroenne/mcp-windows.
 * It never sees an HWND, PID, backend element id, selector, coordinate or tool name.
 * Opening a chat is a click on the exact, freshly re-located chat element. NOTE: opening a chat
 * in WhatsApp marks its messages as read, which the other party can see; that is inherent to
 * viewing a conversation and is why it only ever happens on an explicit openChat/read request.
 */
export class WhatsAppReadService {
  readonly #bridge: WhatsAppBridgePort;
  readonly #chats = new ChatRegistry();
  readonly #log: (line: string) => void;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #verifyAttempts: number;
  readonly #verifyIntervalMs: number;
  readonly #wakeDelayMs: number;
  readonly #reader: WhatsAppConversationReader | null;
  /** Per-session key: message refs are opaque and stable within this service instance only. */
  readonly #refKey = randomBytes(32);
  #targetId: string | null = null;

  constructor(bridge: WhatsAppBridgePort, options: WhatsAppReadServiceOptions = {}) {
    this.#bridge = bridge;
    this.#log = options.log ?? ((line) => console.log(line));
    this.#sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#verifyAttempts = options.verifyAttempts ?? 4;
    this.#verifyIntervalMs = options.verifyIntervalMs ?? 400;
    this.#wakeDelayMs = options.wakeDelayMs ?? 700;
    this.#reader = options.conversationReader ?? null;
  }

  // ------------------------------------------------------------------ target

  /** Detects (or opens) WhatsApp Desktop and proves it is uniquely resolvable. */
  async ensureWhatsAppTarget(): Promise<EnsureTargetResult> {
    if (this.#targetId) return { status: 'READY' };
    try {
      let resolved = await this.#bridge.resolveApplicationWindow(WHATSAPP_APP_ID);
      if (resolved.status === 'NOT_FOUND') {
        const opened = await this.#bridge.openApplication(WHATSAPP_APP_ID);
        if (opened.status === 'OPENED' || opened.status === 'EXISTING') resolved = { status: 'RESOLVED', target: opened.target };
        else if (opened.status === 'AMBIGUOUS') return this.#report({ status: 'AMBIGUOUS_TARGET', candidates: opened.candidates });
        else if (opened.status === 'FAILED' && opened.code === 'NO_WINDOW') return this.#report({ status: 'NOT_AVAILABLE' });
        else if (opened.status === 'FAILED') return this.#report({ status: 'FAILED', code: opened.code });
        else return this.#report({ status: 'FAILED', code: 'INVALID_INPUT' });
      }
      if (resolved.status === 'AMBIGUOUS') return this.#report({ status: 'AMBIGUOUS_TARGET', candidates: resolved.candidates });
      if (resolved.status === 'FAILED') return this.#report({ status: 'FAILED', code: resolved.code });
      if (resolved.status !== 'RESOLVED') return this.#report({ status: 'FAILED', code: 'INVALID_INPUT' });

      // The WebView2 window alone does not prove identity: require the native WhatsApp shell too.
      const windows = await this.#bridge.listWindows();
      if (!windows.some((w) => normalizeProcess(w.processName) === WHATSAPP_ROOT_PROCESS)) {
        return this.#report({ status: 'NOT_WHATSAPP' });
      }
      this.#targetId = resolved.target.targetId;
      this.#log('[WHATSAPP] target status=READY');
      return { status: 'READY' };
    } catch {
      return this.#report({ status: 'FAILED', code: 'INVALID_RESPONSE' });
    }
  }

  // ------------------------------------------------------------------ chats

  async listVisibleChats(): Promise<ListVisibleChatsResult> {
    const snapshot = await this.#snapshot();
    if (snapshot.status !== 'OK') return snapshot;
    const chatGrid = findChatGrid(snapshot.elements);
    if (!chatGrid) {
      this.#log('[WHATSAPP] chats status=CHAT_LIST_NOT_VISIBLE');
      return { status: 'CHAT_LIST_NOT_VISIBLE' };
    }
    const targetId = this.#targetId as string;
    const parsed = parseChatRows(snapshot.elements, chatGrid);
    const bounded = parsed.slice(0, MAX_VISIBLE_CHATS);
    const counts = new Map<string, number>();
    for (const row of bounded) counts.set(normalizeForCompare(row.title), (counts.get(normalizeForCompare(row.title)) ?? 0) + 1);

    const chats: ChatSummary[] = bounded.map((row) => {
      const record = this.#chats.registerOrGet(targetId, row.element.elementId, row.title);
      return {
        chatRef: record.chatRef,
        title: row.title,
        timeText: row.timeText,
        ambiguousTitle: (counts.get(normalizeForCompare(row.title)) ?? 0) > 1,
      };
    });
    const truncated = parsed.length > bounded.length || snapshot.truncated;
    this.#log(`[WHATSAPP] chats count=${chats.length} truncated=${truncated}`);
    return { status: 'OK', chats, truncated };
  }

  /** Resolves a visible chat by exact (case-insensitive) title. Duplicates are reported, never picked. */
  async resolveChatByName(name: string): Promise<ResolveChatResult> {
    const wanted = typeof name === 'string' ? cleanText(name, 200) : '';
    if (!wanted) return { status: 'REJECTED', code: 'INVALID_INPUT' };
    const listed = await this.listVisibleChats();
    if (listed.status !== 'OK') return listed;
    const matches = listed.chats.filter((chat) => normalizeForCompare(chat.title) === normalizeForCompare(wanted));
    if (matches.length === 0) return { status: 'NOT_FOUND' };
    if (matches.length > 1) return { status: 'AMBIGUOUS', candidates: matches.length };
    return { status: 'RESOLVED', chat: matches[0] };
  }

  /**
   * Opens exactly the referenced chat: revalidates the target, re-locates the chat element in a
   * fresh snapshot, focuses the exact window (proving it is the foreground), clicks the exact
   * element through the bridge, and tries to verify the conversation title is now on screen.
   */
  async openChat(chatRef: string): Promise<OpenChatResult> {
    const record = this.#chats.get(chatRef);
    if (!record) return this.#openReport({ status: 'STALE_CHAT' });

    const snapshot = await this.#snapshot();
    if (snapshot.status !== 'OK') return snapshot;
    const targetId = this.#targetId as string;
    if (record.targetId !== targetId) return this.#openReport({ status: 'STALE_CHAT' });
    const chatGrid = findChatGrid(snapshot.elements);
    const stillListed =
      chatGrid !== null &&
      snapshot.elements.some((el) => el.elementId === record.elementId && el.parentElementId === chatGrid.grid.elementId);
    if (!stillListed) return this.#openReport({ status: 'STALE_CHAT' });

    // Proven foreground before clicking (the backend can otherwise fall back to a pointer click
    // for elements without a UIA invoke pattern, which must land on this window).
    const focus = await this.#bridge.focusWindow(targetId);
    if (focus.status === 'STALE_TARGET') {
      this.#targetId = null;
      return this.#openReport({ status: 'STALE_CHAT' });
    }
    if (focus.status !== 'FOCUSED') return this.#openReport({ status: 'NOT_FOREGROUND' });

    const click = await this.#bridge.clickUiElement(targetId, record.elementId);
    switch (click.status) {
      case 'CLICKED':
        break;
      case 'STALE_ELEMENT':
      case 'REJECTED':
        return this.#openReport({ status: 'STALE_CHAT' });
      case 'STALE_TARGET':
        this.#targetId = null;
        return this.#openReport({ status: 'STALE_CHAT' });
      case 'AMBIGUOUS_ELEMENT':
        return this.#openReport({ status: 'AMBIGUOUS_CHAT' });
      case 'DISABLED':
        return this.#openReport({ status: 'CLICK_REFUSED', reason: 'DISABLED' });
      case 'NOT_VISIBLE':
        return this.#openReport({ status: 'CLICK_REFUSED', reason: 'NOT_VISIBLE' });
      case 'REJECTED_SENSITIVE_TARGET':
        return this.#openReport({ status: 'CLICK_REFUSED', reason: 'SENSITIVE' });
      case 'REJECTED_WINDOW_CHROME':
        return this.#openReport({ status: 'CLICK_REFUSED', reason: 'WINDOW_CHROME' });
      case 'AMBIGUOUS':
        return this.#openReport({ status: 'FAILED', code: 'TARGET_MISMATCH' });
      case 'FAILED':
        return this.#openReport({ status: 'FAILED', code: click.code === 'TOOL_FAILED' ? 'CLICK_FAILED' : click.code });
    }

    // Conversation verification is best effort: the title must now appear outside the chat list.
    for (let attempt = 0; attempt < this.#verifyAttempts; attempt += 1) {
      await this.#sleep(this.#verifyIntervalMs);
      const after = await this.#bridge.getUiSnapshot(targetId);
      if (after.status === 'OK' && conversationShowsTitle(after.snapshot.elements, record.title)) {
        return this.#openReport({ status: 'OPENED', verification: 'VERIFIED' });
      }
    }
    return this.#openReport({ status: 'OPENED', verification: 'UNVERIFIED' });
  }

  /** Display title bound to a live chatRef (write revalidation), or null when unknown/forged. */
  chatTitle(chatRef: string): string | null {
    return this.#chats.get(chatRef)?.title ?? null;
  }

  /** The verified WhatsApp target of this session (set by ensureWhatsAppTarget/openChat), or null. */
  activeTargetId(): string | null {
    return this.#targetId;
  }

  // ------------------------------------------------------------------ messages

  /** The newest currently visible message of the active conversation (or of `chatRef`, verified). */
  readLatestVisibleMessage(chatRef?: string): Promise<ReadMessagesResult> {
    return this.#readMessages(1, chatRef);
  }

  /** Up to `limit` (hard max 20) most recent currently visible messages. No scrolling, no history. */
  readRecentVisibleMessages(limit: number, chatRef?: string): Promise<ReadMessagesResult> {
    if (!Number.isInteger(limit) || limit < 1) return Promise.resolve({ status: 'REJECTED', code: 'INVALID_INPUT' });
    return this.#readMessages(Math.min(limit, MAX_RECENT_MESSAGES), chatRef);
  }

  async #readMessages(limit: number, chatRef: string | undefined): Promise<ReadMessagesResult> {
    // Messages are read ONLY through the direct UIA reader. The bridge snapshot is depth-capped and
    // cuts WhatsApp's message text off, so it is not a fallback: without a reader, fail closed
    // BEFORE opening (clicking) any chat.
    if (!this.#reader) {
      this.#log('[WHATSAPP] messages status=FAILED code=CAPABILITY_DISABLED');
      return { status: 'FAILED', code: 'CAPABILITY_DISABLED' };
    }
    if (chatRef !== undefined) {
      const opened = await this.openChat(chatRef);
      if (opened.status !== 'OPENED') return opened;
      if (opened.verification !== 'VERIFIED') {
        this.#log('[WHATSAPP] messages status=CONVERSATION_UNVERIFIED');
        return { status: 'CONVERSATION_UNVERIFIED' };
      }
    }
    return this.#readMessagesUia(limit);
  }

  async #readMessagesUia(limit: number): Promise<ReadMessagesResult> {
    const tree = await (this.#reader as WhatsAppConversationReader).readTree();
    if (tree.status !== 'OK') return this.#report(tree);
    const parsed = parseConversation(tree.nodes);
    if (parsed === null) {
      this.#log('[WHATSAPP] messages status=MESSAGES_NOT_RECOGNIZED');
      return { status: 'MESSAGES_NOT_RECOGNIZED' };
    }
    const rows = parsed.rows.filter((row) => row.kind !== 'system');
    const recent = rows.slice(-limit);
    const seen = new Map<string, number>();
    const messages: WhatsAppMessage[] = recent.map((row) => {
      // identity = content + occurrence, keyed per session (HMAC): opaque, never a content hash
      const base = `${row.timestampText ?? ''}|${row.text}`;
      const occurrence = (seen.get(base) ?? 0) + 1;
      seen.set(base, occurrence);
      const message: WhatsAppMessage = {
        messageRef: `wa_msg_${createHmac('sha256', this.#refKey).update(`${base}|${occurrence}`).digest('hex').slice(0, 16)}`,
        // The tree does not prove direction; `side` is layout only and is not reported as direction.
        direction: 'unknown',
        timestampText: row.timestampText,
        kind: row.kind,
      };
      if (row.text) message.text = row.text;
      return message;
    });
    const truncated = rows.length > recent.length || tree.truncated;
    this.#log(`[WHATSAPP] messages count=${messages.length} truncated=${truncated} source=uia`);
    return { status: 'OK', messages, truncated };
  }

  // ------------------------------------------------------------------ internals

  async #snapshot(): Promise<Snapshot> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ensured = await this.ensureWhatsAppTarget();
      if (ensured.status !== 'READY') return ensured;
      let result = await this.#bridge.getUiSnapshot(this.#targetId as string);
      if (result.status === 'FAILED' && result.code === 'TOOL_FAILED') {
        // Observed: WhatsApp's WebView2 only exposes a UI Automation tree while its window is
        // active; in the background the backend's GetTree fails (E_FAIL). Bring the exact target
        // forward once and retry. This takes focus, which is inherent to reading WhatsApp.
        const focus = await this.#bridge.focusWindow(this.#targetId as string);
        if (focus.status === 'FOCUSED' || focus.status === 'FOCUS_REQUESTED') {
          await this.#sleep(this.#wakeDelayMs);
          result = await this.#bridge.getUiSnapshot(this.#targetId as string);
        }
      }
      if (result.status === 'OK') return { status: 'OK', elements: result.snapshot.elements, truncated: result.snapshot.truncated };
      if (result.status === 'STALE_TARGET') {
        this.#targetId = null; // WhatsApp window went away or changed: resolve again once
        continue;
      }
      if (result.status === 'AMBIGUOUS') return this.#report({ status: 'FAILED', code: 'TARGET_MISMATCH' });
      return this.#report({ status: 'FAILED', code: result.code });
    }
    return this.#report({ status: 'NOT_AVAILABLE' });
  }

  #report<const T extends { status: string; code?: string }>(result: T): T {
    this.#log(`[WHATSAPP] target status=${result.status}${result.code ? ` code=${result.code}` : ''}`);
    return result;
  }

  #openReport<const T extends OpenChatResult>(result: T): T {
    this.#log(`[WHATSAPP] open status=${result.status}${'verification' in result ? ` verification=${result.verification}` : ''}`);
    return result;
  }
}

function normalizeProcess(name: string): string {
  return name.trim().toLowerCase().replace(/\.exe$/, '');
}
