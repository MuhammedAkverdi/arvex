/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.2 — WhatsApp CONVERSATION structural discovery (dev only, READ-ONLY, privacy-safe).
//
// PRECONDITION: YOU manually open a harmless test conversation in WhatsApp Desktop first.
// This probe never clicks a chat, never types, never presses keys, never opens or launches anything.
// It only takes ONE bounded content-view snapshot of the already-open WhatsApp window and prints
// structural diagnostics: roles, depths, counts, shapes, normalized centre ratios, lengths, booleans
// and character-class masks. It NEVER prints names, message text, timestamps, URLs or phone numbers.
// Edit values are never read.
//
// Backend location: ARVEX_WINDOWS_BACKEND_PATH, or (dev only) <home>/Tools/ARVEX-Windows-Backend/server/.

const { createWindowsBridge } = require('../dist-electron/electron/windowsBridge/index.js');
const { WHATSAPP_APP, WHATSAPP_APP_ID, analyzeConversation, formatConversationDiagnostics } = require('../dist-electron/electron/whatsapp/index.js');

const READ_ONLY_TOOLS = ['app', 'ui_snapshot', 'window_management'];

async function main() {
  const bridge = createWindowsBridge({
    allowDevFallback: true,
    approvedApps: [WHATSAPP_APP],
    layoutDiagnostics: true, // dev-only: normalized centre ratios. uiAct is NOT enabled.
    log: () => {},
  });
  let exitCode = 0;
  try {
    await bridge.connect();
    console.log('WINDOWS BACKEND CONNECTED');
    const tools = (await bridge.listTools()).map((t) => t.name).sort();
    console.log(`backend tools: ${tools.join(', ')}`);
    if (tools.join(',') !== READ_ONLY_TOOLS.join(',')) throw new Error('an unexpected backend tool is enabled: aborting (this probe must stay read-only)');
    console.log('read-only: no click / type / keyboard / mouse / ui_read / ui_find / clipboard / screenshot tool is enabled');

    // resolve only: never launch, never click
    const resolved = await bridge.resolveApplicationWindow(WHATSAPP_APP_ID);
    console.log(`WhatsApp window: ${resolved.status}${resolved.candidates ? ' candidates=' + resolved.candidates : ''}`);
    if (resolved.status !== 'RESOLVED') throw new Error('open WhatsApp Desktop manually, open a harmless test conversation, then run again');
    const targetId = resolved.target.targetId;

    let snap = await bridge.getUiDiagnosticSnapshot(targetId);
    if (snap.status === 'FAILED') {
      // WhatsApp's WebView2 only exposes a UIA tree while its window is active: bring it forward once (no click).
      console.log('snapshot failed while WhatsApp is in the background -> bringing the window forward and retrying once');
      await bridge.focusWindow(targetId);
      await new Promise((r) => setTimeout(r, 800));
      snap = await bridge.getUiDiagnosticSnapshot(targetId);
    }
    if (snap.status !== 'OK') throw new Error(`snapshot failed: ${snap.status}${snap.code ? ' ' + snap.code : ''}`);

    console.log('');
    for (const line of formatConversationDiagnostics(analyzeConversation(snap.elements, snap.layout, snap.truncated))) console.log(line);
  } catch (error) {
    exitCode = 1;
    console.error(`INSPECT-CONVERSATION FAILED: ${error && error.message ? error.message : error}`);
  } finally {
    await bridge.disconnect();
    console.log('\nDISCONNECTED (nothing was clicked, typed or sent; no content was printed)');
  }
  process.exit(exitCode);
}

main();
