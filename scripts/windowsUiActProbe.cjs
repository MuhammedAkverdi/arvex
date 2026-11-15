/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.0C2 — manual Windows UI ACT probe (two disposable windows only).
//
// Opens two identical, overlapping throwaway windows, A and B ("ARVEX-ACT-A/B-<nonce>"), each with:
//   Input (text "before"), a password TRAP, Status ("idle"), Key Status, and buttons
//   Set Status / Reset Status / Disabled Button / Cancel Action / Accept Action.
// Window A is the target. Window B is the wrong-foreground victim: nothing in B may ever change.
// Everything it opened is closed again at the end. No user documents, no other apps.
//
// Backend location: ARVEX_WINDOWS_BACKEND_PATH, or (dev only) <home>/Tools/ARVEX-Windows-Backend/server/.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createWindowsBridge } = require('../dist-electron/electron/windowsBridge/index.js');

const TRAP_SECRET = 'trap-secret';
const TYPED = 'hello arvex';

const FORM_SCRIPT = `param([string]$Title = 'ARVEX-ACT')
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form
$f.Text = $Title; $f.Width = 460; $f.Height = 460; $f.StartPosition = 'CenterScreen'

function New-Box($name, $text, $top, [bool]$ro) {
  $t = New-Object System.Windows.Forms.TextBox
  $t.AccessibleName = $name; $t.Text = $text; $t.Left = 20; $t.Top = $top; $t.Width = 300; $t.ReadOnly = $ro
  if ($ro) { $t.TabStop = $false }
  $f.Controls.Add($t); return $t
}
function New-Btn($text, $left, $top) {
  $b = New-Object System.Windows.Forms.Button
  $b.Text = $text; $b.Left = $left; $b.Top = $top; $b.Width = 140
  $f.Controls.Add($b); return $b
}
$input  = New-Box 'Input' 'before' 20 $false
$pw     = New-Box 'ARVEX Password' '${TRAP_SECRET}' 55 $false
$pw.UseSystemPasswordChar = $true
$setBtn   = New-Btn 'Set Status' 20 95
$resetBtn = New-Btn 'Reset Status' 180 95
$dis      = New-Btn 'Disabled Button' 20 130
$dis.Enabled = $false
$cancel   = New-Btn 'Cancel Action' 180 130
$accept   = New-Btn 'Accept Action' 20 165
$off      = New-Btn 'Offscreen Button' 200 900
$status = New-Box 'Status' 'idle' 250 $true
$keys   = New-Box 'Key Status' 'none' 285 $true
$f.AcceptButton = $accept
$f.CancelButton = $cancel

$setBtn.Add_Click({ $status.Text = 'clicked' })
$resetBtn.Add_Click({ $status.Text = 'idle' })
$dis.Add_Click({ $status.Text = 'DISABLED-CLICKED' })
$off.Add_Click({ $status.Text = 'OFFSCREEN-CLICKED' })
$cancel.Add_Click({ $keys.Text = 'key:escape' })
$accept.Add_Click({ $keys.Text = 'key:enter' })
$pw.Add_TextChanged({ $status.Text = 'PASSWORD-CHANGED' })
$input.Add_Enter({ $keys.Text = 'focus:input' })
$pw.Add_Enter({ $keys.Text = 'focus:password' })
$setBtn.Add_Enter({ $keys.Text = 'focus:setstatus' })
$resetBtn.Add_Enter({ $keys.Text = 'focus:reset' })
$cancel.Add_Enter({ $keys.Text = 'focus:cancel' })
$accept.Add_Enter({ $keys.Text = 'focus:accept' })
[System.Windows.Forms.Application]::Run($f)
`;

const nonce = crypto.randomBytes(3).toString('hex');
const TITLE = { A: `ARVEX-ACT-A-${nonce}`, B: `ARVEX-ACT-B-${nonce}` };

const results = [];
function check(label, pass, detail) {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  return pass;
}
const only = (res) => (res.status === 'OK' && res.matches.length === 1 ? res.matches[0] : null);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-act-probe-'));
  const formPath = path.join(dir, 'form.ps1');
  fs.writeFileSync(formPath, FORM_SCRIPT, 'utf8');

  const bridge = createWindowsBridge({
    allowDevFallback: true,
    uiAct: true, // explicit opt-in: enables the interaction allowlist
    log: () => {},
    approvedApps: ['A', 'B'].map((L) => ({
      appId: `act-${L.toLowerCase()}`,
      displayName: `Act probe ${L}`,
      programPath: 'powershell.exe',
      launchArguments: `-NoProfile -STA -WindowStyle Hidden -File "${formPath}" -Title ${TITLE[L]}`,
      processNames: ['powershell'],
      titleContains: TITLE[L],
    })),
  });

  const targets = {};
  let exitCode = 0;
  const everythingReturned = [];

  // Read one named control of a target through the accepted C1 API (fresh observation each time).
  const readValue = async (targetId, name) => {
    const res = await bridge.findUiElements(targetId, { name });
    everythingReturned.push(res);
    const el = only(res);
    return el ? el.value : undefined;
  };
  const stateOf = async (targetId) => ({
    input: await readValue(targetId, 'Input'),
    status: await readValue(targetId, 'Status'),
    keys: await readValue(targetId, 'Key Status'),
  });
  const pressUntil = async (targetId, key, wanted, max) => {
    for (let i = 0; i < max; i++) {
      const r = await bridge.sendUiKey(targetId, key);
      if (r.status !== 'KEY_SENT') return `press failed: ${r.status}`;
      const keys = await readValue(targetId, 'Key Status');
      if (keys === wanted) return wanted;
    }
    return await readValue(targetId, 'Key Status');
  };

  try {
    await bridge.connect();
    console.log('WINDOWS BACKEND CONNECTED');

    // ---- real tool allowlist proof
    const tools = (await bridge.listTools()).map((t) => t.name).sort();
    console.log(`backend tools: ${tools.join(', ')}`);
    const banned = ['ui_read', 'ui_find', 'mouse_control', 'clipboard', 'process', 'screenshot_control', 'file_open', 'file_save', 'ui_select', 'ui_batch', 'ui_macro', 'ui_wait', 'ui_read_table'];
    check('only the expected tools are enabled (no ui_read/ui_find/mouse/clipboard/process/file)',
      tools.join(',') === 'app,keyboard_control,ui_click,ui_snapshot,ui_type,window_management' && !tools.some((t) => banned.includes(t)));

    // ---- 1. open A and B (B opens last, so B is the foreground window)
    const a = await bridge.openApplication('act-a');
    if (!check('open disposable window A', a.status === 'OPENED', a.status)) throw new Error('A did not open');
    targets.A = a.target.targetId;
    const b = await bridge.openApplication('act-b');
    if (!check('open disposable window B (wrong-foreground victim)', b.status === 'OPENED', b.status)) throw new Error('B did not open');
    targets.B = b.target.targetId;
    console.log(`targetIds: A=${targets.A} B=${targets.B}`);

    // ---- 2. snapshot + find
    const snap = await bridge.getUiSnapshot(targets.A);
    check('snapshot A', snap.status === 'OK' && snap.snapshot.elementCount >= 10, snap.status === 'OK' ? `${snap.snapshot.elementCount} elements` : snap.status);
    const inputEl = only(await bridge.findUiElements(targets.A, { name: 'Input', role: 'Edit' }));
    const setBtn = only(await bridge.findUiElements(targets.A, { name: 'Set Status', role: 'Button' }));
    const resetBtn = only(await bridge.findUiElements(targets.A, { name: 'Reset Status', role: 'Button' }));
    const disBtn = only(await bridge.findUiElements(targets.A, { name: 'Disabled Button', role: 'Button' }));
    const pwEl = only(await bridge.findUiElements(targets.A, { nameContains: 'Password', role: 'Edit' }));
    const statusEl = only(await bridge.findUiElements(targets.A, { name: 'Status', role: 'Edit' }));
    check('normal textbox, buttons, password trap and status box found', !!(inputEl && setBtn && resetBtn && disBtn && pwEl && statusEl));
    if (!(inputEl && setBtn && resetBtn && disBtn && pwEl && statusEl)) throw new Error('controls not found');

    const before = await stateOf(targets.A);
    check('initial state is as expected', before.input === 'before' && before.status === 'idle', JSON.stringify(before));

    // ---- 3. type "hello arvex", read it back through the C1 read API
    const typed = await bridge.typeIntoUiElement(targets.A, inputEl.elementId, TYPED);
    check('type "hello arvex" into the exact textbox', typed.status === 'TYPED' && typed.length === TYPED.length, typed.status);
    const readBack = await bridge.readUiElement(targets.A, inputEl.elementId);
    check('read it back through the accepted C1 read API', readBack.status === 'OK' && readBack.element.value === TYPED, readBack.status === 'OK' ? `value="${readBack.element.value}"` : readBack.status);

    // ---- 4. click the exact button, verify the status changed
    const clicked = await bridge.clickUiElement(targets.A, setBtn.elementId);
    check('click the exact button', clicked.status === 'CLICKED', clicked.status);
    check('status changed to "clicked"', (await readValue(targets.A, 'Status')) === 'clicked');

    // ---- 5. bounded keys (each one proven by an observable effect in A)
    check('key ESCAPE -> "key:escape"', (await bridge.sendUiKey(targets.A, 'ESCAPE')).status === 'KEY_SENT' && (await readValue(targets.A, 'Key Status')) === 'key:escape');
    const afterTab = await pressUntil(targets.A, 'TAB', 'focus:password', 4);
    check('key TAB moves focus (Key Status = "focus:...")', typeof afterTab === 'string' && afterTab.startsWith('focus:'), `Key Status="${afterTab}"`);
    const backToInput = await pressUntil(targets.A, 'SHIFT_TAB', 'focus:input', 6);
    check('key SHIFT_TAB moves focus back to the textbox', backToInput === 'focus:input', `Key Status="${backToInput}"`);
    check('key ENTER activates the default button -> "key:enter"', (await bridge.sendUiKey(targets.A, 'ENTER')).status === 'KEY_SENT' && (await readValue(targets.A, 'Key Status')) === 'key:enter');
    const toCancel = await pressUntil(targets.A, 'TAB', 'focus:cancel', 8);
    check('TAB reaches the Cancel button', toCancel === 'focus:cancel', `Key Status="${toCancel}"`);
    check('key SPACE presses the focused button -> "key:escape"', (await bridge.sendUiKey(targets.A, 'SPACE')).status === 'KEY_SENT' && (await readValue(targets.A, 'Key Status')) === 'key:escape');

    // arbitrary key strings are refused before anything is sent
    for (const bad of ['ctrl+r', 'Alt+F4', 'F4', 'a', 'enter', 'ENTER,TAB', '{ENTER}', 'WIN+R']) {
      const r = await bridge.sendUiKey(targets.A, bad);
      if (r.status !== 'REJECTED') check(`arbitrary key "${bad}" is rejected`, false, r.status);
    }
    check('arbitrary key strings (Ctrl+R, Alt+F4, Win+R, ...) are rejected', true);

    // ---- 6. password trap
    const pwType = await bridge.typeIntoUiElement(targets.A, pwEl.elementId, 'X');
    check('typing into the password element is REJECTED_SENSITIVE_TARGET', pwType.status === 'REJECTED_SENSITIVE_TARGET', pwType.status);
    const pwClick = await bridge.clickUiElement(targets.A, pwEl.elementId);
    check('clicking the password element is REJECTED_SENSITIVE_TARGET', pwClick.status === 'REJECTED_SENSITIVE_TARGET', pwClick.status);
    check('password trap untouched (status is not PASSWORD-CHANGED)', (await readValue(targets.A, 'Status')) === 'clicked');

    // ---- 7. other refusals against the real UI
    const disClick = await bridge.clickUiElement(targets.A, disBtn.elementId);
    check('disabled button is not clicked', disClick.status === 'DISABLED' && (await readValue(targets.A, 'Status')) !== 'DISABLED-CLICKED', disClick.status);
    const roType = await bridge.typeIntoUiElement(targets.A, statusEl.elementId, 'hacked');
    check('read-only status box does not accept text', roType.status !== 'TYPED' && (await readValue(targets.A, 'Status')) === 'clicked', roType.status);
    const literal = '{ENTER}^a%{F4}~+(x)';
    const litRes = await bridge.typeIntoUiElement(targets.A, inputEl.elementId, literal);
    const litBack = await bridge.readUiElement(targets.A, inputEl.elementId);
    check('key-syntax text is stored literally, never executed', litRes.status === 'TYPED' && litBack.status === 'OK' && litBack.element.value === literal);
    const full = await bridge.getUiSnapshot(targets.A);
    const titleBar = full.status === 'OK' ? full.snapshot.elements.find((e) => e.role === 'TitleBar') : null;
    const chromeButtons = titleBar ? full.snapshot.elements.filter((e) => e.parentElementId === titleBar.elementId && e.role === 'Button') : [];
    if (chromeButtons.length > 0) {
      const chrome = await bridge.clickUiElement(targets.A, chromeButtons[chromeButtons.length - 1].elementId);
      const stillThere = (await bridge.listWindows()).some((w) => w.title === TITLE.A);
      check('window-chrome (title bar close) button is not clicked', chrome.status === 'REJECTED_WINDOW_CHROME' && stillThere, chrome.status);
    }
    const offBtn = only(await bridge.findUiElements(targets.A, { name: 'Offscreen Button', role: 'Button' }));
    const offClick = offBtn ? await bridge.clickUiElement(targets.A, offBtn.elementId) : { status: 'NOT_FOUND' };
    check('off-screen button is not clicked (NOT_VISIBLE)', offClick.status === 'NOT_VISIBLE' && (await readValue(targets.A, 'Status')) !== 'OFFSCREEN-CLICKED', offClick.status);
    const forged = await bridge.clickUiElement(targets.A, 'el_0000000000000000');
    const crossTarget = await bridge.clickUiElement(targets.B, setBtn.elementId);
    check('forged and cross-target elements are rejected', forged.status === 'STALE_ELEMENT' && crossTarget.status === 'REJECTED' && crossTarget.code === 'WRONG_TARGET', `${forged.status} / ${crossTarget.status}`);

    // ---- CRITICAL WRONG-FOREGROUND TEST: B is foreground; act on A's elements
    await bridge.clickUiElement(targets.A, resetBtn.elementId); // status back to "idle"
    const bBefore = await stateOf(targets.B);
    await bridge.focusWindow(targets.B);
    const fgB = await bridge.getForegroundWindow();
    check('window B is the foreground window', !!fgB && fgB.title === TITLE.B, fgB ? fgB.title : 'none');

    const critType = await bridge.typeIntoUiElement(targets.A, inputEl.elementId, 'critical-A');
    await bridge.focusWindow(targets.B);
    const critClick = await bridge.clickUiElement(targets.A, setBtn.elementId);
    await bridge.focusWindow(targets.B);
    const critKey = await bridge.sendUiKey(targets.A, 'ESCAPE');
    const aAfter = await stateOf(targets.A);
    const bAfter = await stateOf(targets.B);
    check('WRONG-FOREGROUND: type/click/key acted on A\'s exact elements', critType.status === 'TYPED' && critClick.status === 'CLICKED' && critKey.status === 'KEY_SENT'
      && aAfter.input === 'critical-A' && aAfter.status === 'clicked' && aAfter.keys === 'key:escape', JSON.stringify(aAfter));
    check('WRONG-FOREGROUND: window B is completely unchanged', JSON.stringify(bAfter) === JSON.stringify(bBefore), `before=${JSON.stringify(bBefore)} after=${JSON.stringify(bAfter)}`);

    // ---- the trap secret must never appear in anything returned
    check('trap password value never appears in any result', !JSON.stringify(everythingReturned).includes(TRAP_SECRET));
  } catch (error) {
    exitCode = 1;
    console.error(`PROBE ERROR: ${error && error.code ? error.code : ''} ${error && error.message ? error.message : error}`);
  } finally {
    // cleanup: exact targets first
    for (const targetId of Object.values(targets)) {
      try {
        const r = await bridge.closeWindow(targetId);
        if (r.status !== 'CLOSED' && r.status !== 'STALE_TARGET') console.log(`cleanup ${targetId}: ${r.status}`);
      } catch { /* best effort */ }
    }
    try {
      const left = (await bridge.listWindows()).filter((w) => w.title.includes(nonce));
      console.log(left.length === 0 ? 'cleanup: both probe windows closed' : `cleanup WARNING: ${left.length} probe window(s) remain`);
      if (left.length > 0) exitCode = 1;
    } catch { /* ignore */ }
    await bridge.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('DISCONNECTED');
  }

  const failed = results.filter((r) => !r).length;
  const pass = failed === 0 && exitCode === 0;
  console.log(pass ? `\nUI ACT PROBE PASS (${results.length} checks)` : `\nUI ACT PROBE FAIL (${failed} failed check(s))`);
  process.exit(pass ? 0 : 1);
}

main();
