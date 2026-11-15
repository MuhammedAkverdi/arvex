/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.3 — WhatsApp WRITE owner acceptance (dev only). Sends AT MOST ONE harmless synthetic
// message, ONLY to the owner's self/test chat, ONLY after the owner confirms the exact preview.
//
// PRECONDITIONS (owner): WhatsApp Desktop is open in the WIDE layout (chat list visible) with the
// self/test chat that contains the three controlled marker messages OPEN, and its composer EMPTY.
//
// Flow: identify the self/test chat by evidence (markers in the open conversation + exactly one
// visible chat title shown in the header + composer bound to that title) -> propose the Action
// Engine action `whatsapp.send_text` -> show the immutable preview -> the owner answers in the
// terminal (existing confirmation-intent classifier; approval is bound to this action_id and its
// fingerprint) -> execute once -> independent read-back. No retry, whatever happens.
//
// Printed: statuses, the preview (recipient title + the synthetic text, as required for the owner),
// counts. Never other chat content; never marker values.

const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { createActionRuntime, parseConfirmationIntent } = require('../dist-electron/electron/actions/index.js');
const {
  WHATSAPP_SEND_SKILL_ID,
  analyzeComposer,
  conversationShowsTitle,
  createUiaConversationReader,
  createWhatsAppReadRuntime,
  createWhatsAppSendSkill,
  findMarkerAliases,
  parseConversation,
  sameText,
  simpleFromUia,
} = require('../dist-electron/electron/whatsapp/index.js');

async function main() {
  if (!process.stdin.isTTY) {
    console.error('This probe is interactive. Run it directly in a terminal: npm run whatsapp:send-probe');
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const reader = createUiaConversationReader();
  const runtime = createWhatsAppReadRuntime({ bridge: { allowDevFallback: true, log: () => {} }, service: { log: () => {}, conversationReader: reader } });
  const { service, bridge } = runtime;
  let exitCode = 0;
  try {
    await runtime.connect();
    console.log('WINDOWS BACKEND CONNECTED');
    const ensured = await service.ensureWhatsAppTarget();
    if (ensured.status !== 'READY') throw new Error(`WhatsApp target not ready (${ensured.status})`);

    // 1. identify the self/test chat by evidence
    const tree = await reader.readTree();
    const parsed = tree.status === 'OK' ? parseConversation(tree.nodes) : null;
    const markers = parsed ? new Set(parsed.rows.flatMap((r) => findMarkerAliases(r.text))) : new Set();
    console.log(`1. open conversation has the controlled markers: ${markers.size === 3 ? 'yes (A,B,C)' : `NO (${markers.size}/3)`}`);
    if (markers.size !== 3) throw new Error('open the self/test chat with the three marker messages and run again');

    const listed = await service.listVisibleChats();
    if (listed.status !== 'OK') throw new Error(`chat list not visible (${listed.status}): use the WIDE WhatsApp layout`);
    const snap = await bridge.getUiSnapshot(service.activeTargetId());
    if (snap.status !== 'OK') throw new Error(`snapshot ${snap.status}`);
    const shown = listed.chats.filter((c) => !c.ambiguousTitle && conversationShowsTitle(snap.snapshot.elements, c.title)
      && analyzeComposer(simpleFromUia(tree.nodes), c.title).ok);
    console.log(`2. visible chats=${listed.chats.length}; chats whose title is in the open header AND bound to the composer: ${shown.length}`);
    if (shown.length !== 1) throw new Error('the self/test chat could not be identified uniquely: nothing proposed');
    const chat = shown[0];
    const composer = analyzeComposer(simpleFromUia(tree.nodes), chat.title);
    if (!composer.ok || composer.text.trim() !== '') throw new Error('the composer is not empty: clear it and run again');

    // 2. propose through the Action Engine
    const skill = createWhatsAppSendSkill({ readService: service, bridge, reader, options: { log: (l) => console.log(`   ${l}`) } });
    const { runtime: actions } = createActionRuntime({ skills: [skill] });
    const text = `ARVEX WhatsApp write acceptance ${crypto.randomBytes(2).toString('hex')}`;
    const proposal = await actions.propose({
      skillId: WHATSAPP_SEND_SKILL_ID,
      input: { chatRef: chat.chatRef, recipientTitle: chat.title, text },
      origin: { kind: 'user', reference: 'whatsapp-send-probe' },
      idempotencyKey: `wa-send-probe-${crypto.randomBytes(6).toString('hex')}`,
    });
    if (!proposal.ok || proposal.state !== 'WAITING_CONFIRMATION') throw new Error(`proposal failed: ${proposal.errorCode}`);

    console.log('\n================ ONAY / CONFIRMATION ================');
    for (const line of proposal.preview.details) console.log(`  ${line}`);
    console.log(`  action_id=${proposal.actionId}  fingerprint=${proposal.requestFingerprint.slice(0, 12)}…`);
    console.log(`  expires in ${Math.round((proposal.confirmationExpiresAt - Date.now()) / 1000)}s`);
    console.log('=====================================================');
    const answer = await rl.question('Gönderilsin mi? / Send? (evet / hayır): ');
    const intent = parseConfirmationIntent(answer);
    if (intent.type !== 'POSITIVE') {
      if (intent.type === 'NEGATIVE' || intent.type === 'CANCEL') actions.confirm(proposal.actionId, 'DENIED');
      else await actions.cancel(proposal.actionId);
      console.log(`not confirmed (${intent.type}): NOTHING WAS SENT`);
      return;
    }
    const confirmed = actions.confirm(proposal.actionId, 'APPROVED', { fingerprint: proposal.requestFingerprint });
    if (!confirmed.ok) throw new Error(`confirmation refused: ${confirmed.errorCode} (nothing sent)`);

    // 3. execute exactly once
    const executed = await actions.execute(proposal.actionId);
    const result = skill.resultFor(String(proposal.actionId));
    console.log(`\n3. action state=${executed.state} errorCode=${executed.errorCode ?? '-'}`);
    console.log(`   send result: ${result ? result.status + (result.reason ? ` reason=${result.reason} draftMayRemain=${result.draftMayRemain}` : '') : 'none'}`);

    // 4. independent read-back (read-only): how many times does the synthetic text appear?
    const after = await reader.readTree();
    const rows = after.status === 'OK' ? parseConversation(after.nodes)?.rows ?? [] : [];
    const count = rows.filter((r) => r.kind === 'text' && sameText(r.text, text)).length;
    const side = rows.filter((r) => sameText(r.text, text)).map((r) => r.side).join(',') || '-';
    console.log(`4. independent read-back: the synthetic message appears ${count} time(s); side=${side}`);
    const pass = result && result.status === 'SENT_VERIFIED' && count === 1;
    console.log(`\nVERDICT: ${pass ? 'WHATSAPP_WRITE_ACCEPTANCE_PASS' : 'WHATSAPP_WRITE_ACCEPTANCE_NOT_PASSED'} (no retry was or will be attempted)`);
    if (!pass) exitCode = 2;
  } catch (error) {
    exitCode = 1;
    console.error(`SEND-PROBE STOPPED: ${error && error.message ? error.message : error}`);
  } finally {
    rl.close();
    await runtime.disconnect();
  }
  process.exit(exitCode);
}

main();
