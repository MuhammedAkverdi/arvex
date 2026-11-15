/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.2 — WhatsApp Desktop INSPECT probe (dev only, READ-ONLY, privacy-safe).
//
// Connects to the Windows bridge (read-only allowlist: no click/type/keyboard tool is even
// enabled), locates the running WhatsApp Desktop window (or opens it through the trusted registry),
// takes one bounded UI snapshot, and prints a SANITIZED STRUCTURAL summary.
//
// It prints roles, counts, depths, lengths and character-class masks ONLY. It never prints contact
// names, phone numbers, message text or previews. The only literal strings are generic UI labels
// from a fixed allowlist (e.g. "Sohbet listesi").
//
// Backend location: ARVEX_WINDOWS_BACKEND_PATH, or (dev only) <home>/Tools/ARVEX-Windows-Backend/server/.

const { createWindowsBridge } = require('../dist-electron/electron/windowsBridge/index.js');
const { WHATSAPP_APP, WHATSAPP_APP_ID, WHATSAPP_ROOT_PROCESS, formatSummary, summarizeTree } = require('../dist-electron/electron/whatsapp/index.js');

async function main() {
  const bridge = createWindowsBridge({ allowDevFallback: true, approvedApps: [WHATSAPP_APP], log: () => {} });
  let exitCode = 0;
  try {
    await bridge.connect();
    const tools = (await bridge.listTools()).map((t) => t.name).sort();
    console.log('WINDOWS BACKEND CONNECTED');
    console.log(`backend tools: ${tools.join(', ')}  (read-only: no click/type/keyboard tool enabled)`);

    // ---- identity
    const windows = await bridge.listWindows();
    const wa = windows.filter((w) => /whatsapp/i.test(w.processName) || /whatsapp/i.test(w.title));
    console.log('\nWhatsApp windows visible to the bridge:');
    for (const w of wa) console.log(`  process=${w.processName} titlePattern=${JSON.stringify(/^(\(\d+\)\s*)?whatsapp$/i.test(w.title) ? w.title.replace(/\d+/, 'N') : `<len ${w.title.length}>`)}`);
    const shell = windows.some((w) => w.processName.toLowerCase().replace(/\.exe$/, '') === WHATSAPP_ROOT_PROCESS);
    console.log(`native shell process (${WHATSAPP_ROOT_PROCESS}) present: ${shell}`);

    let resolved = await bridge.resolveApplicationWindow(WHATSAPP_APP_ID);
    if (resolved.status === 'NOT_FOUND') {
      console.log('no WhatsApp UI window yet -> opening through the trusted registry (protocol launch)...');
      const opened = await bridge.openApplication(WHATSAPP_APP_ID);
      console.log(`open status: ${opened.status}${opened.code ? ' ' + opened.code : ''}`);
      resolved = opened.target ? { status: 'RESOLVED', target: opened.target } : opened;
    }
    console.log(`resolve status: ${resolved.status}${resolved.candidates ? ' candidates=' + resolved.candidates : ''}`);
    if (resolved.status !== 'RESOLVED') throw new Error('WhatsApp target could not be uniquely resolved');
    const targetId = resolved.target.targetId;
    console.log(`target: origin=${resolved.target.origin} process=${resolved.target.processName}`);

    // ---- structure
    const started = Date.now();
    let snap = await bridge.getUiSnapshot(targetId);
    if (snap.status === 'FAILED') {
      // WhatsApp's WebView2 only exposes a UIA tree while its window is active: bring it forward once.
      console.log('snapshot failed while WhatsApp is in the background -> bringing the WhatsApp window forward and retrying once');
      await bridge.focusWindow(targetId);
      await new Promise((r) => setTimeout(r, 800));
      snap = await bridge.getUiSnapshot(targetId);
    }
    if (snap.status !== 'OK') throw new Error(`snapshot failed: ${snap.status}${snap.code ? ' ' + snap.code : ''}`);
    console.log(`\nUI snapshot (content view) took ${Date.now() - started}ms`);
    for (const line of formatSummary(summarizeTree(snap.snapshot.elements, snap.snapshot.truncated))) console.log(line);

    const summary = summarizeTree(snap.snapshot.elements, snap.snapshot.truncated);
    console.log('\nverdict:');
    if (!summary.chatList.visible) console.log('  - no chat list on screen (WhatsApp may show a conversation-only layout, a login screen, or a loading screen).');
    else console.log(`  - chat list recognized: ${summary.chatList.rows} visible chat rows.`);
    if (!summary.messageArea.recognized) console.log('  - message area NOT recognized by the current profile: send this summary (it is content-free) so the profile can be completed.');
    else console.log(`  - message area recognized: ${summary.messageArea.rows} message rows.`);
  } catch (error) {
    exitCode = 1;
    console.error(`INSPECT FAILED: ${error && error.message ? error.message : error}`);
  } finally {
    await bridge.disconnect();
    console.log('\nDISCONNECTED (nothing was clicked, typed or sent; no content was printed)');
  }
  process.exit(exitCode);
}

main();
