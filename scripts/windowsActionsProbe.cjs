/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.0B — manual Windows bridge ACTIONS probe (disposable windows only).
//
// Opens two throwaway WinForms windows (unique titles, no files, no dialogs), then proves:
//   OPEN / RESOLVE -> targetId
//   FOCUS          -> exact target becomes foreground
//   WRONG-FOREGROUND TEST -> focus window B, close window A by its stored targetId
//                            -> A closes, B stays alive and foreground
// Everything it opened is closed again at the end. It never touches any other window.
//
// Backend location: ARVEX_WINDOWS_BACKEND_PATH, or (dev only) <home>/Tools/ARVEX-Windows-Backend/server/.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createWindowsBridge } = require('../dist-electron/electron/windowsBridge/index.js');

const FORM_SCRIPT = `param([string]$Title = 'ARVEX-PROBE')
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form
$f.Text = $Title
$f.Width = 420
$f.Height = 180
$f.StartPosition = 'CenterScreen'
[System.Windows.Forms.Application]::Run($f)
`;

const nonce = crypto.randomBytes(3).toString('hex');
const titleOf = (letter) => `ARVEX-PROBE-${letter}-${nonce}`;

function probeApp(dir, letter) {
  return {
    appId: `probe-${letter.toLowerCase()}`,
    displayName: `Probe ${letter}`,
    programPath: 'powershell.exe',
    launchArguments: `-NoProfile -STA -WindowStyle Hidden -File "${path.join(dir, 'form.ps1')}" -Title ${titleOf(letter)}`,
    processNames: ['powershell'],
    titleContains: titleOf(letter),
  };
}

const results = [];
function check(label, pass, detail) {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  return pass;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-probe-'));
  fs.writeFileSync(path.join(dir, 'form.ps1'), FORM_SCRIPT, 'utf8');

  const bridge = createWindowsBridge({
    allowDevFallback: true,
    approvedApps: [probeApp(dir, 'A'), probeApp(dir, 'B')],
    log: () => {}, // keep probe output focused; bridge diagnostics are covered by unit tests
  });
  const opened = [];
  let exitCode = 0;

  try {
    await bridge.connect();
    console.log('WINDOWS BACKEND CONNECTED');

    // 1. OPEN / RESOLVE
    const a = await bridge.openApplication('probe-a');
    if (!check('open disposable window A', a.status === 'OPENED', a.status)) throw new Error('A did not open');
    opened.push(a.target.targetId);
    const b = await bridge.openApplication('probe-b');
    if (!check('open disposable window B', b.status === 'OPENED', b.status)) throw new Error('B did not open');
    opened.push(b.target.targetId);
    console.log(`targetIds: A=${a.target.targetId} B=${b.target.targetId}`);
    check('targetIds are distinct and opaque', a.target.targetId !== b.target.targetId && /^win_[0-9a-f]{16}$/.test(a.target.targetId));

    // 2. FOCUS A -> exact target becomes foreground
    const focusA = await bridge.focusWindow(a.target.targetId);
    const fgA = await bridge.getForegroundWindow();
    check('focus A -> A is foreground', focusA.status === 'FOCUSED' && !!fgA && fgA.title === titleOf('A'), `${focusA.status}, foreground="${fgA ? fgA.title : 'none'}"`);

    // 3. WRONG-FOREGROUND TEST: B becomes foreground, then close A by its stored id
    const focusB = await bridge.focusWindow(b.target.targetId);
    const fgB = await bridge.getForegroundWindow();
    check('focus B -> B is foreground', focusB.status === 'FOCUSED' && !!fgB && fgB.title === titleOf('B'), `${focusB.status}, foreground="${fgB ? fgB.title : 'none'}"`);

    const closeA = await bridge.closeWindow(a.target.targetId);
    check('close A by stored targetId while B is foreground', closeA.status === 'CLOSED', closeA.status);

    const windows = await bridge.listWindows();
    check('A is gone', !windows.some((w) => w.title === titleOf('A')));
    check('B is still open', windows.some((w) => w.title === titleOf('B')));
    const fgAfter = await bridge.getForegroundWindow();
    check('B is still the foreground window', !!fgAfter && fgAfter.title === titleOf('B'), `foreground="${fgAfter ? fgAfter.title : 'none'}"`);

    // 4. duplicate close is safe
    const again = await bridge.closeWindow(a.target.targetId);
    check('duplicate close of A is idempotent', again.status === 'CLOSED' && again.alreadyClosed === true, again.status);
    const stale = await bridge.focusWindow(a.target.targetId);
    check('focus of closed A fails closed', stale.status === 'STALE_TARGET', stale.status);
  } catch (error) {
    exitCode = 1;
    console.error(`PROBE ERROR: ${error && error.code ? error.code : ''} ${error && error.message ? error.message : error}`);
  } finally {
    // Clean up everything this probe opened (B, and A if something above failed early).
    for (const targetId of opened) {
      try {
        const r = await bridge.closeWindow(targetId);
        if (r.status !== 'CLOSED' && r.status !== 'STALE_TARGET') console.log(`cleanup ${targetId}: ${r.status}`);
      } catch {
        // best effort
      }
    }
    // A failed-closed open (e.g. AMBIGUOUS) mints no target. The probe's own titles carry a unique
    // per-run nonce, so a single-match resolve is exact; adopt and close only those.
    for (const appId of ['probe-a', 'probe-b']) {
      try {
        const r = await bridge.resolveApplicationWindow(appId);
        if (r.status === 'RESOLVED') await bridge.closeWindow(r.target.targetId);
      } catch {
        // best effort
      }
    }
    try {
      const left = (await bridge.listWindows()).filter((w) => w.title.includes(nonce));
      console.log(left.length === 0 ? 'cleanup: no probe windows remain' : `cleanup WARNING: ${left.length} probe window(s) remain (titles contain ${nonce})`);
      if (left.length > 0) exitCode = 1;
    } catch {
      // ignore
    }
    await bridge.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('DISCONNECTED');
  }

  const failed = results.filter((r) => !r).length;
  console.log(failed === 0 && exitCode === 0 ? `\nACTIONS PROBE PASS (${results.length} checks)` : `\nACTIONS PROBE FAIL (${failed} failed check(s))`);
  process.exit(failed === 0 && exitCode === 0 ? 0 : 1);
}

main();
