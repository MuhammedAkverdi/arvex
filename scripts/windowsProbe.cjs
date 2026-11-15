/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.0A — manual, READ-ONLY Windows bridge probe.
// Connects, prints backend tool names, lists visible windows, prints the foreground window,
// disconnects. It never opens, closes, focuses, clicks or types anything.
//
// Backend location: set ARVEX_WINDOWS_BACKEND_PATH to the full path of Sbroenne.WindowsMcp.exe.
// If unset, the probe (dev only) tries <home>/Tools/ARVEX-Windows-Backend/server/Sbroenne.WindowsMcp.exe.

const { createWindowsBridge } = require('../dist-electron/electron/windowsBridge/index.js');

const compact = (w) => `${w.processName || '?'} | ${w.title || '(no title)'} | handle=${w.handle}`;

async function main() {
  const bridge = createWindowsBridge({ allowDevFallback: true });
  let exitCode = 0;
  try {
    await bridge.connect();
    console.log('WINDOWS BACKEND CONNECTED');

    const tools = await bridge.listTools();
    console.log(`tools: ${tools.map((t) => t.name).join(', ')}`);

    const windows = await bridge.listWindows();
    console.log(`visible windows (${windows.length}):`);
    for (const w of windows) console.log(`- ${compact(w)}`);

    const foreground = await bridge.getForegroundWindow();
    console.log('foreground:');
    console.log(foreground ? compact(foreground) : '(none)');
  } catch (error) {
    exitCode = 1;
    console.error(`PROBE FAILED: ${error && error.code ? error.code : 'UNKNOWN'} — ${error && error.message ? error.message : ''}`);
  } finally {
    await bridge.disconnect();
    console.log('DISCONNECTED');
  }
  process.exit(exitCode);
}

main();
