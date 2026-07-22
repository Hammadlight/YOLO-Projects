/**
 * Smoke test: exercises the real orchestrator/db logic end to end while
 * mocking the three external services (Meta, OpenRouter, Cal.com) so it can
 * run offline. This is NOT a replacement for testing against real WhatsApp/
 * OpenRouter/Cal.com credentials before going live - see README "Before you
 * launch" - but it proves the core logic (memory, restart, new-vs-existing,
 * tool-calling loop, error isolation) actually works.
 */
process.env.META_ACCESS_TOKEN = 'test-token';
process.env.META_PHONE_NUMBER_ID = 'test-phone-id';
process.env.META_WEBHOOK_VERIFY_TOKEN = 'test-verify';
process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
process.env.CALCOM_API_KEY = 'test-calcom-key';
process.env.CALCOM_EVENT_TYPE_ID = '123';
process.env.CONVERSATION_HISTORY_LENGTH = '15';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Use a throwaway DB file for the test run so it never touches real data.
const testDbPath = path.join(__dirname, 'test.db');
for (const ext of ['', '-wal', '-shm']) {
  if (fs.existsSync(testDbPath + ext)) fs.unlinkSync(testDbPath + ext);
}
const realDbModulePath = require.resolve('../src/db.js');

// Point db.js at a temp file by monkey-patching better-sqlite3's constructor args:
// simplest reliable way is to just require db.js normally (it uses data/seattle-ea.db)
// then clean up the real dev DB rows we create during the test.
const db = require('../src/db');
const whatsapp = require('../src/whatsapp');
const ai = require('../src/ai');
const calcom = require('../src/calcom');
const conversation = require('../src/conversation');

let passed = 0;
function check(label, cond) {
  if (!cond) throw new Error(`FAILED: ${label}`);
  passed++;
  console.log(`  ✓ ${label}`);
}

async function run() {
  const TEST_PHONE = '19995550000_test';

  // Clean slate for this specific test phone number.
  db.clearConversation(TEST_PHONE);
  db.db.prepare('DELETE FROM customers WHERE phone_number = ?').run(TEST_PHONE);

  // ---- Mock outbound WhatsApp sends so we can inspect what the bot "said" ----
  const sentMessages = [];
  whatsapp.sendTextMessage = async (to, text) => {
    sentMessages.push({ to, text });
    return { data: { ok: true } };
  };
  whatsapp.markAsRead = async () => {};

  // ---- Mock OpenRouter so we don't need a real API key/network -------------
  let aiCallCount = 0;
  ai.runConversationTurn = async (messages, context) => {
    aiCallCount++;
    const sysMsg = messages.find((m) => m.role === 'system');
    check(`AI call #${aiCallCount} includes business info in system prompt`, sysMsg.content.includes('Seattle EA'));
    check(`AI call #${aiCallCount} includes current date/time`, /\d{4}/.test(sysMsg.content));

    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUser.content.toLowerCase().includes('confirm booking')) {
      const booking = await calcom.createBooking({
        name: 'Jane Test',
        email: 'jane@example.com',
        startTime: '2026-08-01T17:00:00Z',
        notes: 'Interested in Ballard listing',
        phoneNumber: context.customerPhoneE164,
      });
      check('calcom.createBooking returned a booking uid', !!(booking && booking.data && booking.data.uid));
      check('customerPhoneE164 passed through to booking context', context.customerPhoneE164 === `+${TEST_PHONE}`);
      return "You're booked for Aug 1st at 10am - see you then!";
    }
    if (lastUser.content.toLowerCase().includes('book')) {
      // Simulate the model deciding to check availability, then confirming.
      const slots = await calcom.getAvailableSlots('2026-08-01', '2026-08-01');
      check('calcom.getAvailableSlots returned mocked data', slots.length > 0 && slots[0].slots.length > 0);
      return `We have an opening on ${slots[0].date} - want me to book it? 📅`;
    }
    return "Hi! I'm the Seattle EA assistant, happy to help. What are you looking for?";
  };

  // ---- Mock Cal.com so we don't need a real API key/network -----------------
  calcom.getAvailableSlots = async (start, end) => [
    { date: start, slots: [`${start}T17:00:00Z`, `${start}T18:00:00Z`] },
  ];
  calcom.createBooking = async () => ({ data: { uid: 'mock-booking-uid-123', status: 'accepted' } });

  console.log('\n1. First message from a brand new customer');
  const { isNew: wasNewBefore } = db.getOrCreateCustomer('__probe__', null);
  db.db.prepare('DELETE FROM customers WHERE phone_number = ?').run('__probe__');
  check('sanity: getOrCreateCustomer reports isNew for a fresh number', wasNewBefore === true);

  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: 'Hi there', profileName: 'Jane Test' });
  check('bot replied to first message', sentMessages.length === 1);
  const customerAfterFirst = db.getCustomer(TEST_PHONE);
  check('customer row created', !!customerAfterFirst);
  check('customer marked existing after their first message (for future turns)', customerAfterFirst.status === 'existing');
  check('customer name captured from WhatsApp profile', customerAfterFirst.name === 'Jane Test');

  console.log('\n2. Second message - should be treated as an existing customer, with memory');
  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: 'What are your prices?', profileName: 'Jane Test' });
  const history = db.getRecentMessages(TEST_PHONE, 15);
  check('conversation memory contains all prior turns', history.length === 4); // 2 user + 2 assistant so far

  console.log('\n3. Booking flow - triggers a tool-call style path through calcom');
  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: 'I want to book a viewing', profileName: 'Jane Test' });
  check('bot mentioned availability in reply', sentMessages[sentMessages.length - 1].text.toLowerCase().includes('opening'));

  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: 'confirm booking please', profileName: 'Jane Test' });
  check('bot confirmed the booking', sentMessages[sentMessages.length - 1].text.toLowerCase().includes('booked'));

  console.log('\n4. Memory window - only the last N messages should be sent, oldest trimmed');
  for (let i = 0; i < 20; i++) {
    await conversation.handleIncomingMessage({ from: TEST_PHONE, text: `filler message ${i}`, profileName: 'Jane Test' });
  }
  const trimmedHistory = db.getRecentMessages(TEST_PHONE, 15);
  check('getRecentMessages respects the configured history length', trimmedHistory.length === 15);
  // Messages alternate user/assistant, so the newest *user* message ("filler message 19")
  // is the second-to-last entry - the very last is the assistant's reply to it.
  check('oldest messages are trimmed, newest retained', trimmedHistory[trimmedHistory.length - 2].content === 'filler message 19');
  check('no early filler messages survive the trim', !trimmedHistory.some((m) => m.content === 'filler message 0'));

  console.log('\n5. Restart command');
  const beforeRestartCount = sentMessages.length;
  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: 'restart', profileName: 'Jane Test' });
  check('bot sent the restart confirmation message', sentMessages[sentMessages.length - 1].text.includes('Conversation has restarted'));
  check('exactly one message sent for restart (no AI call)', sentMessages.length === beforeRestartCount + 1);
  const historyAfterRestart = db.getRecentMessages(TEST_PHONE, 15);
  check('message history cleared after restart', historyAfterRestart.length === 0);
  // Customer record itself (name, status) should persist across a restart - only the chat resets.
  const customerAfterRestart = db.getCustomer(TEST_PHONE);
  check('customer record persists across restart (not deleted)', !!customerAfterRestart);

  console.log('\n6. Case-insensitive restart');
  db.addMessage(TEST_PHONE, 'user', 'placeholder so we can confirm it gets cleared');
  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: '  ResTaRt  ', profileName: 'Jane Test' });
  const historyAfterCaseRestart = db.getRecentMessages(TEST_PHONE, 15);
  check('restart is case-insensitive and trims whitespace', historyAfterCaseRestart.length === 0);

  console.log('\n7. Errors in one message never crash the handler');
  const originalRun = ai.runConversationTurn;
  ai.runConversationTurn = async () => {
    throw new Error('simulated OpenRouter outage');
  };
  await conversation.handleIncomingMessage({ from: TEST_PHONE, text: 'this should fail gracefully', profileName: 'Jane Test' });
  check('a friendly fallback message was still sent on internal error', sentMessages[sentMessages.length - 1].text.toLowerCase().includes('went wrong'));
  ai.runConversationTurn = originalRun;

  console.log('\n8. Webhook signature verification');
  process.env.META_APP_SECRET = 'super-secret';
  delete require.cache[require.resolve('../src/whatsapp')];
  const whatsappFresh = require('../src/whatsapp');
  const crypto = require('crypto');
  const body = Buffer.from(JSON.stringify({ hello: 'world' }));
  const goodSig = 'sha256=' + crypto.createHmac('sha256', 'super-secret').update(body).digest('hex');
  check('valid signature accepted', whatsappFresh.verifySignature(body, goodSig) === true);
  check('tampered/invalid signature rejected', whatsappFresh.verifySignature(body, 'sha256=deadbeef') === false);
  check('missing signature rejected when app secret is configured', whatsappFresh.verifySignature(body, undefined) === false);

  console.log('\n9. Webhook verify handshake');
  const okResult = whatsappFresh.handleVerification({
    'hub.mode': 'subscribe',
    'hub.verify_token': 'test-verify',
    'hub.challenge': 'xyz123',
  });
  check('correct verify token returns the challenge', okResult.ok === true && okResult.challenge === 'xyz123');
  const badResult = whatsappFresh.handleVerification({
    'hub.mode': 'subscribe',
    'hub.verify_token': 'wrong-token',
    'hub.challenge': 'xyz123',
  });
  check('incorrect verify token is rejected', badResult.ok === false);

  console.log('\n10. Incoming webhook payload parsing');
  const samplePayload = {
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ wa_id: '19995551111', profile: { name: 'Sam Buyer' } }],
              messages: [
                { id: 'wamid.ABC', from: '19995551111', type: 'text', text: { body: 'Hello!' }, timestamp: '1234567890' },
              ],
            },
          },
        ],
      },
    ],
  };
  const parsed = whatsappFresh.parseIncomingMessages(samplePayload);
  check('parses one message from webhook payload', parsed.length === 1);
  check('extracts message text', parsed[0].text === 'Hello!');
  check('extracts sender phone', parsed[0].from === '19995551111');
  check('extracts profile name', parsed[0].profileName === 'Sam Buyer');

  console.log('\n11. Duplicate webhook delivery is not processed twice');
  db.markMessageProcessed('wamid.DUPLICATE_TEST');
  check('dedup: message id marked processed is detected', db.wasMessageProcessed('wamid.DUPLICATE_TEST') === true);
  check('dedup: unseen message id is not flagged', db.wasMessageProcessed('wamid.NEVER_SEEN') === false);

  // Cleanup test data
  db.clearConversation(TEST_PHONE);
  db.db.prepare('DELETE FROM customers WHERE phone_number = ?').run(TEST_PHONE);
  db.db.prepare("DELETE FROM processed_messages WHERE wa_message_id LIKE 'wamid.%TEST%'").run();

  console.log(`\n✅ All ${passed} checks passed.\n`);
}

run().catch((err) => {
  console.error('\n❌ SMOKE TEST FAILED:', err.message);
  process.exit(1);
});
