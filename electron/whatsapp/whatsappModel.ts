import type { SafeUiElement } from '../windowsBridge';

/**
 * Pure parsing of the WhatsApp Desktop accessibility tree (as exposed by the Windows bridge's
 * content view). No I/O, no logging.
 *
 * GROUNDING. Observed on the real WhatsApp Desktop (Store package 5319275A.WhatsAppDesktop,
 * WebView2, Turkish UI): the chat list is a `DataGrid` labelled "Sohbet listesi" whose direct
 * children are `DataItem` rows; each row has an aggregated accessible name and nested
 * DataItem/Group children (one of which carries the title and a time token).
 * MESSAGES ARE NOT PARSED HERE IN PRODUCTION: the bridge snapshot is depth-capped and cuts message
 * text off. Production message reading is whatsappUiaTree.ts + whatsappUiaModel.ts (direct raw UIA).
 * `parseMessageRows` below is DEV-ONLY (inspect summary diagnostics) and is not used by the service.
 */

export const CHAT_LIST_LABELS: readonly string[] = ['Sohbet listesi', 'Chat list'];
/** UNVERIFIED candidates: no message area has been observed yet. Harmless if wrong (=> not recognized). */
export const MESSAGE_LIST_LABELS: readonly string[] = ['Mesaj listesi', 'Message list', 'Mesajlar', 'Messages'];

export const MAX_TITLE_CHARS = 120;
export const MAX_MESSAGE_TEXT_CHARS = 2_000;

const TIME_TOKEN = /(\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b|\b(?:Bugün|Dün|Today|Yesterday)\b)\s*$/i;
// eslint-disable-next-line no-control-regex
const INVISIBLE_MARKS = /[‎‏‪-‮⁦-⁩\u0000-\u001f]/g;

/** Strips bidi/invisible marks and collapses whitespace. Output stays private user content. */
export function cleanText(value: string | undefined, max: number): string {
  if (!value) return '';
  const cleaned = value.replace(INVISIBLE_MARKS, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

export function normalizeForCompare(value: string): string {
  return value.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
}

/** Splits a trailing time/date token off a label. */
export function splitTimeToken(label: string): { text: string; timeText: string | null } {
  const match = TIME_TOKEN.exec(label);
  if (!match) return { text: label, timeText: null };
  const text = label.slice(0, match.index).replace(/[\s,;·|-]+$/u, '').trim();
  return { text, timeText: match[1] };
}

// ------------------------------------------------------------------ tree helpers

/** Index of the last element (exclusive) of the subtree rooted at `index` in a depth-ordered flat list. */
function subtreeEnd(elements: SafeUiElement[], index: number): number {
  const depth = elements[index].depth;
  let end = index + 1;
  while (end < elements.length && elements[end].depth > depth) end += 1;
  return end;
}

export interface ChatGrid {
  index: number;
  grid: SafeUiElement;
  end: number;
}

export function findChatGrid(elements: SafeUiElement[]): ChatGrid | null {
  const labels = CHAT_LIST_LABELS.map(normalizeForCompare);
  const index = elements.findIndex((el) => el.role === 'DataGrid' && labels.includes(normalizeForCompare(el.name)));
  return index < 0 ? null : { index, grid: elements[index], end: subtreeEnd(elements, index) };
}

export interface ParsedChatRow {
  element: SafeUiElement;
  title: string;
  timeText: string | null;
}

/**
 * Visible chat rows: the DataGrid's direct DataItem children that carry a name. The title is the
 * first nested DataItem whose label ends in a time token (minus that token), else the row label.
 * Titles are display metadata only.
 */
export function parseChatRows(elements: SafeUiElement[], chatGrid: ChatGrid): ParsedChatRow[] {
  const rows: ParsedChatRow[] = [];
  for (let i = chatGrid.index + 1; i < chatGrid.end; i += 1) {
    const row = elements[i];
    if (row.parentElementId !== chatGrid.grid.elementId || row.role !== 'DataItem' || !row.name) continue;
    const end = subtreeEnd(elements, i);
    let title = '';
    let timeText: string | null = null;
    const rowLabel = cleanText(row.name, 400);
    for (let j = i + 1; j < end; j += 1) {
      const inner = elements[j];
      if (inner.role !== 'DataItem' || !inner.name) continue;
      // Observed: the row's first nested DataItem repeats the row's own aggregated label; skip it.
      if (cleanText(inner.name, 400) === rowLabel) continue;
      const split = splitTimeToken(cleanText(inner.name, 400));
      if (split.timeText !== null && split.text) {
        title = split.text;
        timeText = split.timeText;
        break;
      }
    }
    if (!title) {
      const split = splitTimeToken(cleanText(row.name, 400));
      title = split.text || cleanText(row.name, MAX_TITLE_CHARS);
      timeText = split.timeText;
    }
    rows.push({ element: row, title: cleanText(title, MAX_TITLE_CHARS), timeText });
  }
  return rows;
}

// ------------------------------------------------------------------ conversation

export interface ParsedMessageRow {
  element: SafeUiElement;
  text: string | undefined;
  timestampText: string | null;
}

/**
 * DEV-ONLY diagnostic (not used by WhatsAppReadService).
 * Recognizes the message area ONLY by a known generic container label, and takes its direct named
 * children as message rows, in tree order. Anything else is "not recognized": no guessing.
 */
export function parseMessageRows(elements: SafeUiElement[]): ParsedMessageRow[] | null {
  const labels = MESSAGE_LIST_LABELS.map(normalizeForCompare);
  const index = elements.findIndex(
    (el) => ['List', 'DataGrid', 'Table', 'Group', 'Document'].includes(el.role) && labels.includes(normalizeForCompare(el.name)),
  );
  if (index < 0) return null;
  const container = elements[index];
  const end = subtreeEnd(elements, index);
  const rows: ParsedMessageRow[] = [];
  for (let i = index + 1; i < end; i += 1) {
    const row = elements[i];
    if (row.parentElementId !== container.elementId) continue;
    const label = cleanText(row.name, MAX_MESSAGE_TEXT_CHARS);
    if (!label) continue;
    rows.push({ element: row, text: label, timestampText: splitTimeToken(label).timeText });
  }
  return rows;
}

/**
 * Is the conversation for `title` on screen? Looks for the title outside the chat grid, i.e. in a
 * conversation header. Returns false when it cannot be proven (short or empty titles never verify).
 */
export function conversationShowsTitle(elements: SafeUiElement[], title: string): boolean {
  const wanted = normalizeForCompare(title);
  if (wanted.length < 2) return false;
  const chatGrid = findChatGrid(elements);
  return elements.some((el, index) => {
    if (chatGrid && index >= chatGrid.index && index < chatGrid.end) return false;
    if (!['Text', 'Button', 'Group', 'DataItem', 'Document'].includes(el.role) || !el.name) return false;
    return normalizeForCompare(cleanText(el.name, 400)).includes(wanted);
  });
}
