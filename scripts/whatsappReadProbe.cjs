/* eslint-disable @typescript-eslint/no-require-imports */
// ARVEX v0.5.2 — WhatsApp Desktop READ probe (human acceptance, INTERACTIVE, privacy-preserving).
//
// Reports only METADATA (counts, statuses, yes/no). It NEVER prints chat titles, contact names or
// message text on its own. You identify a harmless TEST chat yourself by typing its title; the
// title you type is used in memory only and is not printed or stored. At the very end it can show
// the single latest message ON SCREEN, only if you explicitly say yes.
//
// IMPORTANT: opening a chat in WhatsApp marks its messages as read for the other person. Use an
// owner-created harmless test chat (e.g. a chat with yourself or a test group).
//
// Nothing here can type, send or press keys: the read service has no such methods.

const readline = require('node:readline/promises');
const { createWhatsAppReadRuntime } = require('../dist-electron/electron/whatsapp/index.js');

async function main() {
  if (!process.stdin.isTTY) {
    console.error('This probe is interactive. Run it directly in a terminal: npm run whatsapp:read-probe');
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const yes = async (question) => /^y(es)?$/i.test((await rl.question(`${question} (y/N) `)).trim());
  const runtime = createWhatsAppReadRuntime({ bridge: { allowDevFallback: true, log: () => {} }, service: { log: () => {} } });
  const { service } = runtime;
  let exitCode = 0;

  try {
    await runtime.connect();
    console.log('WINDOWS BACKEND CONNECTED');

    const ensured = await service.ensureWhatsAppTarget();
    console.log(`1. WhatsApp detected: ${ensured.status === 'READY' ? 'yes' : `NO (${ensured.status}${ensured.code ? ' ' + ensured.code : ''})`}`);
    if (ensured.status !== 'READY') throw new Error('WhatsApp target not ready');

    const listed = await service.listVisibleChats();
    if (listed.status !== 'OK') {
      console.log(`2. visible chats: not available (${listed.status}${listed.code ? ' ' + listed.code : ''})`);
      console.log('   Bring WhatsApp to its chat list (wide window, no conversation-only layout) and run again.');
      throw new Error('chat list not readable');
    }
    const ambiguous = listed.chats.filter((c) => c.ambiguousTitle).length;
    console.log(`2. visible chats count = ${listed.chats.length}${listed.truncated ? ' (truncated)' : ''}; chats sharing a title with another visible chat: ${ambiguous}`);

    console.log('\n3. Choose a HARMLESS TEST chat that is visible in the list.');
    const wanted = (await rl.question('   Type its exact title (not printed or stored): ')).trim();
    const resolved = await service.resolveChatByName(wanted);
    console.log(`   resolve: ${resolved.status}${resolved.candidates ? ' candidates=' + resolved.candidates : ''}`);
    if (resolved.status !== 'RESOLVED') throw new Error('test chat not uniquely resolved');

    console.log('\nNOTE: opening this chat will mark its messages as read for the other person.');
    if (!(await yes('   Open this test chat now?'))) throw new Error('cancelled by owner');
    const opened = await service.openChat(resolved.chat.chatRef);
    console.log(`4. open chat: ${opened.status}${opened.verification ? ' verification=' + opened.verification : ''}${opened.reason ? ' reason=' + opened.reason : ''}${opened.code ? ' code=' + opened.code : ''}`);
    if (opened.status !== 'OPENED') throw new Error('chat not opened');

    const recent = await service.readRecentVisibleMessages(20);
    if (recent.status !== 'OK') {
      console.log(`5. messages: ${recent.status}`);
      console.log('   The message area is not recognized yet: run `npm run whatsapp:inspect` with this chat open and share its (content-free) output.');
      throw new Error('messages not readable');
    }
    const latest = await service.readLatestVisibleMessage();
    const readable = latest.status === 'OK' && latest.messages.length === 1 && typeof latest.messages[0].text === 'string' && latest.messages[0].text.length > 0;
    console.log(`5. latest message readable = ${readable ? 'yes' : 'no'}`);
    console.log(`   visible recent message count = ${recent.messages.length}${recent.truncated ? ' (truncated to the limit)' : ''}`);
    console.log(`   direction proven for ${recent.messages.filter((m) => m.direction !== 'unknown').length}/${recent.messages.length}; timestamp shown for ${recent.messages.filter((m) => m.timestampText).length}/${recent.messages.length}`);

    if (readable && (await yes('\n6. Show the latest message on screen once (it is not logged or stored)?'))) {
      console.log('   --- latest message (shown to you only) ---');
      console.log(`   ${latest.messages[0].text}`);
      console.log('   ------------------------------------------');
    }
  } catch (error) {
    exitCode = 1;
    console.error(`PROBE STOPPED: ${error && error.message ? error.message : error}`);
  } finally {
    rl.close();
    await runtime.disconnect();
    console.log('\nDISCONNECTED (nothing was typed, sent or stored)');
  }
  process.exit(exitCode);
}

main();
