import type { SafeUiElement } from '../windowsBridge';
import {
  SHAPE_DEPTH,
  ancestorChain,
  buildIndex,
  candidateDataItems,
  compressPath,
  shapeOf,
  subtreeIndexes,
  type Index,
  type Layout,
} from './whatsappConversationInspect';
import { maskText } from './whatsappInspect';

/**
 * v0.5.2 CONTROLLED MARKER discovery (dev diagnostics only). Pure functions over a bridge snapshot.
 *
 * THIS IS NOT PRODUCTION PARSING. Nothing here is used by WhatsAppReadService. The owner manually sends
 * three harmless marker messages in a test/self chat; this module looks for those exact values in the
 * snapshot and reports WHERE they sit structurally, to prove (or not) that one message = one DataItem.
 *
 * Privacy contract: marker values are matched internally and never emitted — only the aliases
 * MARKER_A/B/C. Everything else is roles, depths, counts, structural paths/shapes, normalized centre
 * ratios, lengths, booleans and character-class MASKS. No name, value or text is ever emitted.
 * Edit and password values are never matched or read (only "has a value").
 */

export type MarkerAlias = 'MARKER_A' | 'MARKER_B' | 'MARKER_C';

/** Internal only. The values must never appear in any output line. */
const CONTROLLED_MARKERS: ReadonlyArray<{ alias: MarkerAlias; value: string }> = [
  { alias: 'MARKER_A', value: 'ARVEX_DISC_ALPHA_31415' },
  { alias: 'MARKER_B', value: 'ARVEX_DISC_BETA_27182' },
  { alias: 'MARKER_C', value: 'ARVEX_DISC_GAMMA_16180' },
];
export const MARKER_ALIASES: readonly MarkerAlias[] = CONTROLLED_MARKERS.map((m) => m.alias);

/** Aliases of the controlled markers contained in `text` (the values themselves never leave). */
export function findMarkerAliases(text: string): MarkerAlias[] {
  return CONTROLLED_MARKERS.filter((m) => text.includes(m.value)).map((m) => m.alias);
}

const MAX_HITS_PER_MARKER = 12;
const MAX_NAMED_LISTED = 12;
const MASK_LENGTH = 32;

export type MarkerVerdict = 'CONTROLLED_MARKER_MAPPING_SUPPORTED' | 'MARKER_MAPPING_INCONCLUSIVE' | 'MARKERS_NOT_EXPOSED';

export interface MarkerHit {
  alias: MarkerAlias;
  role: string;
  depth: number;
  property: 'name' | 'value';
  /** The property equals the marker exactly (after trimming), vs. contains it among other text. */
  exact: boolean;
  /** Candidate number (1-based, same numbering as whatsapp:inspect-conversation), or null. */
  candidate: number | null;
  /** Why no candidate: the nearest DataItem is chat list/navigation, or there is no DataItem ancestor. */
  dataItem: 'candidate' | 'excluded_chat_list_or_chrome' | 'none';
  dataItemDepth: number | null;
  /** Role path from the DataItem down to the hit element ("(self)" when the hit IS the DataItem). */
  relativePath: string | null;
  /** Container alias (container_1, ...) = the DataItem's parent, or null. */
  container: string | null;
  layout: { x: number; y: number } | null;
  dataItemLayout: { x: number; y: number } | null;
}

export interface ContainerReport {
  alias: string;
  role: string;
  depth: number;
  ancestorPath: string;
  children: number;
  candidateDataItems: number;
  layout: { x: number; y: number } | null;
}

export interface CandidateNested {
  number: number;
  depth: number;
  shape: string;
  container: string | null;
  selfNameLength: number;
  selfHasValue: boolean;
  namedDescendants: number;
  rolesWithNames: Record<string, number>;
  nameLengths: number[];
  /** Character-class masks of named descendants; marker occurrences appear as [MARKER_X]. */
  nameMasks: string[];
  namedListTruncated: boolean;
  descendantsWithValue: number;
  rolesWithValue: Record<string, number>;
  markers: MarkerAlias[];
  layout: { x: number; y: number } | null;
}

export interface MarkerMapping {
  alias: MarkerAlias;
  found: boolean;
  hits: number;
  candidateHits: number;
  /** Distinct candidates the marker maps to (exactly one is required). */
  candidates: number[];
  /** Distinct `property@relativePath:role` signatures of the candidate hits. */
  signatures: string[];
}

export interface MarkerDiagnostics {
  view: { elements: number; truncated: boolean; layoutAvailable: boolean; candidates: number };
  hits: MarkerHit[];
  hitsTruncated: boolean;
  mappings: MarkerMapping[];
  containers: ContainerReport[];
  nested: CandidateNested[];
  checks: {
    allFound: boolean;
    eachUnique: boolean;
    distinct: boolean;
    sameContainer: boolean;
    consistentPath: boolean;
    /** Tree order of the three candidates is A < B < C (informational, not required). */
    treeOrderABC: boolean | null;
  };
  verdict: MarkerVerdict;
  evidence: string[];
  against: string[];
}

// ------------------------------------------------------------------ helpers

function sortRecord(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/** Values of Edit / password controls are never matched or read. */
function readableValue(el: SafeUiElement): string | null {
  if (el.isPassword || el.role === 'Edit') return null;
  return typeof el.value === 'string' && el.value !== '' ? el.value : null;
}

/** Mask with every marker occurrence replaced by its alias, so the literal never survives. */
export function maskWithMarkers(text: string): string {
  let parts: Array<string | { alias: MarkerAlias }> = [text];
  for (const marker of CONTROLLED_MARKERS) {
    parts = parts.flatMap((part) => {
      if (typeof part !== 'string') return [part];
      const pieces = part.split(marker.value);
      return pieces.flatMap((piece, i) => (i === 0 ? [piece] : [{ alias: marker.alias }, piece]));
    });
  }
  return parts.map((part) => (typeof part === 'string' ? maskText(part) : `[${part.alias}]`)).join('').slice(0, MASK_LENGTH);
}

function nearestDataItem(ix: Index, i: number): number | null {
  if (ix.elements[i].role === 'DataItem') return i;
  const chain = ancestorChain(ix, i);
  for (let k = chain.length - 1; k >= 0; k -= 1) if (ix.elements[chain[k]].role === 'DataItem') return chain[k];
  return null;
}

// ------------------------------------------------------------------ analysis

export function analyzeMarkers(elements: SafeUiElement[], layout: Layout, truncated: boolean): MarkerDiagnostics {
  const ix = buildIndex(elements);
  const pos = (i: number): { x: number; y: number } | null => layout[elements[i].elementId] ?? null;
  const { candidateIdx } = candidateDataItems(ix);
  const candidateNumber = new Map<number, number>(candidateIdx.map((i, n) => [i, n + 1]));

  // containers: the parents of candidate DataItems, aliased in tree order of first appearance
  const containerAlias = new Map<string, string>();
  const aliasFor = (parentId: string | null): string | null => {
    if (!parentId) return null;
    if (!containerAlias.has(parentId)) containerAlias.set(parentId, `container_${containerAlias.size + 1}`);
    return containerAlias.get(parentId) as string;
  };
  for (const i of candidateIdx) aliasFor(elements[i].parentElementId);

  // marker hits (tree order)
  const allHits: MarkerHit[] = [];
  elements.forEach((el, i) => {
    const props: Array<['name' | 'value', string]> = [['name', el.name]];
    const value = readableValue(el);
    if (value !== null) props.push(['value', value]);
    for (const [property, text] of props) {
      for (const marker of CONTROLLED_MARKERS) {
        if (!text.includes(marker.value)) continue;
        const di = nearestDataItem(ix, i);
        const isCandidate = di !== null && candidateNumber.has(di);
        const relative = di === null ? null : di === i ? '(self)' : compressPath(ix, [...ancestorChain(ix, i).slice(ancestorChain(ix, di).length + 1), i]);
        allHits.push({
          alias: marker.alias,
          role: el.role,
          depth: el.depth,
          property,
          exact: text.trim() === marker.value,
          candidate: isCandidate ? (candidateNumber.get(di as number) as number) : null,
          dataItem: di === null ? 'none' : isCandidate ? 'candidate' : 'excluded_chat_list_or_chrome',
          dataItemDepth: di === null ? null : elements[di].depth,
          relativePath: relative,
          container: isCandidate ? aliasFor(elements[di as number].parentElementId) : null,
          layout: pos(i),
          dataItemLayout: di === null ? null : pos(di),
        });
      }
    }
  });

  const mappings: MarkerMapping[] = CONTROLLED_MARKERS.map(({ alias }) => {
    const mine = allHits.filter((h) => h.alias === alias);
    const cand = mine.filter((h) => h.candidate !== null);
    return {
      alias,
      found: mine.length > 0,
      hits: mine.length,
      candidateHits: cand.length,
      candidates: [...new Set(cand.map((h) => h.candidate as number))].sort((a, b) => a - b),
      signatures: [...new Set(cand.map((h) => `${h.property}@${h.relativePath}:${h.role}`))].sort(),
    };
  });

  const hits: MarkerHit[] = MARKER_ALIASES.flatMap((alias) => allHits.filter((h) => h.alias === alias).slice(0, MAX_HITS_PER_MARKER));

  const containers: ContainerReport[] = [...containerAlias].map(([id, alias]) => {
    const i = ix.byId.get(id) as number;
    const kids = ix.children.get(id) ?? [];
    return {
      alias,
      role: elements[i].role,
      depth: elements[i].depth,
      ancestorPath: compressPath(ix, ancestorChain(ix, i)),
      children: kids.length,
      candidateDataItems: kids.filter((k) => candidateNumber.has(k)).length,
      layout: pos(i),
    };
  });

  const nested: CandidateNested[] = candidateIdx.map((i, n) => {
    const el = elements[i];
    const sub = subtreeIndexes(ix, i);
    const named = sub.filter((k) => elements[k].name !== '');
    const withValue = sub.filter((k) => readableValue(elements[k]) !== null || (elements[k].role === 'Edit' && typeof elements[k].value === 'string' && elements[k].value !== ''));
    const rolesWithNames: Record<string, number> = {};
    for (const k of named) rolesWithNames[elements[k].role] = (rolesWithNames[elements[k].role] ?? 0) + 1;
    const rolesWithValue: Record<string, number> = {};
    for (const k of withValue) rolesWithValue[elements[k].role] = (rolesWithValue[elements[k].role] ?? 0) + 1;
    const number = n + 1;
    return {
      number,
      depth: el.depth,
      shape: shapeOf(ix, i, SHAPE_DEPTH),
      container: aliasFor(el.parentElementId),
      selfNameLength: el.name.length,
      selfHasValue: typeof el.value === 'string' && el.value !== '',
      namedDescendants: named.length,
      rolesWithNames: sortRecord(rolesWithNames),
      nameLengths: named.slice(0, MAX_NAMED_LISTED).map((k) => elements[k].name.length),
      nameMasks: named.slice(0, MAX_NAMED_LISTED).map((k) => maskWithMarkers(elements[k].name)),
      namedListTruncated: named.length > MAX_NAMED_LISTED,
      descendantsWithValue: withValue.length,
      rolesWithValue: sortRecord(rolesWithValue),
      markers: MARKER_ALIASES.filter((alias) => allHits.some((h) => h.alias === alias && h.candidate === number)),
      layout: pos(i),
    };
  });

  // checks + verdict
  const allFound = mappings.every((m) => m.candidates.length > 0);
  const eachUnique = mappings.every((m) => m.candidates.length === 1);
  const chosen = mappings.map((m) => (m.candidates.length === 1 ? m.candidates[0] : null));
  const distinct = eachUnique && new Set(chosen).size === chosen.length;
  const chosenContainers = chosen.map((c) => (c === null ? null : nested[c - 1].container));
  const sameContainer = eachUnique && chosenContainers[0] !== null && chosenContainers.every((c) => c === chosenContainers[0]);
  const consistentPath = eachUnique && mappings.every((m) => m.signatures.join('|') === mappings[0].signatures.join('|'));
  const treeOrderABC = eachUnique ? (chosen as number[]).every((c, k) => k === 0 || c > (chosen as number[])[k - 1]) : null;

  const evidence: string[] = [];
  const against: string[] = [];
  for (const m of mappings) {
    if (!m.found) against.push(`${m.alias} is not exposed in any name or readable value`);
    else if (m.candidates.length === 0) against.push(`${m.alias} is exposed (${m.hits} hit(s)) but not inside any candidate DataItem`);
    else if (m.candidates.length > 1) against.push(`${m.alias} maps to ${m.candidates.length} candidate DataItems (#${m.candidates.join(', #')}): ambiguous`);
    else evidence.push(`${m.alias} maps to exactly one candidate DataItem (#${m.candidates[0]}) via ${m.signatures.join(' / ')}`);
  }
  if (eachUnique) {
    (distinct ? evidence : against).push(distinct ? 'the three markers map to three DISTINCT DataItems' : 'two or more markers share one DataItem');
    (sameContainer ? evidence : against).push(sameContainer ? `all three DataItems share one container (${chosenContainers[0]})` : 'the DataItems do not share one container');
    (consistentPath ? evidence : against).push(consistentPath ? 'text location is structurally identical for all three markers' : 'text location differs between markers');
    evidence.push(`tree order A<B<C: ${treeOrderABC} (informational)`);
  }
  if (truncated) against.push('the snapshot was truncated: some elements may be missing');

  const anyExposed = allHits.length > 0;
  const verdict: MarkerVerdict = !anyExposed
    ? 'MARKERS_NOT_EXPOSED'
    : allFound && eachUnique && distinct && sameContainer && consistentPath
      ? 'CONTROLLED_MARKER_MAPPING_SUPPORTED'
      : 'MARKER_MAPPING_INCONCLUSIVE';

  return {
    view: { elements: elements.length, truncated, layoutAvailable: elements.some((el) => layout[el.elementId] !== undefined), candidates: candidateIdx.length },
    hits,
    hitsTruncated: hits.length < allHits.length,
    mappings,
    containers,
    nested,
    checks: { allFound, eachUnique, distinct, sameContainer, consistentPath, treeOrderABC },
    verdict,
    evidence,
    against,
  };
}

// ------------------------------------------------------------------ formatting

const fmtLayout = (l: { x: number; y: number } | null): string => (l ? `xRatio=${l.x} yRatio=${l.y}` : 'ratios=unavailable');
const fmtRoles = (r: Record<string, number>): string => Object.entries(r).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)';

/** Printable lines. Everything comes from the diagnostics object, which is content-free by construction. */
export function formatMarkerDiagnostics(d: MarkerDiagnostics): string[] {
  const out: string[] = [];
  out.push(`view: elements=${d.view.elements} truncated=${d.view.truncated} layoutRatios=${d.view.layoutAvailable ? 'available' : 'UNAVAILABLE'} candidateDataItems=${d.view.candidates}`);
  out.push('markers are matched internally; only the aliases MARKER_A / MARKER_B / MARKER_C are printed.');

  out.push('', '== marker hits');
  if (d.hits.length === 0) out.push('(no marker found in any name or readable value)');
  for (const h of d.hits) {
    out.push(`${h.alias}: role=${h.role} depth=${h.depth} property=${h.property} exact=${h.exact} ${fmtLayout(h.layout)}`);
    const where = h.dataItem === 'candidate' ? `candidate #${h.candidate}` : h.dataItem === 'none' ? 'no DataItem ancestor' : 'DataItem in chat list / navigation (excluded)';
    out.push(`   nearestDataItem=${where} dataItemDepth=${h.dataItemDepth ?? 'n/a'} relativePath=${h.relativePath ?? 'n/a'} container=${h.container ?? 'n/a'} dataItem ${fmtLayout(h.dataItemLayout)}`);
  }
  if (d.hitsTruncated) out.push(`(hit listing truncated at ${MAX_HITS_PER_MARKER} per marker)`);

  out.push('', '== mapping');
  for (const m of d.mappings) {
    out.push(`${m.alias}: found=${m.found} hits=${m.hits} candidateHits=${m.candidateHits} candidates=${m.candidates.length ? m.candidates.map((c) => `#${c}`).join(',') : 'none'} signatures=${m.signatures.join(' | ') || 'none'}`);
  }

  out.push('', '== containers (parents of candidate DataItems)');
  if (d.containers.length === 0) out.push('(none)');
  for (const c of d.containers) {
    out.push(`${c.alias}: role=${c.role} depth=${c.depth} children=${c.children} candidateDataItems=${c.candidateDataItems} ${fmtLayout(c.layout)}`);
    out.push(`   path=${c.ancestorPath || '(root)'}`);
  }

  out.push('', '== candidate DataItems: nested diagnostics (lengths, masks and booleans only)');
  if (d.nested.length === 0) out.push('(no candidate DataItems)');
  for (const c of d.nested) {
    out.push(`candidate #${c.number}: depth=${c.depth} container=${c.container ?? 'n/a'} ${fmtLayout(c.layout)} markers=${c.markers.join(',') || 'none'}`);
    out.push(`   shape=${c.shape}`);
    out.push(`   selfNameLength=${c.selfNameLength} selfHasValue=${c.selfHasValue} namedDescendants=${c.namedDescendants} rolesWithNames: ${fmtRoles(c.rolesWithNames)}`);
    out.push(`   nameLengths=[${c.nameLengths.join(',')}]${c.namedListTruncated ? ' (truncated)' : ''} nameMasks=[${c.nameMasks.join(' | ')}]`);
    out.push(`   descendantsWithValue=${c.descendantsWithValue} rolesWithValue: ${fmtRoles(c.rolesWithValue)}`);
  }

  const k = d.checks;
  out.push('', `== checks: allFound=${k.allFound} eachUnique=${k.eachUnique} distinct=${k.distinct} sameContainer=${k.sameContainer} consistentPath=${k.consistentPath} treeOrderABC=${k.treeOrderABC ?? 'n/a'}`);
  for (const line of d.evidence) out.push(`  + ${line}`);
  for (const line of d.against) out.push(`  - ${line}`);
  out.push('', `VERDICT: ${d.verdict}`);
  return out;
}
