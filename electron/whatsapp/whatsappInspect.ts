import type { SafeUiElement } from '../windowsBridge';
import { CHAT_LIST_LABELS, MESSAGE_LIST_LABELS, findChatGrid, normalizeForCompare, parseChatRows, parseMessageRows, splitTimeToken } from './whatsappModel';

/**
 * Sanitized STRUCTURAL summary of a WhatsApp accessibility tree, for the dev-only inspect probe.
 *
 * Privacy contract: the output contains roles, counts, depths, lengths and character-class MASKS
 * only. The only literal strings ever printed are generic UI labels from a fixed allowlist
 * (below). Contact names, phone numbers and message text can never appear.
 */

export const GENERIC_LABELS: readonly string[] = [
  ...CHAT_LIST_LABELS,
  ...MESSAGE_LIST_LABELS,
  'WhatsApp', 'Tümü', 'All', 'Okunmamış', 'Unread', 'Favoriler', 'Favorites', 'Gruplar', 'Groups',
  'Ara', 'Search', 'Sohbetler', 'Chats', 'Aramalar', 'Calls', 'Durum', 'Status', 'Ayarlar', 'Settings',
];

/** Letters -> a, digits -> 9, whitespace -> _, ASCII punctuation kept, anything else -> x. Runs collapse. */
export function maskText(value: string): string {
  return value
    .replace(/[A-Za-zÇĞİÖŞÜçğıöşü]+/g, 'a')
    .replace(/\d+/g, '9')
    .replace(/\s+/g, '_')
    .replace(/[^a9_,.:;!?()\-/@#*+&"'%=[\]]/g, 'x')
    .replace(/a(_a)+/g, 'A_')
    .replace(/x+/g, 'x');
}

export interface InspectSummary {
  elementCount: number;
  truncated: boolean;
  roles: Record<string, number>;
  maxDepth: number;
  chatList: {
    visible: boolean;
    rows: number;
    rowsWithTime: number;
    rowsWithTitleParsed: number;
    rowShapes: Array<{ shape: string; count: number }>;
  };
  messageArea: {
    recognized: boolean;
    rows: number;
    /** Named elements outside the chat list, as role + mask patterns: the discovery aid for the message area. */
    outsideChatListPatterns: Array<{ pattern: string; count: number }>;
  };
  labelsPresent: string[];
  composerLikeEditPresent: boolean;
}

function subtreeEnd(elements: SafeUiElement[], index: number): number {
  let end = index + 1;
  while (end < elements.length && elements[end].depth > elements[index].depth) end += 1;
  return end;
}

export function summarizeTree(elements: SafeUiElement[], truncated: boolean): InspectSummary {
  const roles: Record<string, number> = {};
  for (const el of elements) roles[el.role] = (roles[el.role] ?? 0) + 1;

  const chatGrid = findChatGrid(elements);
  const rows = chatGrid ? parseChatRows(elements, chatGrid) : [];
  const shapes = new Map<string, number>();
  for (const row of rows) {
    const index = elements.indexOf(row.element);
    const end = subtreeEnd(elements, index);
    const kids = elements.slice(index + 1, end).map((el) => el.role);
    const shape = `${row.element.role}(name mask=${maskText(row.element.name).slice(0, 40)}) > ${collapse(kids)}`;
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
  }

  const outside = new Map<string, number>();
  elements.forEach((el, index) => {
    if (chatGrid && index >= chatGrid.index && index < chatGrid.end) return;
    if (!el.name) return;
    const literal = GENERIC_LABELS.find((label) => normalizeForCompare(label) === normalizeForCompare(el.name));
    const pattern = `${el.role} ${literal ? `"${literal}"` : maskText(el.name).slice(0, 40)}${el.value ? ' [value]' : ''}`;
    outside.set(pattern, (outside.get(pattern) ?? 0) + 1);
  });

  const labelsPresent = GENERIC_LABELS.filter((label) => elements.some((el) => normalizeForCompare(el.name) === normalizeForCompare(label)));
  const messageRows = parseMessageRows(elements);

  return {
    elementCount: elements.length,
    truncated,
    roles,
    maxDepth: elements.reduce((max, el) => Math.max(max, el.depth), 0),
    chatList: {
      visible: chatGrid !== null,
      rows: rows.length,
      rowsWithTime: rows.filter((row) => row.timeText !== null).length,
      rowsWithTitleParsed: rows.filter((row) => row.title && splitTimeToken(row.element.name).text !== row.title).length,
      rowShapes: [...shapes].map(([shape, count]) => ({ shape, count })).sort((a, b) => b.count - a.count).slice(0, 6),
    },
    messageArea: {
      recognized: messageRows !== null,
      rows: messageRows?.length ?? 0,
      outsideChatListPatterns: [...outside].map(([pattern, count]) => ({ pattern, count })).sort((a, b) => b.count - a.count).slice(0, 16),
    },
    labelsPresent: [...new Set(labelsPresent)],
    composerLikeEditPresent: elements.some((el) => el.role === 'Edit'),
  };
}

function collapse(roles: string[]): string {
  const out: string[] = [];
  for (const role of roles) {
    const last = out[out.length - 1];
    if (last && last.split(' x')[0] === role) out[out.length - 1] = `${role} x${(Number(last.split(' x')[1] ?? 1) || 1) + 1}`;
    else out.push(role);
  }
  return out.slice(0, 14).join(' > ');
}

/** Renders the summary as printable lines. Pure: everything comes from `summary`. */
export function formatSummary(summary: InspectSummary): string[] {
  const lines = [
    `elements=${summary.elementCount} truncated=${summary.truncated} deepest=${summary.maxDepth}`,
    `roles: ${Object.entries(summary.roles).sort((a, b) => b[1] - a[1]).map(([role, n]) => `${role}=${n}`).join(' ')}`,
    `chat list: visible=${summary.chatList.visible} rows=${summary.chatList.rows} rowsWithTime=${summary.chatList.rowsWithTime} titleDerived=${summary.chatList.rowsWithTitleParsed}`,
  ];
  for (const shape of summary.chatList.rowShapes) lines.push(`  row shape x${shape.count}: ${shape.shape}`);
  lines.push(`message area: recognized=${summary.messageArea.recognized} rows=${summary.messageArea.rows}`);
  lines.push('named elements OUTSIDE the chat list (role + mask, count):');
  for (const item of summary.messageArea.outsideChatListPatterns) lines.push(`  x${item.count}  ${item.pattern}`);
  lines.push(`generic labels present: ${summary.labelsPresent.length ? summary.labelsPresent.join(', ') : '(none)'}`);
  lines.push(`edit control present (search/composer): ${summary.composerLikeEditPresent}`);
  return lines;
}
