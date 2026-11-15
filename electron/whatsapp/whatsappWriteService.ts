import type { ClickUiElementResult, KeyboardTypeIntoUiElementResult, UiSnapshotResult } from '../windowsBridge';
import {
  asSkillId,
  type ActionPreview,
  type ActionResult,
  type ArvexSkill,
  type RiskLevel,
  type SkillContext,
  type ValidationResult,
} from '../actions/actionTypes';
import { cleanText, conversationShowsTitle, normalizeForCompare } from './whatsappModel';
import type { WhatsAppReadService } from './whatsappReadService';
import { parseConversation } from './whatsappUiaModel';
import type { WhatsAppConversationReader } from './whatsappUiaTree';
import {
  MAX_RECIPIENT_TITLE_CHARS,
  analyzeComposer,
  decideSendButton,
  parseMessageText,
  sameText,
  simpleFromSnapshot,
  simpleFromUia,
  titleCore,
} from './whatsappWriteModel';

/**
 * v0.5.3 WhatsApp WRITE (text only). Authority lives in the Action Engine: this module is reachable
 * ONLY through the `whatsapp.send_text` skill, which the ActionRouter executes after consuming a
 * confirmation bound to (action_id, request fingerprint = skill + chatRef + title + exact text, expiry).
 *
 *   revalidate chatRef/title -> open + verify exact chat -> composer bound to that title, empty ->
 *   keyboard-type into that exact Edit (foreground proven by the bridge) -> read back: composer text
 *   must equal the approved text EXACTLY -> send button proven by state change -> ONE click ->
 *   bounded read-only verification through the direct UIA reader.
 *
 * Exactly once: a per-action ledger is marked BEFORE the click; there is no retry anywhere after it,
 * and a failed/unknown verification never triggers another send. Message text is never logged,
 * returned in results, or persisted: results carry statuses and reasons only.
 */

export const WHATSAPP_SEND_SKILL_ID = 'whatsapp.send_text';
const CHAT_REF = /^wa_chat_[0-9a-f]{16}$/;

/** The ONLY bridge surface the write path has: no generic call, no Enter/key, no value typing. */
export interface WhatsAppWriteBridgePort {
  getUiSnapshot(targetId: string): Promise<UiSnapshotResult>;
  typeIntoUiElementByKeyboard(targetId: string, elementId: string, text: string): Promise<KeyboardTypeIntoUiElementResult>;
  clickUiElement(targetId: string, elementId: string): Promise<ClickUiElementResult>;
}

export type NotSentReason =
  | 'INVALID_INPUT'
  | 'STALE_CHAT'
  | 'CHAT_MISMATCH'
  | 'CHAT_NOT_OPENED'
  | 'CONVERSATION_UNVERIFIED'
  | 'COMPOSER_NOT_FOUND'
  | 'COMPOSER_AMBIGUOUS'
  | 'COMPOSER_BAR_NOT_FOUND'
  | 'COMPOSER_SENSITIVE'
  | 'COMPOSER_NOT_EMPTY'
  | 'NOT_FOREGROUND'
  | 'TYPE_FAILED'
  | 'COMPOSER_TEXT_MISMATCH'
  | 'SEND_BUTTON_NOT_FOUND'
  | 'SEND_BUTTON_AMBIGUOUS'
  | 'SEND_BUTTON_UNCHANGED'
  | 'SEND_BUTTON_DISABLED'
  | 'SEND_REFUSED'
  | 'READER_FAILED'
  | 'ABORTED'
  | 'ALREADY_ATTEMPTED';

export type WhatsAppSendResult =
  /** Clicked once; the reader then saw exactly one NEW message with exactly the approved text. */
  | { status: 'SENT_VERIFIED' }
  /** Clicked once (the bridge confirmed the click); the reader could not confirm within the bound. */
  | { status: 'SENT_UNVERIFIED' }
  /** The click was dispatched but its outcome is unknown and the reader saw nothing. NEVER retried. */
  | { status: 'SEND_UNCERTAIN' }
  /** Nothing was sent. `draftMayRemain`: approved text may be left in the composer (never sent). */
  | { status: 'NOT_SENT'; reason: NotSentReason; draftMayRemain: boolean };

export interface WhatsAppSendInput {
  chatRef: string;
  recipientTitle: string;
  text: string;
}

export interface WhatsAppWriteOptions {
  /** METADATA ONLY sink (statuses/reasons/counts). Never text, titles or names. */
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  verifyAttempts?: number;
  verifyIntervalMs?: number;
  /** Settle time after typing before the read-back. */
  settleMs?: number;
}

/** Validates the untrusted proposal input. Unknown keys are rejected. */
export function validateSendInput(input: unknown): ValidationResult<WhatsAppSendInput> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, code: 'INVALID_INPUT', message: 'WhatsApp send input must be an object.' };
  const rec = input as Record<string, unknown>;
  if (Object.keys(rec).some((k) => !['chatRef', 'recipientTitle', 'text'].includes(k))) return { ok: false, code: 'INVALID_INPUT', message: 'WhatsApp send input has unknown fields.' };
  if (typeof rec.chatRef !== 'string' || !CHAT_REF.test(rec.chatRef)) return { ok: false, code: 'INVALID_INPUT', message: 'A resolved chatRef is required.' };
  const title = typeof rec.recipientTitle === 'string' ? cleanText(rec.recipientTitle, MAX_RECIPIENT_TITLE_CHARS + 1) : '';
  if (!title || title.length > MAX_RECIPIENT_TITLE_CHARS || titleCore(title).length < 2) return { ok: false, code: 'INVALID_INPUT', message: 'A recipient title is required.' };
  const text = parseMessageText(rec.text);
  // Caller-facing messages never echo the text.
  if (!text.ok) return { ok: false, code: 'INVALID_INPUT', message: 'The message must be plain single-line text (1-1000 characters, no line breaks or { } ~ ^ %).' };
  return { ok: true, value: { chatRef: rec.chatRef, recipientTitle: title, text: text.text } };
}

class WhatsAppWriteService {
  readonly #read: WhatsAppReadService;
  readonly #bridge: WhatsAppWriteBridgePort;
  readonly #reader: WhatsAppConversationReader;
  readonly #log: (line: string) => void;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #verifyAttempts: number;
  readonly #verifyIntervalMs: number;
  readonly #settleMs: number;
  /** actionId -> result. Marked BEFORE the click: a second execution never reaches the UI. */
  readonly #ledger = new Map<string, WhatsAppSendResult | 'IN_FLIGHT'>();

  constructor(read: WhatsAppReadService, bridge: WhatsAppWriteBridgePort, reader: WhatsAppConversationReader, options: WhatsAppWriteOptions = {}) {
    this.#read = read;
    this.#bridge = bridge;
    this.#reader = reader;
    this.#log = options.log ?? ((line) => console.log(line));
    this.#sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#verifyAttempts = options.verifyAttempts ?? 8;
    this.#verifyIntervalMs = options.verifyIntervalMs ?? 500;
    this.#settleMs = options.settleMs ?? 400;
  }

  resultFor(actionId: string): WhatsAppSendResult | null {
    const entry = this.#ledger.get(actionId);
    return entry && entry !== 'IN_FLIGHT' ? entry : null;
  }

  async send(input: WhatsAppSendInput, actionId: string, signal: AbortSignal): Promise<WhatsAppSendResult> {
    if (this.#ledger.has(actionId)) return this.#done({ status: 'NOT_SENT', reason: 'ALREADY_ATTEMPTED', draftMayRemain: false });
    this.#ledger.set(actionId, 'IN_FLIGHT');
    const result = await this.#run(input, signal).catch((): WhatsAppSendResult => ({ status: 'NOT_SENT', reason: 'READER_FAILED', draftMayRemain: false }));
    this.#ledger.set(actionId, result);
    return this.#done(result);
  }

  async #run(input: WhatsAppSendInput, signal: AbortSignal): Promise<WhatsAppSendResult> {
    const notSent = (reason: NotSentReason, draftMayRemain = false): WhatsAppSendResult => ({ status: 'NOT_SENT', reason, draftMayRemain });

    // 1. revalidate the approved identity: same chatRef, same display title as approved
    const known = this.#read.chatTitle(input.chatRef);
    if (known === null) return notSent('STALE_CHAT');
    if (normalizeForCompare(cleanText(known, MAX_RECIPIENT_TITLE_CHARS)) !== normalizeForCompare(input.recipientTitle)) return notSent('CHAT_MISMATCH');
    if (signal.aborted) return notSent('ABORTED');

    // 2. open that exact chat (fresh re-location + exact click) and require header verification
    const opened = await this.#read.openChat(input.chatRef);
    if (opened.status !== 'OPENED') return notSent(opened.status === 'STALE_CHAT' ? 'STALE_CHAT' : 'CHAT_NOT_OPENED');
    if (opened.verification !== 'VERIFIED') return notSent('CONVERSATION_UNVERIFIED');
    const targetId = this.#read.activeTargetId();
    if (!targetId) return notSent('STALE_CHAT');

    // 3. composer bound to THIS conversation title, empty; baseline of the conversation
    const snap = await this.#bridge.getUiSnapshot(targetId);
    if (snap.status !== 'OK') return notSent('COMPOSER_NOT_FOUND');
    const bridgeNodes = simpleFromSnapshot(snap.snapshot.elements);
    const composer = analyzeComposer(bridgeNodes, input.recipientTitle);
    if (!composer.ok) return notSent(composer.reason);
    const editId = snap.snapshot.elements[composer.edit].elementId;
    const emptySlotNames = composer.trailingButtons.map((i) => bridgeNodes[i].name);

    const before = await this.#reader.readTree();
    if (before.status !== 'OK') return notSent('READER_FAILED');
    const rawComposer = analyzeComposer(simpleFromUia(before.nodes), input.recipientTitle);
    if (!rawComposer.ok) return notSent(rawComposer.reason);
    if (rawComposer.text.trim() !== '') return notSent('COMPOSER_NOT_EMPTY'); // never overwrite the owner's draft
    const baseline = countExact(before.nodes, input.text);
    if (signal.aborted) return notSent('ABORTED');

    // 4. type (preparation only): keyboard path into that exact Edit, foreground proven by the bridge
    const typed = await this.#bridge.typeIntoUiElementByKeyboard(targetId, editId, input.text);
    if (typed.status !== 'TYPED') return notSent(typed.status === 'NOT_FOREGROUND' ? 'NOT_FOREGROUND' : 'TYPE_FAILED', typed.status === 'FAILED');
    await this.#sleep(this.#settleMs);

    // 5. read back: the composer of this conversation must hold EXACTLY the approved text
    const typedTree = await this.#reader.readTree();
    if (typedTree.status !== 'OK') return notSent('READER_FAILED', true);
    const check = analyzeComposer(simpleFromUia(typedTree.nodes), input.recipientTitle);
    if (!check.ok) return notSent(check.reason, true);
    if (!sameText(check.text, input.text)) return notSent('COMPOSER_TEXT_MISMATCH', true);

    // 6. revalidate chat + composer on a fresh bridge snapshot and prove the send button
    const snap2 = await this.#bridge.getUiSnapshot(targetId);
    if (snap2.status !== 'OK') return notSent('SEND_BUTTON_NOT_FOUND', true);
    if (!conversationShowsTitle(snap2.snapshot.elements, input.recipientTitle)) return notSent('CONVERSATION_UNVERIFIED', true);
    const nodes2 = simpleFromSnapshot(snap2.snapshot.elements);
    const composer2 = analyzeComposer(nodes2, input.recipientTitle);
    if (!composer2.ok) return notSent(composer2.reason, true);
    const decision = decideSendButton(nodes2, composer2, emptySlotNames);
    if (!decision.ok) return notSent(decision.reason, true);
    if (signal.aborted) return notSent('ABORTED', true);

    // 7. SEND — exactly one click, no retry, whatever happens next
    const click = await this.#bridge.clickUiElement(targetId, snap2.snapshot.elements[decision.button].elementId);
    const dispatched = click.status === 'CLICKED' || click.status === 'FAILED';
    if (!dispatched) return notSent('SEND_REFUSED', true); // refused by the bridge before any backend call

    // 8. bounded read-only verification; failure never permits another send
    for (let attempt = 0; attempt < this.#verifyAttempts; attempt += 1) {
      await this.#sleep(this.#verifyIntervalMs);
      const after = await this.#reader.readTree();
      if (after.status !== 'OK') continue;
      if (countExact(after.nodes, input.text) === baseline + 1) return { status: 'SENT_VERIFIED' };
    }
    return click.status === 'CLICKED' ? { status: 'SENT_UNVERIFIED' } : { status: 'SEND_UNCERTAIN' };
  }

  #done(result: WhatsAppSendResult): WhatsAppSendResult {
    this.#log(`[WHATSAPP] send status=${result.status}${result.status === 'NOT_SENT' ? ` reason=${result.reason} draftMayRemain=${result.draftMayRemain}` : ''}`);
    return result;
  }
}

/** Messages in the visible conversation whose text is exactly `text`. */
function countExact(nodes: Parameters<typeof parseConversation>[0], text: string): number {
  const parsed = parseConversation(nodes);
  return parsed ? parsed.rows.filter((row) => row.kind === 'text' && sameText(row.text, text)).length : 0;
}

/**
 * The Action Engine skill. EXTERNAL_WRITE + requiresConfirmation: the router opens a confirmation
 * bound to this action id and the fingerprint of {chatRef, recipientTitle, text}; any change to the
 * recipient or text is a different fingerprint and cannot use that approval.
 */
export class WhatsAppSendTextSkill implements ArvexSkill<WhatsAppSendInput, { status: WhatsAppSendResult['status'] }> {
  readonly id = asSkillId(WHATSAPP_SEND_SKILL_ID);
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'EXTERNAL_WRITE';
  readonly capabilities = ['whatsapp.send_text'] as const;
  readonly requiresConfirmation = true;
  readonly confirmationStrength = 'STANDARD' as const;
  readonly timeoutMs = 60_000;
  readonly #service: WhatsAppWriteService;

  constructor(service: WhatsAppWriteService) {
    this.#service = service;
  }

  validate(input: unknown): ValidationResult<WhatsAppSendInput> {
    return validateSendInput(input);
  }

  /** Display data for the human (never written into receipts). */
  async preview(input: WhatsAppSendInput): Promise<ActionPreview> {
    return {
      summary: 'WhatsApp mesajı gönderilsin mi?',
      details: ['WhatsApp', `Alıcı: ${input.recipientTitle}`, `Mesaj: ${input.text}`],
      risk: this.risk,
    };
  }

  async execute(input: WhatsAppSendInput, context: SkillContext): Promise<ActionResult<{ status: WhatsAppSendResult['status'] }>> {
    const result = await this.#service.send(input, String(context.actionId), context.signal);
    const output = { status: result.status };
    if (result.status === 'SENT_VERIFIED' || result.status === 'SENT_UNVERIFIED') return { status: 'SUCCEEDED', output };
    return { status: 'FAILED', errorCode: 'SKILL_FAILED', output };
  }

  /** Metadata-only outcome of an executed action (receipts deliberately carry no skill output). */
  resultFor(actionId: string): WhatsAppSendResult | null {
    return this.#service.resultFor(actionId);
  }
}

/**
 * The only constructor of the write path. The service stays private to the skill, so nothing can
 * send without going through the Action Engine.
 */
export function createWhatsAppSendSkill(deps: {
  readService: WhatsAppReadService;
  bridge: WhatsAppWriteBridgePort;
  reader: WhatsAppConversationReader;
  options?: WhatsAppWriteOptions;
}): WhatsAppSendTextSkill {
  return new WhatsAppSendTextSkill(new WhatsAppWriteService(deps.readService, deps.bridge, deps.reader, deps.options));
}

export type ResolveForSendResult =
  | { status: 'RESOLVED'; input: WhatsAppSendInput }
  | { status: 'NOT_FOUND' }
  | { status: 'AMBIGUOUS'; candidates: number }
  | { status: 'REJECTED'; code: 'INVALID_INPUT' }
  | { status: 'UNAVAILABLE'; detail: string };

/**
 * Recipient resolution for a send proposal: exact (case-insensitive) visible chat title via the
 * read service. 0 => NOT_FOUND, >1 => AMBIGUOUS, never the first match. The result is the input of
 * a PROPOSAL only; nothing is sent here.
 */
export async function resolveSendInput(readService: WhatsAppReadService, recipientName: string, text: string): Promise<ResolveForSendResult> {
  if (!parseMessageText(text).ok) return { status: 'REJECTED', code: 'INVALID_INPUT' };
  const resolved = await readService.resolveChatByName(recipientName);
  switch (resolved.status) {
    case 'RESOLVED': {
      const validated = validateSendInput({ chatRef: resolved.chat.chatRef, recipientTitle: resolved.chat.title, text });
      return validated.ok ? { status: 'RESOLVED', input: validated.value } : { status: 'REJECTED', code: 'INVALID_INPUT' };
    }
    case 'NOT_FOUND':
      return { status: 'NOT_FOUND' };
    case 'AMBIGUOUS':
      return { status: 'AMBIGUOUS', candidates: resolved.candidates };
    case 'REJECTED':
      return { status: 'REJECTED', code: 'INVALID_INPUT' };
    default:
      return { status: 'UNAVAILABLE', detail: resolved.status };
  }
}
