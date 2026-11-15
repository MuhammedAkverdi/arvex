import { cleanText, MAX_MESSAGE_TEXT_CHARS } from './whatsappModel';
import type { UiaNode } from './whatsappUiaTree';

/**
 * Pure parsing of the RAW UIA tree of WhatsApp Desktop (see whatsappUiaTree.ts). No I/O, no logging.
 *
 * GROUNDING (observed 2026-09-21 on the real app, Store package 5319275A.WhatsAppDesktop, WebView2,
 * Turkish UI, structure only — masks/lengths/paths, no content):
 *  - the conversation rows are the outermost `DataItem`s (raw depth ~22);
 *  - every row sits in its own wrapper Group; the wrappers share one container Group;
 *  - inside a row, the bubble's children are [sender Button][sender phone, same line][quote Button]
 *    [body Group][time Group]; the time token (e.g. "12:34") is the last time-only named Text;
 *  - INCOMING bubbles: the time Text is outside any Button;
 *  - OUTGOING bubbles (observed in an all-outgoing self chat): the time Text sits inside a time/status
 *    Button whose own name STARTS WITH that time (time + delivery state + status Image); that Button
 *    is the anchor whose position in the bubble separates the body from the time;
 *  - document/file cards: the bubble with the time is itself nested inside a card Button; such rows
 *    are media and their card texts (file name, size) are NOT reported as a message body;
 *  - sender headers (group chats), quoted replies and the per-row context button are `Button`
 *    subtrees and are excluded;
 *  - rows without a time token are separators (date / unread) or media without caption;
 *  - the chat list (wide layout) lives under a `DataGrid` and is excluded.
 * Direction is NOT proven by the tree; `side` is only which row edge the bubble hugs.
 */

const TIME_ONLY = /^\d{1,2}[:.]\d{2}(?:\s?[AaPp]\.?\s?[Mm]\.?)?$/;
const EXCLUDED_ANCESTORS: ReadonlySet<string> = new Set(['DataGrid', 'Tab', 'TabItem', 'List']);

export type RowSide = 'left' | 'right' | 'unknown';

export interface ConversationRow {
  /** Position among the container's DataItem rows (0-based, tree order = top to bottom). */
  position: number;
  /** Message body text (bounded). PRIVATE user content. Empty when the row has no body text. */
  text: string;
  timestampText: string | null;
  kind: 'text' | 'media' | 'system' | 'unknown';
  side: RowSide;
}

export interface ParsedConversation {
  rows: ConversationRow[];
  /** DataItem rows in the container (including rows that yielded nothing). */
  rowCount: number;
  containerDepth: number;
}

function childrenIndex(nodes: UiaNode[]): number[][] {
  const kids: number[][] = nodes.map(() => []);
  nodes.forEach((n, i) => {
    if (n.parent >= 0) kids[n.parent].push(i);
  });
  return kids;
}

function hasAncestor(nodes: UiaNode[], i: number, roles: ReadonlySet<string>, stopAt = -1): boolean {
  for (let p = nodes[i].parent; p >= 0 && p !== stopAt; p = nodes[p].parent) if (roles.has(nodes[p].role)) return true;
  return false;
}

function subtree(kids: number[][], start: number): number[] {
  const out: number[] = [];
  const stack = [...kids[start]].reverse();
  while (stack.length) {
    const i = stack.pop() as number;
    out.push(i);
    for (let k = kids[i].length - 1; k >= 0; k -= 1) stack.push(kids[i][k]);
  }
  return out;
}

const BUTTON: ReadonlySet<string> = new Set(['Button']);

/**
 * Body text of the bubble that holds the time token. Observed bubble children, in order:
 * [sender header Button][sender phone Group, same line][quote Button][body Group][time Group][...].
 * Body = the named Text descendants (outside Buttons) of the non-Button children BEFORE the time,
 * skipping any child that sits on the same line as a preceding Button (the sender header line).
 */
function bubbleBody(nodes: UiaNode[], kids: number[][], anchor: number): { parts: string[]; bubble: number } {
  const anchorParent = nodes[anchor].parent;
  const bubble = kids[anchorParent].length > 1 ? anchorParent : nodes[anchorParent].parent;
  if (bubble < 0) return { parts: [], bubble };
  let timeChild = anchor;
  while (nodes[timeChild].parent !== bubble) timeChild = nodes[timeChild].parent;
  const siblings = kids[bubble];
  const before = siblings.slice(0, siblings.indexOf(timeChild));
  const parts: string[] = [];
  before.forEach((child, k) => {
    const node = nodes[child];
    if (node.role === 'Button') return;
    const rect = node.rect;
    const onHeaderLine = rect !== null && before.slice(0, k).some((b) => {
      const br = nodes[b].rect;
      const centre = rect.y + rect.h / 2;
      return nodes[b].role === 'Button' && br !== null && centre >= br.y && centre <= br.y + br.h;
    });
    if (onHeaderLine) return;
    const texts = node.role === 'Text' ? [child] : subtree(kids, child).filter((i) => nodes[i].role === 'Text' && !hasAncestor(nodes, i, BUTTON, child));
    for (const i of texts) if (nodes[i].name.trim() !== '') parts.push(nodes[i].name);
  });
  return { parts, bubble };
}

/**
 * Is `textIdx` the row's time token? It must be a time-only Text that is either outside every Button
 * of the row (incoming) or inside a time/status Button whose own name starts with that time and whose
 * first named Text it is (outgoing). Returns the time Text and the anchor (the Text or that Button).
 */
function timeAnchor(nodes: UiaNode[], textIdx: number, rowIndex: number): { text: number; anchor: number } | null {
  const value = nodes[textIdx].name.trim();
  if (!TIME_ONLY.test(value)) return null;
  let button = -1;
  for (let p = nodes[textIdx].parent; p >= 0 && p !== rowIndex; p = nodes[p].parent) {
    if (nodes[p].role === 'Button') {
      button = p;
      break;
    }
  }
  if (button < 0) return { text: textIdx, anchor: textIdx };
  if (!nodes[button].name.trim().startsWith(value)) return null;
  // the time must be the first named Text of that Button, and the Button must not be nested in another
  // Button between it and the bubble level (quotes/cards are handled by the caller)
  for (let i = button + 1; i < textIdx; i += 1) if (nodes[i].role === 'Text' && nodes[i].name.trim() !== '' && isInside(nodes, i, button)) return null;
  return { text: textIdx, anchor: button };
}

function isInside(nodes: UiaNode[], i: number, ancestor: number): boolean {
  for (let p = nodes[i].parent; p >= 0; p = nodes[p].parent) if (p === ancestor) return true;
  return false;
}

/** Lowest common ancestor of `members` (a single member => its parent). */
function lowestCommonAncestor(nodes: UiaNode[], members: number[]): number {
  const chains = members.map((i) => {
    const chain: number[] = [];
    for (let p = nodes[i].parent; p >= 0; p = nodes[p].parent) chain.unshift(p);
    return chain;
  });
  let common = -1;
  for (let depth = 0; ; depth += 1) {
    const candidate = chains[0][depth];
    if (candidate === undefined || !chains.every((chain) => chain[depth] === candidate)) break;
    common = candidate;
  }
  return common;
}

/**
 * Finds the conversation rows: the OUTERMOST DataItems outside the chat list / navigation, in tree
 * order. Observed in the raw view: every row sits in its own wrapper Group, and the wrappers are
 * children of one container Group (their lowest common ancestor). Returns null when there is no
 * row, or when no row carries a time token (not provably a conversation).
 */
export function parseConversation(nodes: UiaNode[]): ParsedConversation | null {
  const kids = childrenIndex(nodes);
  const DATA_ITEM: ReadonlySet<string> = new Set(['DataItem']);
  const rowIndexes = nodes
    .map((n, i) => (n.role === 'DataItem' && n.parent >= 0 && !hasAncestor(nodes, i, EXCLUDED_ANCESTORS) && !hasAncestor(nodes, i, DATA_ITEM) ? i : -1))
    .filter((i) => i >= 0);
  if (rowIndexes.length === 0) return null;
  const container = lowestCommonAncestor(nodes, rowIndexes);
  if (container < 0) return null;

  const rows: ConversationRow[] = [];
  rowIndexes.forEach((rowIndex, position) => {
    const all = subtree(kids, rowIndex);
    const named = all.filter((i) => nodes[i].role === 'Text' && nodes[i].name.trim() !== '');
    const hasImage = all.some((i) => nodes[i].role === 'Image');
    let time: { text: number; anchor: number } | null = null;
    for (let k = named.length - 1; k >= 0 && time === null; k -= 1) time = timeAnchor(nodes, named[k], rowIndex);
    if (time === null) {
      const texts = named.filter((i) => !hasAncestor(nodes, i, BUTTON, rowIndex));
      if (texts.length === 0) return; // unnamed separator or caption-less media without time
      rows.push({ position, text: cleanText(texts.map((i) => nodes[i].name).join(' '), MAX_MESSAGE_TEXT_CHARS), timestampText: null, kind: 'system', side: 'unknown' });
      return;
    }
    const timeIdx = time.text;
    const { parts, bubble } = bubbleBody(nodes, kids, time.anchor);
    // a bubble nested inside a Button (below the row) is a document/file card: no body text
    const card = bubble >= 0 && hasAncestor(nodes, bubble, BUTTON, rowIndex);
    const text = card ? '' : cleanText(parts.join(' '), MAX_MESSAGE_TEXT_CHARS);
    // layout side of the bubble: which row edge it hugs (NOT a proven direction)
    const row = nodes[rowIndex].rect;
    const box = bubble >= 0 ? nodes[bubble].rect : null;
    let side: RowSide = 'unknown';
    if (row && box && row.w > 0 && box.w < row.w) {
      const leftGap = box.x - row.x;
      const rightGap = row.x + row.w - (box.x + box.w);
      side = Math.abs(leftGap - rightGap) < 8 ? 'unknown' : leftGap < rightGap ? 'left' : 'right';
    }
    rows.push({ position, text, timestampText: nodes[timeIdx].name.trim(), kind: card ? 'media' : text ? 'text' : hasImage ? 'media' : 'unknown', side });
  });
  if (!rows.some((r) => r.timestampText !== null)) return null;
  return { rows, rowCount: rowIndexes.length, containerDepth: nodes[container].depth };
}
