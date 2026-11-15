import type { SafeUiElement } from '../windowsBridge';
import { GENERIC_LABELS, maskText } from './whatsappInspect';
import { findChatGrid, normalizeForCompare } from './whatsappModel';

/**
 * v0.5.2 message-area DISCOVERY (dev diagnostics only). Pure functions over a bridge snapshot.
 *
 * THIS IS NOT PRODUCTION PARSING. Nothing here is used by WhatsAppReadService. It only answers
 * structural questions about the conversation view so the profile can later be written from evidence.
 *
 * Privacy contract: the output contains roles, depths, counts, structural paths/shapes, normalized
 * layout ratios, length numbers, booleans and character-class MASKS only. Names, values, text,
 * timestamps, URLs and phone numbers are never emitted. The only literal strings are generic
 * WhatsApp UI labels from the fixed allowlist. Edit values are never read (only "has a value").
 */

export type Layout = Readonly<Record<string, { x: number; y: number }>>;

/** The ONLY hard-coded facts: the owner-provided chat-list snapshot (roles only). */
export const OWNER_CHAT_LIST_REFERENCE: { elements: number; roles: Readonly<Record<string, number>> } = {
  elements: 166,
  roles: { DataItem: 77, Group: 54, Button: 13, Pane: 9, TabItem: 6, Text: 3, Document: 1, Edit: 1, Tab: 1, DataGrid: 1 },
};

const TIME_LIKE = /\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b|\b(?:Bugün|Dün|Today|Yesterday)\b/i;
const CHROME_ROLES: ReadonlySet<string> = new Set(['Tab', 'TabItem', 'StatusBar']);
const MAX_CANDIDATES_LISTED = 40;
export const SHAPE_DEPTH = 4;

export interface CandidateSignature {
  number: number;
  outermost: boolean;
  depth: number;
  parentRole: string;
  ancestorPath: string;
  children: number;
  descendantRoles: Record<string, number>;
  shape: string;
  nameMask: string;
  nameLength: number;
  timeLike: boolean;
  layout: { x: number; y: number } | null;
  siblingIndex: number;
  siblingCount: number;
}

export interface ShapeGroup {
  shape: string;
  count: number;
  outermost: number;
  parentRoles: string[];
  distinctParents: number;
  depthMin: number;
  depthMax: number;
  avgY: number | null;
  avgX: number | null;
  timeLike: number;
  nameLength: { min: number; max: number; avg: number };
  descendantPresence: { Text: number; Image: number; Hyperlink: number };
  orderedByY: boolean | null;
}

export interface AncestorReport {
  role: string;
  depth: number;
  children: number;
  descendantRoles: Record<string, number>;
  layout: { x: number; y: number } | null;
  ancestorPath: string;
  /** Generic allowlisted label, or null. Any other accessible name is never printed. */
  label: string | null;
  nameMask: string;
}

export interface EditReport {
  name: string; // candidate_edit_N (never "composer" until proven)
  depth: number;
  ancestorPath: string;
  enabled: boolean | null;
  hasValue: boolean;
  layout: { x: number; y: number } | null;
  nearBottom: boolean | null;
  insideCommonAncestor: boolean | null;
  sharedAncestorWithCommonAncestor: { role: string; depth: number } | null;
  belowCandidates: boolean | null;
}

export interface DifferentialRow {
  role: string;
  conversation: number;
  chatList: number;
  delta: number;
  onlyInConversation: boolean;
}

export interface ConversationDiagnostics {
  view: { elements: number; truncated: boolean; chatListVisible: boolean; roles: Record<string, number>; layoutAvailable: boolean };
  dataItems: { total: number; outsideChrome: number; excludedAsChrome: number };
  candidates: CandidateSignature[];
  candidatesTruncatedInListing: boolean;
  groups: ShapeGroup[];
  dominant: { shape: string; count: number; share: number } | null;
  commonAncestor: AncestorReport | null;
  edits: EditReport[];
  heuristics: {
    sameParent: boolean | null;
    contiguousStack: boolean | null;
    orderedByY: boolean | null;
    middleLowerRegion: boolean | null;
    timeLikeShare: number | null;
    rowsAboveNearestBottomEdit: number | null;
    rowSpacing: { min: number; median: number; max: number } | null;
    descendantPresence: { Text: number; Image: number; Hyperlink: number } | null;
  };
  differential: { rows: DifferentialRow[]; conversationOnly: string[] };
  conclusion: { status: 'CANDIDATE_SUPPORTED' | 'INCONCLUSIVE' | 'NO_CANDIDATES'; evidence: string[]; against: string[] };
}

// ------------------------------------------------------------------ helpers

export interface Index {
  elements: SafeUiElement[];
  byId: Map<string, number>;
  children: Map<string, number[]>;
}

export function buildIndex(elements: SafeUiElement[]): Index {
  const byId = new Map<string, number>();
  const children = new Map<string, number[]>();
  elements.forEach((el, i) => {
    byId.set(el.elementId, i);
    if (el.parentElementId) {
      const list = children.get(el.parentElementId) ?? [];
      list.push(i);
      children.set(el.parentElementId, list);
    }
  });
  return { elements, byId, children };
}

export function subtreeIndexes(ix: Index, start: number): number[] {
  const out: number[] = [];
  const stack = [...(ix.children.get(ix.elements[start].elementId) ?? [])].reverse();
  while (stack.length) {
    const i = stack.pop() as number;
    out.push(i);
    const kids = ix.children.get(ix.elements[i].elementId) ?? [];
    for (let k = kids.length - 1; k >= 0; k -= 1) stack.push(kids[k]);
  }
  return out;
}

function descendantRoles(ix: Index, start: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of subtreeIndexes(ix, start)) out[ix.elements[i].role] = (out[ix.elements[i].role] ?? 0) + 1;
  return sortRecord(out);
}

function sortRecord(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

export function ancestorChain(ix: Index, start: number): number[] {
  const chain: number[] = [];
  for (let p = ix.elements[start].parentElementId; p; ) {
    const i = ix.byId.get(p);
    if (i === undefined) break;
    chain.unshift(i);
    p = ix.elements[i].parentElementId;
  }
  return chain;
}

export function compressPath(ix: Index, indexes: number[]): string {
  const out: string[] = [];
  for (const i of indexes) {
    const role = ix.elements[i].role;
    const last = out[out.length - 1];
    if (last && last.split(' x')[0] === role) out[out.length - 1] = `${role} x${(Number(last.split(' x')[1] ?? 1) || 1) + 1}`;
    else out.push(role);
  }
  return out.join(' > ');
}

/** Canonical subtree shape, e.g. `DataItem(Group(Text+Image))`. Deterministic; repeated children collapse to `*n`. */
export function shapeOf(ix: Index, i: number, depthLeft: number): string {
  const role = ix.elements[i].role;
  const kids = ix.children.get(ix.elements[i].elementId) ?? [];
  if (kids.length === 0) return role;
  if (depthLeft <= 0) return `${role}(…)`;
  const parts: string[] = [];
  for (const k of kids) {
    const s = shapeOf(ix, k, depthLeft - 1);
    const last = parts[parts.length - 1];
    const base = last?.replace(/\*\d+$/, '');
    if (last !== undefined && base === s) parts[parts.length - 1] = `${s}*${(Number(last.split('*')[1] ?? 1) || 1) + 1}`;
    else parts.push(s);
  }
  return `${role}(${parts.join('+')})`;
}

function labelOf(name: string): string | null {
  const key = normalizeForCompare(name);
  return GENERIC_LABELS.find((label) => normalizeForCompare(label) === key) ?? null;
}

const avg = (values: number[]): number | null => (values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100 : null);
const r2 = (v: number): number => Math.round(v * 100) / 100;

export function lowestCommonAncestor(elements: SafeUiElement[], memberIds: string[]): number | null {
  const ix = buildIndex(elements);
  const chains = memberIds.map((id) => ix.byId.get(id)).filter((i): i is number => i !== undefined).map((i) => ancestorChain(ix, i));
  if (chains.length === 0) return null;
  let common: number | null = null;
  for (let depth = 0; ; depth += 1) {
    const candidate = chains[0][depth];
    if (candidate === undefined || !chains.every((chain) => chain[depth] === candidate)) break;
    common = candidate;
  }
  return common;
}

/** Candidate DataItems (tree order): DataItems inside the chat list or navigation/chrome are excluded. */
export function candidateDataItems(ix: Index): { allDataItems: number[]; candidateIdx: number[] } {
  const elements = ix.elements;
  const chatGrid = findChatGrid(elements);
  const isChrome = (i: number): boolean => {
    if (CHROME_ROLES.has(elements[i].role)) return true;
    return ancestorChain(ix, i).some((a) => CHROME_ROLES.has(elements[a].role) || elements[a].role === 'DataGrid');
  };
  const allDataItems = elements.map((el, i) => (el.role === 'DataItem' ? i : -1)).filter((i) => i >= 0);
  const candidateIdx = allDataItems.filter((i) => !isChrome(i) && !(chatGrid && elements[i].elementId === chatGrid.grid.elementId));
  return { allDataItems, candidateIdx };
}

// ------------------------------------------------------------------ analysis

export function analyzeConversation(elements: SafeUiElement[], layout: Layout, truncated: boolean): ConversationDiagnostics {
  const ix = buildIndex(elements);
  const pos = (i: number): { x: number; y: number } | null => layout[elements[i].elementId] ?? null;
  const roles: Record<string, number> = {};
  for (const el of elements) roles[el.role] = (roles[el.role] ?? 0) + 1;
  const layoutAvailable = elements.some((el) => layout[el.elementId] !== undefined);
  const chatGrid = findChatGrid(elements);
  const { allDataItems, candidateIdx } = candidateDataItems(ix);

  const candidates: CandidateSignature[] = candidateIdx.map((i, n) => {
    const el = elements[i];
    const parentIndex = el.parentElementId ? ix.byId.get(el.parentElementId) : undefined;
    const siblings = el.parentElementId ? ix.children.get(el.parentElementId) ?? [] : [];
    const chain = ancestorChain(ix, i);
    return {
      number: n + 1,
      outermost: !chain.some((a) => elements[a].role === 'DataItem'),
      depth: el.depth,
      parentRole: parentIndex === undefined ? 'none' : elements[parentIndex].role,
      ancestorPath: compressPath(ix, chain),
      children: (ix.children.get(el.elementId) ?? []).length,
      descendantRoles: descendantRoles(ix, i),
      shape: shapeOf(ix, i, SHAPE_DEPTH),
      nameMask: maskText(el.name).slice(0, 48),
      nameLength: el.name.length,
      timeLike: TIME_LIKE.test(el.name),
      layout: pos(i),
      siblingIndex: siblings.indexOf(i) + 1,
      siblingCount: siblings.length,
    };
  });

  // group by structural shape (deterministic: count desc, then shape asc)
  const byShape = new Map<string, number[]>();
  candidates.forEach((c, k) => byShape.set(c.shape, [...(byShape.get(c.shape) ?? []), k]));
  const groups: ShapeGroup[] = [...byShape].map(([shape, members]) => {
    const list = members.map((k) => candidates[k]);
    const ys = list.map((c) => c.layout?.y).filter((v): v is number => v !== undefined);
    const xs = list.map((c) => c.layout?.x).filter((v): v is number => v !== undefined);
    const lengths = list.map((c) => c.nameLength);
    const presence = { Text: 0, Image: 0, Hyperlink: 0 };
    for (const c of list) for (const role of ['Text', 'Image', 'Hyperlink'] as const) if ((c.descendantRoles[role] ?? 0) > 0) presence[role] += 1;
    const ordered = ys.length === list.length && list.length > 1 ? ys.every((y, i) => i === 0 || y >= ys[i - 1]) : null;
    return {
      shape,
      count: list.length,
      outermost: list.filter((c) => c.outermost).length,
      parentRoles: [...new Set(list.map((c) => c.parentRole))].sort(),
      distinctParents: new Set(members.map((k) => elements[candidateIdx[k]].parentElementId)).size,
      depthMin: Math.min(...list.map((c) => c.depth)),
      depthMax: Math.max(...list.map((c) => c.depth)),
      avgY: avg(ys),
      avgX: avg(xs),
      timeLike: list.filter((c) => c.timeLike).length,
      nameLength: { min: Math.min(...lengths), max: Math.max(...lengths), avg: Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) },
      descendantPresence: presence,
      orderedByY: ordered,
    };
  }).sort((a, b) => b.count - a.count || a.shape.localeCompare(b.shape));

  const top = groups[0];
  const dominant = top ? { shape: top.shape, count: top.count, share: r2(top.count / candidates.length) } : null;
  const dominantMembers = top ? (byShape.get(top.shape) as number[]).map((k) => candidateIdx[k]) : [];

  // lowest common ancestor of the dominant repeated group
  const lcaIndex = dominantMembers.length ? lowestCommonAncestor(elements, dominantMembers.map((i) => elements[i].elementId)) : null;
  const commonAncestor: AncestorReport | null =
    lcaIndex === null
      ? null
      : {
          role: elements[lcaIndex].role,
          depth: elements[lcaIndex].depth,
          children: (ix.children.get(elements[lcaIndex].elementId) ?? []).length,
          descendantRoles: descendantRoles(ix, lcaIndex),
          layout: pos(lcaIndex),
          ancestorPath: compressPath(ix, ancestorChain(ix, lcaIndex)),
          label: labelOf(elements[lcaIndex].name),
          nameMask: labelOf(elements[lcaIndex].name) ? '' : maskText(elements[lcaIndex].name).slice(0, 32),
        };
  const lcaSubtree = lcaIndex === null ? new Set<number>() : new Set(subtreeIndexes(ix, lcaIndex));

  // candidate Edit controls (structure only, never the value)
  const maxCandidateY = Math.max(...dominantMembers.map((i) => pos(i)?.y ?? -1), -1);
  const edits: EditReport[] = elements
    .map((el, i) => (el.role === 'Edit' ? i : -1))
    .filter((i) => i >= 0)
    .map((i, n) => {
      const p = pos(i);
      const chain = ancestorChain(ix, i);
      let shared: { role: string; depth: number } | null = null;
      if (lcaIndex !== null) {
        const lcaChain = [...ancestorChain(ix, lcaIndex), lcaIndex];
        for (let d = 0; d < Math.min(chain.length, lcaChain.length) && chain[d] === lcaChain[d]; d += 1) shared = { role: elements[chain[d]].role, depth: elements[chain[d]].depth };
      }
      return {
        name: `candidate_edit_${n + 1}`,
        depth: elements[i].depth,
        ancestorPath: compressPath(ix, chain),
        enabled: elements[i].enabled ?? null,
        hasValue: typeof elements[i].value === 'string' && elements[i].value !== '',
        layout: p,
        nearBottom: p ? p.y > 0.8 : null,
        insideCommonAncestor: lcaIndex === null ? null : lcaSubtree.has(i),
        sharedAncestorWithCommonAncestor: shared,
        belowCandidates: p && maxCandidateY >= 0 ? p.y > maxCandidateY : null,
      };
    });

  // message-like diagnostics on the dominant group (NOT production rules)
  const domCands = top ? (byShape.get(top.shape) as number[]).map((k) => candidates[k]) : [];
  const domYs = domCands.map((c) => c.layout?.y).filter((v): v is number => v !== undefined);
  const sortedYs = [...domYs].sort((a, b) => a - b);
  const deltas = sortedYs.slice(1).map((y, i) => r2(y - sortedYs[i])).sort((a, b) => a - b);
  const bottomEdit = edits.find((e) => e.nearBottom === true);
  // Contiguity is judged over ALL DataItem children of the shared parent (rows of different shapes,
  // e.g. text vs image messages and date separators, interleave in a real conversation).
  const sharedParent = top && top.distinctParents === 1 ? elements[dominantMembers[0]].parentElementId : null;
  const parentDataItems = sharedParent
    ? (ix.children.get(sharedParent) ?? []).map((childIndex, position) => ({ childIndex, position })).filter((c) => elements[c.childIndex].role === 'DataItem').map((c) => c.position)
    : [];
  const heuristics: ConversationDiagnostics['heuristics'] = top
    ? {
        sameParent: top.distinctParents === 1,
        contiguousStack: top.distinctParents === 1 ? parentDataItems.every((v, i) => i === 0 || v === parentDataItems[i - 1] + 1) : false,
        orderedByY: top.orderedByY,
        middleLowerRegion: top.avgY === null ? null : top.avgY >= 0.1 && top.avgY <= 0.92,
        timeLikeShare: r2(top.timeLike / top.count),
        rowsAboveNearestBottomEdit: bottomEdit?.layout ? domYs.filter((y) => y < (bottomEdit.layout as { y: number }).y).length : null,
        rowSpacing: deltas.length ? { min: deltas[0], median: deltas[Math.floor(deltas.length / 2)], max: deltas[deltas.length - 1] } : null,
        descendantPresence: top.descendantPresence,
      }
    : { sameParent: null, contiguousStack: null, orderedByY: null, middleLowerRegion: null, timeLikeShare: null, rowsAboveNearestBottomEdit: null, rowSpacing: null, descendantPresence: null };

  // differential against the owner-provided chat-list snapshot
  const reference = OWNER_CHAT_LIST_REFERENCE.roles;
  const allRoles = [...new Set([...Object.keys(roles), ...Object.keys(reference)])].sort();
  const rows: DifferentialRow[] = allRoles.map((role) => ({
    role,
    conversation: roles[role] ?? 0,
    chatList: reference[role] ?? 0,
    delta: (roles[role] ?? 0) - (reference[role] ?? 0),
    onlyInConversation: (roles[role] ?? 0) > 0 && (reference[role] ?? 0) === 0,
  }));
  const conversationOnly: string[] = rows.filter((row) => row.onlyInConversation).map((row) => `role ${row.role} exists only in the conversation view (count ${row.conversation})`);
  if (!chatGrid && candidates.length > 0) conversationOnly.push(`repeated DataItem group outside the chat list: ${candidates.length} DataItems in ${groups.length} shape group(s)`);
  if (edits.length > 0) conversationOnly.push(`Edit position: ${edits.map((e) => (e.layout ? `y=${e.layout.y}` : 'position unavailable')).join(', ')} (chat-list layout had its Edit near the top of the page as a search box; not asserted here)`);

  // conclusion
  const evidence: string[] = [];
  const against: string[] = [];
  let status: ConversationDiagnostics['conclusion']['status'] = 'INCONCLUSIVE';
  if (candidates.length === 0) status = 'NO_CANDIDATES';
  else if (dominant) {
    const ok = (cond: boolean | null, yes: string, no: string): void => { (cond === true ? evidence : against).push(cond === null ? `${no} (layout unavailable)` : cond ? yes : no); };
    ok(dominant.count >= 3 && dominant.share >= 0.5, `one shape covers ${dominant.count}/${candidates.length} candidates`, `no dominant repeated shape (${dominant.count}/${candidates.length})`);
    ok(heuristics.sameParent, 'the dominant shape shares one parent container', 'the dominant shape spans several parents');
    ok(heuristics.orderedByY, 'members are ordered top-to-bottom in tree order (history-like)', 'members are not proven ordered top-to-bottom');
    ok(heuristics.middleLowerRegion, 'their average position is in the page body', 'their average position is not in the page body');
    if (heuristics.rowsAboveNearestBottomEdit !== null) ok(heuristics.rowsAboveNearestBottomEdit === domYs.length, 'all members sit above a bottom-of-page candidate_edit', 'not all members sit above a bottom-of-page candidate_edit');
    else against.push('no bottom-of-page candidate_edit to relate them to');
    if (top && top.timeLike > 0) evidence.push(`${top.timeLike} of ${top.count} members carry a time-like token`);
    else against.push('members carry no time-like token');
    status = against.length === 0 ? 'CANDIDATE_SUPPORTED' : 'INCONCLUSIVE';
  }

  return {
    view: { elements: elements.length, truncated, chatListVisible: chatGrid !== null, roles: sortRecord(roles), layoutAvailable },
    dataItems: { total: allDataItems.length, outsideChrome: candidates.length, excludedAsChrome: allDataItems.length - candidates.length },
    candidates: candidates.slice(0, MAX_CANDIDATES_LISTED),
    candidatesTruncatedInListing: candidates.length > MAX_CANDIDATES_LISTED,
    groups,
    dominant,
    commonAncestor,
    edits,
    heuristics,
    differential: { rows, conversationOnly },
    conclusion: { status, evidence, against },
  };
}

// ------------------------------------------------------------------ formatting

const fmtLayout = (l: { x: number; y: number } | null): string => (l ? `xRatio=${l.x} yRatio=${l.y}` : 'ratios=unavailable');
const fmtRoles = (r: Record<string, number>): string => Object.entries(r).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)';

/** Printable lines. Everything comes from the diagnostics object, which is content-free by construction. */
export function formatConversationDiagnostics(d: ConversationDiagnostics): string[] {
  const out: string[] = [];
  out.push(`view: elements=${d.view.elements} truncated=${d.view.truncated} chatListVisible=${d.view.chatListVisible} layoutRatios=${d.view.layoutAvailable ? 'available' : 'UNAVAILABLE'}`);
  out.push(`roles: ${fmtRoles(d.view.roles)}`);
  out.push('note: only the element CENTRE ratio is available (the backend exposes a click point, not sizes): widthRatio/heightRatio are not reported.');
  if (d.view.chatListVisible) out.push('WARNING: the chat list is visible: this is the chat-list layout. Open a conversation manually (narrow window shows the conversation only) and run again.');

  out.push('', `DataItems: total=${d.dataItems.total} outsideChrome=${d.dataItems.outsideChrome} excludedAsNavigationOrChatList=${d.dataItems.excludedAsChrome}`);
  out.push('', '== structural shape groups (candidate DataItems outside chat list / navigation)');
  d.groups.forEach((g, i) => {
    out.push(`shape ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ''}: count=${g.count} outermost=${g.outermost} parents=${g.distinctParents} (${g.parentRoles.join('/')}) depth=${g.depthMin}-${g.depthMax}`);
    out.push(`   structure=${g.shape}`);
    out.push(`   avgY=${g.avgY ?? 'n/a'} avgX=${g.avgX ?? 'n/a'} orderedByY=${g.orderedByY ?? 'n/a'} timeLike=${g.timeLike}/${g.count} nameLength(min/avg/max)=${g.nameLength.min}/${g.nameLength.avg}/${g.nameLength.max} withText=${g.descendantPresence.Text} withImage=${g.descendantPresence.Image} withHyperlink=${g.descendantPresence.Hyperlink}`);
  });
  if (d.groups.length === 0) out.push('(no candidate DataItems)');
  out.push(d.dominant ? `dominant shape share: ${Math.round(d.dominant.share * 100)}% (${d.dominant.count} of ${d.dataItems.outsideChrome})` : 'dominant shape: none');

  out.push('', '== lowest common ancestor of the dominant repeated group');
  if (d.commonAncestor) {
    const a = d.commonAncestor;
    out.push(`role=${a.role} depth=${a.depth} children=${a.children} ${fmtLayout(a.layout)}`);
    out.push(`   path=${a.ancestorPath || '(root)'}`);
    out.push(`   descendants: ${fmtRoles(a.descendantRoles)}`);
    out.push(`   label=${a.label ? JSON.stringify(a.label) : `(not an allowlisted generic label) nameMask=${a.nameMask || '(unnamed)'}`}`);
  } else out.push('(none)');

  out.push('', '== candidate_edit (not called "composer" until proven)');
  if (d.edits.length === 0) out.push('(no Edit element)');
  for (const e of d.edits) {
    out.push(`${e.name}: depth=${e.depth} enabled=${e.enabled ?? 'unknown'} hasValue=${e.hasValue} ${fmtLayout(e.layout)} nearBottom=${e.nearBottom ?? 'n/a'}`);
    out.push(`   path=${e.ancestorPath || '(root)'}`);
    out.push(`   insideCommonAncestor=${e.insideCommonAncestor ?? 'n/a'} sharedAncestorWithCommonAncestor=${e.sharedAncestorWithCommonAncestor ? `${e.sharedAncestorWithCommonAncestor.role}@${e.sharedAncestorWithCommonAncestor.depth}` : 'none'} belowCandidates=${e.belowCandidates ?? 'n/a'}`);
  }

  out.push('', '== message-like diagnostics (DISCOVERY ONLY: not production rules)');
  const h = d.heuristics;
  out.push(`sameParent=${h.sameParent ?? 'n/a'} contiguousStack=${h.contiguousStack ?? 'n/a'} orderedByY=${h.orderedByY ?? 'n/a'} middleLowerRegion=${h.middleLowerRegion ?? 'n/a'}`);
  out.push(`timeLikeShare=${h.timeLikeShare ?? 'n/a'} rowsAboveBottomEdit=${h.rowsAboveNearestBottomEdit ?? 'n/a'} rowSpacing(min/median/max)=${h.rowSpacing ? `${h.rowSpacing.min}/${h.rowSpacing.median}/${h.rowSpacing.max}` : 'n/a'}`);

  out.push('', '== differential vs the owner-provided chat-list snapshot (role counts)');
  for (const row of d.differential.rows) out.push(`${row.role.padEnd(10)} conversation=${row.conversation} chatList=${row.chatList} delta=${row.delta >= 0 ? '+' : ''}${row.delta}${row.onlyInConversation ? '  <-- conversation-only' : ''}`);
  for (const line of d.differential.conversationOnly) out.push(`* ${line}`);

  out.push('', `== candidates (first ${d.candidates.length}${d.candidatesTruncatedInListing ? ', listing truncated' : ''}; masks only)`);
  for (const c of d.candidates) {
    out.push(`candidate #${c.number}: ${c.outermost ? 'outermost' : 'nested'} depth=${c.depth} parent=${c.parentRole} children=${c.children} sibling=${c.siblingIndex}/${c.siblingCount} ${fmtLayout(c.layout)}`);
    out.push(`   path=${c.ancestorPath || '(root)'}`);
    out.push(`   descendants: ${fmtRoles(c.descendantRoles)}  nameMask=${c.nameMask || '(unnamed)'} nameLength=${c.nameLength} timeLike=${c.timeLike}`);
  }

  out.push('', `== conclusion (diagnostic, not a parsing rule): ${d.conclusion.status}`);
  for (const line of d.conclusion.evidence) out.push(`  + ${line}`);
  for (const line of d.conclusion.against) out.push(`  - ${line}`);
  return out;
}
