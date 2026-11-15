// All data below is SYNTHETIC. No real contact, number or message is used; nothing real is sent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createActionRuntime, fingerprint, requestFingerprint } = require('../dist-electron/electron/actions/index.js');
const { FakeClock } = require('../dist-electron/electron/actions/testing/index.js');
const {
  WHATSAPP_SEND_SKILL_ID,
  analyzeComposer,
  createWhatsAppSendSkill,
  decideSendButton,
  parseMessageText,
  resolveSendInput,
  simpleFromUia,
  titleCore,
  validateSendInput,
} = require('../dist-electron/electron/whatsapp/index.js');

const ROOT = path.join(__dirname, '..');
const REF_A = 'wa_chat_aaaaaaaaaaaaaaaa';
const REF_B = 'wa_chat_bbbbbbbbbbbbbbbb';
const TITLE_A = 'Synth Alpha (Sen)';
const TITLE_B = 'Synth Beta';
const TEXT = 'SYNTH-WRITE-BODY merhaba 2+2=4 ✓';

// ------------------------------------------------------------------ fake WhatsApp (observed structure)

/**
 * World state -> (a) bridge snapshot (SafeUiElement[]) and (b) raw UIA tree (UiaNode[]), both with
 * the observed composer structure: bar [attach][emoji][Edit named "<title core> ile sohbet"][trailing
 * slot]; trailing slot = nested voice Buttons when empty, ONE send Button when text is present.
 */
class World {
  constructor() {
    this.chats = new Map([[REF_A, TITLE_A], [REF_B, TITLE_B]]);
    this.open = REF_A;
    this.composer = { [REF_A]: '', [REF_B]: '' };
    this.messages = { [REF_A]: [['SYNTH-OLD-1', '10:00'], ['SYNTH-OLD-2', '10:01']], [REF_B]: [] };
    this.foreground = true;
    this.clickBehaviour = 'send'; // send | clicked-nothing | failed-sent | failed-nothing | refused
    this.typeBehaviour = 'exact'; // exact | mangle | append | fail
    this.openVerification = 'VERIFIED';
    this.extraSearchEdit = true; // the chat-list search box: an Edit WITHOUT the title
    this.sendAlwaysVisible = false; // a UI that shows the same button whether empty or not
    this.calls = [];
    this.logs = [];
  }

  // ---- read-service duck (only what the write path uses)
  readService() {
    const w = this;
    return {
      chatTitle: (ref) => (w.chats.has(ref) ? w.chats.get(ref) : null),
      activeTargetId: () => 'win_0123456789abcdef',
      openChat: async (ref) => {
        w.calls.push(['openChat', ref]);
        if (!w.chats.has(ref)) return { status: 'STALE_CHAT' };
        w.open = ref;
        return { status: 'OPENED', verification: w.openVerification };
      },
      resolveChatByName: async (name) => {
        const hits = [...w.chats].filter(([, t]) => t.toLowerCase() === String(name).toLowerCase());
        if (!name) return { status: 'REJECTED', code: 'INVALID_INPUT' };
        if (hits.length === 0) return { status: 'NOT_FOUND' };
        if (hits.length > 1) return { status: 'AMBIGUOUS', candidates: hits.length };
        return { status: 'RESOLVED', chat: { chatRef: hits[0][0], title: hits[0][1], timeText: null, ambiguousTitle: false } };
      },
    };
  }

  title() { return this.chats.get(this.open); }
  core() { return titleCore(this.title()); }
  slot() {
    const text = this.composer[this.open];
    if (this.sendAlwaysVisible) return [['Button', 'SYNTH-SEND', 'el_send']]; // same button empty or not
    return text.trim() ? [['Button', 'SYNTH-SEND', 'el_send']] : [['Button', 'SYNTH-VOICE', 'el_voice'], ['Button', 'SYNTH-VOICE', 'el_voice_inner']];
  }

  // ---- bridge fake
  bridge() {
    const w = this;
    return {
      getUiSnapshot: async (targetId) => {
        w.calls.push(['snapshot']);
        const els = [];
        const add = (role, name, id, parentId, extra = {}) => { els.push({ elementId: id, role, name, depth: 0, parentElementId: parentId, enabled: true, ...extra }); return id; };
        const root = add('Window', 'WhatsApp', 'el_root', null);
        if (w.extraSearchEdit) add('Edit', 'SYNTH-SEARCH ara', 'el_search', root);
        add('Text', w.title(), 'el_header', add('Group', '', 'el_headerbox', root));
        const bar = add('Group', '', 'el_bar', root);
        add('Button', 'SYNTH-ATTACH', 'el_attach', bar);
        add('Button', 'SYNTH-EMOJI', 'el_emoji', add('Group', '', 'el_emojibox', bar));
        const edit = add('Edit', `${w.core()} ile sohbet`, 'el_edit', add('Group', '', 'el_editbox', bar));
        add('Text', w.composer[w.open] || ' ', 'el_edittext', edit);
        const slotBox = add('Group', '', 'el_slot', bar);
        let parent = slotBox;
        for (const [role, name, id] of w.slot()) parent = add(role, name, id, parent);
        return targetId === 'win_0123456789abcdef' ? { status: 'OK', snapshot: { targetId, elements: els, elementCount: els.length, truncated: false } } : { status: 'STALE_TARGET' };
      },
      typeIntoUiElementByKeyboard: async (targetId, elementId, text) => {
        w.calls.push(['type', elementId, text.length]);
        if (!w.foreground) return { status: 'NOT_FOREGROUND' };
        if (elementId !== 'el_edit') return { status: 'REJECTED', code: 'WRONG_TARGET' };
        if (w.typeBehaviour === 'fail') return { status: 'FAILED', code: 'TOOL_FAILED' };
        w.composer[w.open] = w.typeBehaviour === 'mangle' ? text.slice(0, -1) : w.typeBehaviour === 'append' ? `${w.composer[w.open]}${text}` : text;
        return { status: 'TYPED', elementId, length: text.length };
      },
      clickUiElement: async (targetId, elementId) => {
        w.calls.push(['click', elementId]);
        if (w.clickBehaviour === 'refused') return { status: 'STALE_ELEMENT' };
        const sent = elementId === 'el_send' && (w.clickBehaviour === 'send' || w.clickBehaviour === 'failed-sent');
        if (sent) {
          w.messages[w.open].push([w.composer[w.open], '12:00']);
          w.composer[w.open] = '';
        }
        return w.clickBehaviour.startsWith('failed') ? { status: 'FAILED', code: 'TIMEOUT' } : { status: 'CLICKED', elementId };
      },
      // anything else must never be used by the write path
      sendUiKey: () => { throw new Error('keys must never be sent'); },
      typeIntoUiElement: () => { throw new Error('value typing must never be used'); },
      closeWindow: () => { throw new Error('close must never be called'); },
    };
  }

  // ---- direct UIA reader fake (raw tree)
  reader() {
    const w = this;
    return {
      readTree: async () => {
        w.calls.push(['read']);
        const nodes = [];
        const add = (role, name, depth, parent) => { nodes.push({ role, name, depth, parent, rect: null }); return nodes.length - 1; };
        const root = add('Window', 'WhatsApp', 0, -1);
        const container = add('Group', '', 1, root);
        for (const [text, time] of w.messages[w.open]) {
          const bubble = add('Group', '', 4, add('DataItem', '', 3, add('Group', '', 2, container)));
          add('Text', text, 6, add('Group', '', 5, bubble));
          add('Text', time, 6, add('Group', '', 5, bubble));
        }
        const bar = add('Group', '', 1, root);
        add('Button', 'SYNTH-ATTACH', 2, bar);
        add('Button', 'SYNTH-EMOJI', 3, add('Group', '', 2, bar));
        const edit = add('Edit', `${w.core()} ile sohbet`, 3, add('Group', '', 2, bar));
        add('Text', w.composer[w.open] || ' ', 5, add('Group', '', 4, edit));
        let parent = add('Group', '', 2, bar);
        for (const [role, name] of w.slot()) parent = add(role, name, nodes[parent].depth + 1, parent);
        return { status: 'OK', nodes, truncated: false };
      },
    };
  }
}

function setup(mutate = () => {}) {
  const world = new World();
  mutate(world);
  const clock = new FakeClock();
  const skill = createWhatsAppSendSkill({
    readService: world.readService(),
    bridge: world.bridge(),
    reader: world.reader(),
    options: { log: (l) => world.logs.push(l), sleep: async () => {}, verifyAttempts: 3, verifyIntervalMs: 1, settleMs: 0 },
  });
  const { runtime, router } = createActionRuntime({ scheduler: clock, skills: [skill] });
  return { world, clock, skill, runtime, router };
}
const input = (over = {}) => ({ chatRef: REF_A, recipientTitle: TITLE_A, text: TEXT, ...over });
const uiCalls = (world) => world.calls.filter(([k]) => ['type', 'click', 'openChat'].includes(k));
const clicks = (world) => world.calls.filter(([k, id]) => k === 'click' && id === 'el_send');

async function proposeConfirmExecute(ctx, inp = input()) {
  const proposal = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: inp, origin: { kind: 'test' } });
  assert.equal(proposal.ok, true, proposal.errorMessage);
  const confirmed = ctx.runtime.confirm(proposal.actionId, 'APPROVED', { fingerprint: proposal.requestFingerprint });
  assert.equal(confirmed.ok, true, confirmed.errorMessage);
  const executed = await ctx.runtime.execute(proposal.actionId);
  return { proposal, executed, result: ctx.skill.resultFor(String(proposal.actionId)) };
}

// ------------------------------------------------------------------ recipient resolution

test('recipient resolution: exact match eligible; missing => NOT_FOUND; duplicates => AMBIGUOUS (never first match)', async () => {
  const w = new World();
  const svc = w.readService();
  const ok = await resolveSendInput(svc, 'synth beta', TEXT);
  assert.deepEqual(ok, { status: 'RESOLVED', input: { chatRef: REF_B, recipientTitle: TITLE_B, text: TEXT } });
  assert.deepEqual(await resolveSendInput(svc, 'Nobody Synth', TEXT), { status: 'NOT_FOUND' });
  w.chats.set('wa_chat_cccccccccccccccc', TITLE_B);
  assert.deepEqual(await resolveSendInput(svc, TITLE_B, TEXT), { status: 'AMBIGUOUS', candidates: 2 });
  assert.deepEqual(await resolveSendInput(svc, TITLE_A, 'a\nb'), { status: 'REJECTED', code: 'INVALID_INPUT' });
  assert.equal(w.calls.length, 0, 'resolution never opens, types or clicks');
});

test('message text is plain, single-line and bounded; input validation rejects everything else without echoing it', () => {
  assert.equal(parseMessageText('  Merhaba, nasılsın? (test) 2+2=4 ✓ @#&*  ').text, 'Merhaba, nasılsın? (test) 2+2=4 ✓ @#&*');
  for (const bad of ['', '   ', 'a\nb', 'a\r\nb', '{ENTER}', 'a~', '^c', '%x', 'x'.repeat(1001), 'a\u0000', 'a‮', 42, null, undefined]) assert.equal(parseMessageText(bad).ok, false, JSON.stringify(bad)?.slice(0, 20));
  assert.equal(parseMessageText('x'.repeat(1000)).ok, true);
  const secret = 'SYNTH-SECRET-BODY\nline';
  for (const bad of [null, [], { chatRef: 'nope', recipientTitle: TITLE_A, text: TEXT }, input({ text: secret }), input({ recipientTitle: '' }), { ...input(), extra: 1 }]) {
    const v = validateSendInput(bad);
    assert.equal(v.ok, false);
    assert.ok(!v.message.includes('SYNTH-SECRET'), 'validation messages never echo the text');
  }
  assert.equal(titleCore('Synth Alpha (Sen)'), 'Synth Alpha');
});

// ------------------------------------------------------------------ confirmation (existing Action Engine)

test('send is EXTERNAL_WRITE and requires the Action Engine confirmation; the preview is exact', async () => {
  const ctx = setup();
  const proposal = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input(), origin: { kind: 'test' } });
  assert.equal(proposal.state, 'WAITING_CONFIRMATION');
  assert.equal(proposal.risk, 'EXTERNAL_WRITE');
  assert.equal(proposal.requiresConfirmation, true);
  assert.deepEqual(proposal.preview.details, ['WhatsApp', `Alıcı: ${TITLE_A}`, `Mesaj: ${TEXT}`]);
  assert.equal(proposal.requestFingerprint, requestFingerprint(WHATSAPP_SEND_SKILL_ID, '1.0.0', input()));
  assert.ok(proposal.confirmationExpiresAt > ctx.clock.now());
  assert.equal(uiCalls(ctx.world).length, 0, 'proposing touches nothing');

  const unconfirmed = await ctx.runtime.execute(proposal.actionId);
  assert.equal(unconfirmed.errorCode, 'CONFIRMATION_MISSING');
  assert.equal(uiCalls(ctx.world).length, 0, 'no chat opened, nothing typed or clicked without confirmation');
});

test('a wrong fingerprint, another action\'s approval, or a denial never authorizes this send', async () => {
  const ctx = setup();
  const a = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input(), origin: { kind: 'test' } });
  const b = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input({ text: 'SYNTH other text' }), origin: { kind: 'test' } });
  assert.notEqual(a.requestFingerprint, b.requestFingerprint);

  const wrong = ctx.runtime.confirm(a.actionId, 'APPROVED', { fingerprint: b.requestFingerprint });
  assert.equal(wrong.errorCode, 'CONFIRMATION_MISMATCH');
  ctx.runtime.confirm(b.actionId, 'APPROVED', { fingerprint: b.requestFingerprint });
  assert.equal((await ctx.runtime.execute(a.actionId)).errorCode, 'CONFIRMATION_MISSING', 'B\'s approval does not carry over to A');
  assert.equal(uiCalls(ctx.world).length, 0);

  const c = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input({ text: 'SYNTH third' }), origin: { kind: 'test' } });
  ctx.runtime.confirm(c.actionId, 'DENIED');
  assert.equal((await ctx.runtime.execute(c.actionId)).ok, false);
  assert.equal(clicks(ctx.world).length, 0);
});

test('expired confirmation: a late approval or a late execution never sends', async () => {
  const ctx = setup();
  const p = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input(), origin: { kind: 'test' } });
  ctx.clock.advance(p.confirmationExpiresAt - ctx.clock.now() + 1);
  assert.equal(ctx.runtime.confirm(p.actionId, 'APPROVED', { fingerprint: p.requestFingerprint }).errorCode, 'CONFIRMATION_EXPIRED');

  const q = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input({ text: 'SYNTH later' }), origin: { kind: 'test' } });
  ctx.runtime.confirm(q.actionId, 'APPROVED', { fingerprint: q.requestFingerprint });
  ctx.clock.advance(q.confirmationExpiresAt - ctx.clock.now() + 1);
  const late = await ctx.runtime.execute(q.actionId);
  assert.equal(late.errorCode, 'CONFIRMATION_EXPIRED');
  assert.equal(uiCalls(ctx.world).length, 0);
});

test('a message modified after confirmation cannot be sent with that approval (input is frozen and fingerprinted)', async () => {
  const ctx = setup();
  const original = input();
  const p = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: original, origin: { kind: 'test' } });
  original.text = 'SYNTH tampered after proposal';
  original.chatRef = REF_B;
  ctx.runtime.confirm(p.actionId, 'APPROVED', { fingerprint: p.requestFingerprint });
  const res = await ctx.runtime.execute(p.actionId);
  assert.equal(res.ok, true);
  assert.deepEqual(ctx.world.messages[REF_A].at(-1), [TEXT, '12:00'], 'the approved text went to the approved chat');
  assert.equal(ctx.world.messages[REF_B].length, 0);

  const edited = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input({ text: 'SYNTH edited' }), origin: { kind: 'test' } });
  assert.equal(ctx.runtime.confirm(edited.actionId, 'APPROVED', { fingerprint: p.requestFingerprint }).errorCode, 'CONFIRMATION_MISMATCH');
  assert.equal(fingerprint({ skillId: WHATSAPP_SEND_SKILL_ID, skillVersion: '1.0.0', input: input() }), p.requestFingerprint);
});

// ------------------------------------------------------------------ execution safety

test('happy path: exact chat, composer bound to the title, typed, read back, one click, SENT_VERIFIED', async () => {
  const ctx = setup();
  const { executed, result } = await proposeConfirmExecute(ctx);
  assert.equal(executed.ok, true);
  assert.deepEqual(result, { status: 'SENT_VERIFIED' });
  assert.deepEqual(ctx.world.calls.filter(([k]) => k !== 'read' && k !== 'snapshot'), [['openChat', REF_A], ['type', 'el_edit', TEXT.length], ['click', 'el_send']]);
  assert.equal(ctx.world.messages[REF_A].filter(([t]) => t === TEXT).length, 1, 'exactly one message');
  // receipts and logs carry no content
  const everything = JSON.stringify({ receipt: executed.receipt, logs: ctx.world.logs });
  assert.ok(!everything.includes('SYNTH-WRITE-BODY') && !everything.includes('Synth Alpha'), everything);
  assert.ok(ctx.world.logs.some((l) => l === '[WHATSAPP] send status=SENT_VERIFIED'));
});

test('exactly once: duplicate and concurrent execute replay the receipt; the skill ledger blocks a second run', async () => {
  const ctx = setup();
  const { proposal } = await proposeConfirmExecute(ctx);
  const again = await ctx.runtime.execute(proposal.actionId);
  assert.equal(again.replayed, true);
  const p2 = await ctx.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input({ text: 'SYNTH concurrent' }), origin: { kind: 'test' } });
  ctx.runtime.confirm(p2.actionId, 'APPROVED', { fingerprint: p2.requestFingerprint });
  const [x, y] = await Promise.all([ctx.runtime.execute(p2.actionId), ctx.runtime.execute(p2.actionId)]);
  assert.ok(x.replayed || y.replayed);
  assert.equal(clicks(ctx.world).length, 2, 'one click per approved action, never more');
  // even calling the skill directly again with the same action id never reaches the UI
  const before = ctx.world.calls.length;
  const direct = await ctx.skill.execute(input(), { actionId: proposal.actionId, signal: new AbortController().signal });
  assert.equal(direct.status, 'FAILED');
  assert.equal(ctx.world.calls.length, before);
});

test('stale chatRef and cross-chat identity are rejected before anything is typed', async () => {
  const stale = setup((w) => w.chats.delete(REF_A));
  const s = await proposeConfirmExecute(stale);
  assert.deepEqual(s.result, { status: 'NOT_SENT', reason: 'STALE_CHAT', draftMayRemain: false });
  const cross = setup();
  const c = await proposeConfirmExecute(cross, input({ chatRef: REF_B })); // title says A, ref points at B
  assert.deepEqual(c.result, { status: 'NOT_SENT', reason: 'CHAT_MISMATCH', draftMayRemain: false });
  const renamed = setup();
  const p = await renamed.runtime.propose({ skillId: WHATSAPP_SEND_SKILL_ID, input: input(), origin: { kind: 'test' } });
  renamed.world.chats.set(REF_A, 'Synth Someone Else'); // identity changed after confirmation
  renamed.runtime.confirm(p.actionId, 'APPROVED', { fingerprint: p.requestFingerprint });
  await renamed.runtime.execute(p.actionId);
  assert.equal(renamed.skill.resultFor(String(p.actionId)).reason, 'CHAT_MISMATCH');
  for (const ctx of [stale, cross, renamed]) assert.equal(ctx.world.calls.filter(([k]) => k === 'type' || k === 'click').length, 0);
});

test('unverified conversation or a composer not bound to the approved title is never typed into', async () => {
  const unverified = setup((w) => { w.openVerification = 'UNVERIFIED'; });
  assert.equal((await proposeConfirmExecute(unverified)).result.reason, 'CONVERSATION_UNVERIFIED');
  // the wrong chat is actually open behind the scenes: composer carries B's title, not A's
  const ws = setup((w) => { w.readService = function () { const base = World.prototype.readService.call(this); return { ...base, openChat: async (ref) => { this.calls.push(['openChat', ref]); this.open = REF_B; return { status: 'OPENED', verification: 'VERIFIED' }; } }; }; });
  assert.equal((await proposeConfirmExecute(ws)).result.reason, 'COMPOSER_NOT_FOUND');
  assert.equal(ws.world.composer[REF_B], '', 'nothing typed into another chat');
  for (const ctx of [unverified, ws]) assert.equal(ctx.world.calls.filter(([k]) => k === 'type' || k === 'click').length, 0);
});

test('the search Edit is never the composer; an owner draft is never overwritten', async () => {
  const nodes = simpleFromUia((await new World().reader().readTree()).nodes);
  const analysis = analyzeComposer(nodes, TITLE_A);
  assert.equal(analysis.ok, true);
  assert.equal(nodes[analysis.edit].name, 'Synth Alpha ile sohbet');
  assert.equal(analyzeComposer(nodes, 'Unrelated Synth').ok, false, 'no composer for a title that is not open');
  const draft = setup((w) => { w.composer[REF_A] = 'SYNTH owner draft'; });
  const d = await proposeConfirmExecute(draft);
  assert.deepEqual(d.result, { status: 'NOT_SENT', reason: 'COMPOSER_NOT_EMPTY', draftMayRemain: false });
  assert.equal(draft.world.composer[REF_A], 'SYNTH owner draft');
});

test('wrong foreground cannot receive text: NOT_SENT, nothing clicked', async () => {
  const ctx = setup((w) => { w.foreground = false; });
  const { result } = await proposeConfirmExecute(ctx);
  assert.deepEqual(result, { status: 'NOT_SENT', reason: 'NOT_FOREGROUND', draftMayRemain: false });
  assert.equal(clicks(ctx.world).length, 0);
});

test('typed text must read back EXACTLY before the send button is touched', async () => {
  for (const [behaviour, reason] of [['mangle', 'COMPOSER_TEXT_MISMATCH'], ['fail', 'TYPE_FAILED']]) {
    const ctx = setup((w) => { w.typeBehaviour = behaviour; });
    const { result } = await proposeConfirmExecute(ctx);
    assert.equal(result.status, 'NOT_SENT');
    assert.equal(result.reason, reason);
    assert.equal(result.draftMayRemain, true);
    assert.equal(ctx.world.calls.filter(([k]) => k === 'click').length, 0, behaviour);
  }
});

test('the send button must be proven by the empty->text state change; otherwise nothing is clicked', async () => {
  const ctx = setup((w) => { w.sendAlwaysVisible = true; });
  const { result } = await proposeConfirmExecute(ctx);
  assert.equal(result.reason, 'SEND_BUTTON_UNCHANGED');
  assert.equal(ctx.world.calls.filter(([k]) => k === 'click').length, 0);
  // pure decision checks
  const nodes = [{ role: 'Button', name: 'A', parent: -1 }, { role: 'Button', name: 'B', parent: -1, enabled: false }];
  assert.deepEqual(decideSendButton(nodes, { ok: true, edit: 0, text: 'x', trailingButtons: [] }, []), { ok: false, reason: 'SEND_BUTTON_NOT_FOUND' });
  assert.deepEqual(decideSendButton(nodes, { ok: true, edit: 0, text: 'x', trailingButtons: [0, 1] }, []), { ok: false, reason: 'SEND_BUTTON_AMBIGUOUS' });
  assert.deepEqual(decideSendButton(nodes, { ok: true, edit: 0, text: 'x', trailingButtons: [1] }, ['A']), { ok: false, reason: 'SEND_BUTTON_DISABLED' });
  assert.deepEqual(decideSendButton(nodes, { ok: true, edit: 0, text: 'x', trailingButtons: [0] }, ['A']), { ok: false, reason: 'SEND_BUTTON_UNCHANGED' });
});

test('uncertain click results are never retried; verification failure never resends', async () => {
  const unverified = setup((w) => { w.clickBehaviour = 'clicked-nothing'; });
  assert.deepEqual((await proposeConfirmExecute(unverified)).result, { status: 'SENT_UNVERIFIED' });
  assert.equal(clicks(unverified.world).length, 1);

  const uncertain = setup((w) => { w.clickBehaviour = 'failed-nothing'; });
  const u = await proposeConfirmExecute(uncertain);
  assert.deepEqual(u.result, { status: 'SEND_UNCERTAIN' });
  assert.equal(u.executed.ok, false);
  assert.equal(clicks(uncertain.world).length, 1, 'no retry after an uncertain send');
  assert.equal((await uncertain.runtime.execute(u.proposal.actionId)).replayed, true, 'the action cannot be re-run');
  assert.equal(clicks(uncertain.world).length, 1);

  const actuallySent = setup((w) => { w.clickBehaviour = 'failed-sent'; });
  assert.deepEqual((await proposeConfirmExecute(actuallySent)).result, { status: 'SENT_VERIFIED' }, 'the reader is the judge');
  assert.equal(actuallySent.world.messages[REF_A].filter(([t]) => t === TEXT).length, 1);

  const refused = setup((w) => { w.clickBehaviour = 'refused'; });
  assert.deepEqual((await proposeConfirmExecute(refused)).result, { status: 'NOT_SENT', reason: 'SEND_REFUSED', draftMayRemain: true });
});

test('verification counts NEW exact messages only: an identical older message does not fake a success', async () => {
  const ctx = setup((w) => { w.messages[REF_A].push([TEXT, '09:00']); w.clickBehaviour = 'clicked-nothing'; });
  assert.deepEqual((await proposeConfirmExecute(ctx)).result, { status: 'SENT_UNVERIFIED' });
  const ok = setup((w) => { w.messages[REF_A].push([TEXT, '09:00']); });
  assert.deepEqual((await proposeConfirmExecute(ok)).result, { status: 'SENT_VERIFIED' });
});

// ------------------------------------------------------------------ privacy / isolation (static)

test('static: the write path never uses keys, value typing, close, clipboard, OCR, network or storage', () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const code = strip(fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappWriteService.ts'), 'utf8'));
  assert.ok(!/sendUiKey|closeWindow|\.typeIntoUiElement\(|clipboard|screenshot|ocr\b|fetch\(|https?:|writeFile|readFileSync|localStorage|console\.log\([^)]*text/i.test(code));
  assert.deepEqual([...code.matchAll(/this\.#bridge\.(\w+)\(/g)].map((m) => m[1]).sort(), ['clickUiElement', 'getUiSnapshot', 'getUiSnapshot', 'typeIntoUiElementByKeyboard']);
  assert.equal([...code.matchAll(/this\.#bridge\.clickUiElement\(/g)].length, 1, 'exactly one click site');
  assert.ok(!/from '\.\.\/(memory|brain|geminiLiveService|main|preload)/.test(code), 'no memory/brain/Gemini imports');
  assert.ok(!/\$\{input\.text\}|\$\{text\}/.test(code.replace(/details: \[[^\]]*\]/, '')), 'the text is interpolated only into the preview');
  const model = strip(fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappWriteModel.ts'), 'utf8'));
  assert.ok(!/console|log\(/.test(model));
});

test('WhatsApp write is not wired into Gemini, main, the renderer or memory', () => {
  for (const file of ['electron/geminiLiveService.ts', 'electron/actionTools.ts', 'electron/main.ts', 'electron/preload.ts']) {
    assert.ok(!/whatsapp/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} must not reference WhatsApp`);
  }
  for (const dir of ['electron/memory', 'electron/brain']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter((x) => String(x).endsWith('.ts'))) {
      assert.ok(!/whatsapp/i.test(fs.readFileSync(path.join(ROOT, dir, String(f)), 'utf8')), `${dir}/${f}`);
    }
  }
});
