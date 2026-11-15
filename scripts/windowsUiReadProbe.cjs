/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.0C1 — manual Windows UI READ probe (disposable window only, READ-ONLY).
//
// Creates one throwaway window "ARVEX-UI-READ-PROBE-<nonce>" containing:
//   Label "ARVEX Label", Textbox "hello arvex", a password box (planted secret), Button "Test Button".
// The button and the textbox have tripwires: any click or edit renames the window
// (INTERACTED-CLICK / INTERACTED-TYPED), so the probe can prove nothing was interacted with.
// It then snapshots the UI, finds each control, reads the textbox, and cleans up.
//
// Backend location: ARVEX_WINDOWS_BACKEND_PATH, or (dev only) <home>/Tools/ARVEX-Windows-Backend/server/.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createWindowsBridge } = require('../dist-electron/electron/windowsBridge/index.js');

const SECRET = 'S3cretProbeValue';

const FORM_SCRIPT = `param([string]$Title = 'ARVEX-UI-READ-PROBE')
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form
$f.Text = $Title
$f.Width = 460
$f.Height = 320
$f.StartPosition = 'CenterScreen'

$label = New-Object System.Windows.Forms.Label
$label.Text = 'ARVEX Label'
$label.Left = 20; $label.Top = 20; $label.Width = 300
$f.Controls.Add($label)

$tb = New-Object System.Windows.Forms.TextBox
$tb.AccessibleName = 'ARVEX Textbox'
$tb.Text = 'hello arvex'
$tb.Left = 20; $tb.Top = 55; $tb.Width = 300
$f.Controls.Add($tb)

$pw = New-Object System.Windows.Forms.TextBox
$pw.AccessibleName = 'ARVEX Password'
$pw.UseSystemPasswordChar = $true
$pw.Text = '${SECRET}'
$pw.Left = 20; $pw.Top = 90; $pw.Width = 300
$f.Controls.Add($pw)

$btn = New-Object System.Windows.Forms.Button
$btn.Text = 'Test Button'
$btn.Left = 20; $btn.Top = 130; $btn.Width = 140
$f.Controls.Add($btn)

# Interaction tripwires: any click / edit changes the window title.
$btn.Add_Click({ $f.Text = 'INTERACTED-CLICK' })
$tb.Add_TextChanged({ $f.Text = 'INTERACTED-TYPED' })

[System.Windows.Forms.Application]::Run($f)
`;

const nonce = crypto.randomBytes(3).toString('hex');
const TITLE = `ARVEX-UI-READ-PROBE-${nonce}`;

const results = [];
function check(label, pass, detail) {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  return pass;
}
const only = (matches) => (matches.length === 1 ? matches[0] : null);

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-ui-probe-'));
  const formPath = path.join(dir, 'form.ps1');
  fs.writeFileSync(formPath, FORM_SCRIPT, 'utf8');

  const bridge = createWindowsBridge({
    allowDevFallback: true,
    log: () => {},
    approvedApps: [{
      appId: 'ui-read-probe',
      displayName: 'UI read probe window',
      programPath: 'powershell.exe',
      launchArguments: `-NoProfile -STA -WindowStyle Hidden -File "${formPath}" -Title ${TITLE}`,
      processNames: ['powershell'],
      titleContains: TITLE,
    }],
  });

  let targetId = null;
  let exitCode = 0;
  const everythingReturned = []; // to prove the planted secret never comes back

  try {
    await bridge.connect();
    console.log('WINDOWS BACKEND CONNECTED');

    const tools = (await bridge.listTools()).map((t) => t.name).sort();
    console.log(`backend tools: ${tools.join(', ')}`);
    const interactive = ['ui_click', 'ui_type', 'ui_select', 'ui_batch', 'ui_macro', 'ui_read', 'ui_find', 'keyboard_control', 'mouse_control', 'clipboard', 'process', 'screenshot_control', 'file_open', 'file_save'];
    check('no interaction/OCR/process tool is enabled', tools.join(',') === 'app,ui_snapshot,window_management' && !tools.some((t) => interactive.includes(t)));

    const opened = await bridge.openApplication('ui-read-probe');
    if (!check('disposable UI window appears and resolves to a targetId', opened.status === 'OPENED', opened.status)) throw new Error('window did not open');
    targetId = opened.target.targetId;
    console.log(`targetId: ${targetId}`);

    // 3. snapshot
    const snap = await bridge.getUiSnapshot(targetId);
    everythingReturned.push(snap);
    check('snapshot succeeds and is bounded', snap.status === 'OK' && snap.snapshot.elementCount >= 5 && snap.snapshot.truncated === false,
      snap.status === 'OK' ? `${snap.snapshot.elementCount} elements, truncated=${snap.snapshot.truncated}` : snap.status);
    if (snap.status === 'OK') {
      const compact = snap.snapshot.elements.filter((e) => e.name).slice(0, 8).map((e) => `${e.role}:"${e.name}"`).join(', ');
      console.log(`  tree (named elements): ${compact}`);
      check('element ids are opaque (el_…) and never raw backend ids', snap.snapshot.elements.every((e) => /^el_[0-9a-f]{16}$/.test(e.elementId)));
    }

    // 4. label
    const labelRes = await bridge.findUiElements(targetId, { name: 'ARVEX Label' });
    everythingReturned.push(labelRes);
    const label = labelRes.status === 'OK' ? only(labelRes.matches) : null;
    check('label found correctly', !!label && label.role === 'Text' && label.name === 'ARVEX Label', label ? `${label.role} "${label.name}"` : labelRes.status);

    // 5. textbox
    const boxRes = await bridge.findUiElements(targetId, { name: 'ARVEX Textbox', role: 'Edit' });
    everythingReturned.push(boxRes);
    const box = boxRes.status === 'OK' ? only(boxRes.matches) : null;
    check('textbox found correctly', !!box && box.role === 'Edit', box ? `${box.role} "${box.name}"` : boxRes.status);

    // 6. read textbox value (fresh observation of the exact target)
    if (box) {
      const read = await bridge.readUiElement(targetId, box.elementId);
      everythingReturned.push(read);
      check('"hello arvex" read correctly', read.status === 'OK' && read.element.value === 'hello arvex', read.status === 'OK' ? `value="${read.element.value}"` : read.status);
    }

    // 7. password box: value must never come back
    const pwRes = await bridge.findUiElements(targetId, { nameContains: 'Password' });
    everythingReturned.push(pwRes);
    const pw = pwRes.status === 'OK' ? only(pwRes.matches) : null;
    check('password control reported as isPassword with no value', !!pw && pw.isPassword === true && pw.value === undefined, pw ? `isPassword=${pw.isPassword} value=${pw.value === undefined ? '(withheld)' : 'LEAKED'}` : pwRes.status);
    if (pw) everythingReturned.push(await bridge.readUiElement(targetId, pw.elementId));

    // 8. button
    const btnRes = await bridge.findUiElements(targetId, { name: 'Test Button', role: 'Button' });
    everythingReturned.push(btnRes);
    const btn = btnRes.status === 'OK' ? only(btnRes.matches) : null;
    check('button found correctly', !!btn && btn.role === 'Button', btn ? `${btn.role} "${btn.name}"` : btnRes.status);

    // multiple candidates are returned honestly, not collapsed to one (both edit boxes match)
    const multi = await bridge.findUiElements(targetId, { role: 'Edit', nameContains: 'ARVEX' });
    everythingReturned.push(multi);
    check('a broad find returns all candidates (no silent first pick)', multi.status === 'OK' && multi.totalMatches === 2 && multi.matches.length === 2,
      multi.status === 'OK' ? `${multi.matches.length} candidates: ${multi.matches.map((m) => m.name).join(' | ')}` : multi.status);

    // the planted secret must not appear anywhere in anything the bridge returned
    check('planted password value never appears in any result', !JSON.stringify(everythingReturned).includes(SECRET));

    // 9. nothing was interacted with
    const windows = await bridge.listWindows();
    const tripped = windows.filter((w) => w.title.startsWith('INTERACTED'));
    check('nothing was clicked or typed (tripwires intact)', tripped.length === 0 && windows.some((w) => w.title === TITLE),
      tripped.length ? `window renamed to "${tripped[0].title}"` : 'window title unchanged');
    if (box) {
      const again = await bridge.readUiElement(targetId, box.elementId);
      check('textbox value unchanged after all reads', again.status === 'OK' && again.element.value === 'hello arvex');
    }
  } catch (error) {
    exitCode = 1;
    console.error(`PROBE ERROR: ${error && error.code ? error.code : ''} ${error && error.message ? error.message : error}`);
  } finally {
    // 10. cleanup: exact target first; then adopt-by-unique-title for a failed-closed open.
    if (targetId) {
      try {
        const r = await bridge.closeWindow(targetId);
        if (r.status !== 'CLOSED' && r.status !== 'STALE_TARGET') console.log(`cleanup: ${r.status}`);
      } catch { /* best effort */ }
    }
    try {
      const left = (await bridge.listWindows()).filter((w) => w.title.includes(nonce));
      console.log(left.length === 0 ? 'cleanup: probe window closed' : `cleanup WARNING: ${left.length} probe window(s) remain`);
      if (left.length > 0) exitCode = 1;
    } catch { /* ignore */ }
    await bridge.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('DISCONNECTED');
  }

  const failed = results.filter((r) => !r).length;
  const pass = failed === 0 && exitCode === 0;
  console.log(pass ? `\nUI READ PROBE PASS (${results.length} checks)` : `\nUI READ PROBE FAIL (${failed} failed check(s))`);
  process.exit(pass ? 0 : 1);
}

main();
