/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.2 — WhatsApp READ acceptance probe over the raw-UIA reader (dev only, READ-ONLY).
//
// PRECONDITION: YOU open the harmless test/self chat containing the three controlled marker
// messages in WhatsApp Desktop (any window size; it may stay in the background).
// This probe never clicks, types, sends, scrolls, focuses, opens a chat or launches anything, and
// uses no OCR / screenshot / clipboard / network. It reads the WhatsApp tree N times through the
// PRODUCTION read service (readRecentVisibleMessages) and prints ONLY counts, kinds, layout sides
// and the aliases MARKER_A/B/C. It NEVER prints message text, names, timestamps or marker values.
//
// Usage: npm run whatsapp:uia-probe [-- --runs 5]

const { WhatsAppReadService, createUiaConversationReader, parseConversation, findMarkerAliases, MARKER_ALIASES } = require('../dist-electron/electron/whatsapp/index.js');

const runsArg = process.argv.indexOf('--runs');
const RUNS = Math.min(Math.max(Number(runsArg > 0 ? process.argv[runsArg + 1] : 5) || 5, 1), 20);

// The Windows bridge is NOT used on this path: every method throws if touched.
const NO_BRIDGE = new Proxy({}, { get: () => () => { throw new Error('bridge must not be used by the UIA read path'); } });

async function main() {
  const reader = createUiaConversationReader();
  const service = new WhatsAppReadService(NO_BRIDGE, { conversationReader: reader, log: () => {} });
  const perRun = [];
  for (let run = 1; run <= RUNS; run += 1) {
    const started = Date.now();
    const result = await service.readRecentVisibleMessages(20);
    const ms = Date.now() - started;
    if (result.status !== 'OK') {
      console.log(`run ${run}: status=${result.status}${result.code ? ' code=' + result.code : ''}${result.candidates ? ' candidates=' + result.candidates : ''} ms=${ms}`);
      perRun.push(null);
      continue;
    }
    const kinds = {};
    const hits = Object.fromEntries(MARKER_ALIASES.map((a) => [a, []]));
    result.messages.forEach((m, i) => {
      kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
      for (const alias of findMarkerAliases(m.text ?? '')) hits[alias].push(i);
    });
    // structural side (layout only) of the marker rows, from the same parser, one extra tree read
    const tree = await reader.readTree();
    const parsed = tree.status === 'OK' ? parseConversation(tree.nodes) : null;
    const sides = {};
    if (parsed) for (const row of parsed.rows) for (const alias of findMarkerAliases(row.text)) (sides[alias] ??= []).push(row.side);
    console.log(`run ${run}: status=OK messages=${result.messages.length} truncated=${result.truncated} ms=${ms} kinds=${Object.entries(kinds).map(([k, v]) => `${k}:${v}`).join(',') || 'none'}`);
    for (const alias of MARKER_ALIASES) {
      const refs = hits[alias].map((i) => result.messages[i].messageRef);
      console.log(`   ${alias}: occurrences=${hits[alias].length} messageIndex=${hits[alias].join(',') || '-'} timestamp=${hits[alias].length ? (result.messages[hits[alias][0]].timestampText ? 'present' : 'absent') : '-'} side=${(sides[alias] ?? []).join(',') || '-'} refStableKey=${refs.length ? refs[0].slice(0, 11) + '…' : '-'}`);
    }
    perRun.push({ hits, refs: Object.fromEntries(MARKER_ALIASES.map((a) => [a, hits[a].map((i) => result.messages[i].messageRef)])) });
  }

  const okRuns = perRun.filter(Boolean);
  const everyRun = MARKER_ALIASES.every((a) => okRuns.length === RUNS && okRuns.every((r) => r.hits[a].length === 1));
  const distinct = everyRun && okRuns.every((r) => new Set(MARKER_ALIASES.map((a) => r.hits[a][0])).size === 3);
  const ordered = everyRun && okRuns.every((r) => r.hits.MARKER_A[0] < r.hits.MARKER_B[0] && r.hits.MARKER_B[0] < r.hits.MARKER_C[0]);
  const stableRefs = everyRun && MARKER_ALIASES.every((a) => new Set(okRuns.map((r) => r.refs[a][0])).size === 1);
  const anyFound = okRuns.some((r) => MARKER_ALIASES.some((a) => r.hits[a].length > 0));
  console.log('');
  console.log(`checks: runs=${RUNS} okRuns=${okRuns.length} allMarkersEveryRunExactlyOnce=${everyRun} distinctMessages=${distinct} orderABC=${ordered} stableMessageRefs=${stableRefs}`);
  const verdict = everyRun && distinct && ordered && stableRefs ? 'WHATSAPP_READ_MARKERS_CONSISTENT' : anyFound ? 'WHATSAPP_READ_MARKERS_PARTIAL' : 'WHATSAPP_READ_MARKERS_NOT_FOUND';
  console.log(`VERDICT: ${verdict}`);
  console.log('(nothing was clicked, typed, focused, scrolled or sent; no message content was printed)');
  process.exit(verdict === 'WHATSAPP_READ_MARKERS_CONSISTENT' ? 0 : 2);
}

main().catch((error) => {
  console.error(`UIA-PROBE FAILED: ${error && error.message ? error.message : error}`);
  process.exit(1);
});
