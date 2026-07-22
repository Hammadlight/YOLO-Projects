require('dotenv').config();
const express = require('express');
const whatsapp = require('./whatsapp');
const conversation = require('./conversation');
const db = require('./db');

const REQUIRED_ENV = [
  'META_ACCESS_TOKEN',
  'META_PHONE_NUMBER_ID',
  'META_WEBHOOK_VERIFY_TOKEN',
  'OPENROUTER_API_KEY',
  'CALCOM_API_KEY',
  'CALCOM_EVENT_TYPE_ID',
];

function checkEnv() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.warn(
      `⚠️  Missing environment variables: ${missing.join(', ')}\n` +
        `The server will start, but requests that need them will fail until they're set in .env`
    );
  }
}
checkEnv();

const app = express();

// Keep the raw body around for webhook signature verification, while still parsing JSON.
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.get('/', (req, res) => res.status(200).send('Seattle EA WhatsApp assistant is running.'));

app.get('/health', (req, res) => res.status(200).json({ status: 'ok', time: new Date().toISOString() }));

// --- Meta webhook verification (one-time setup handshake) --------------------
app.get('/webhook', (req, res) => {
  const result = whatsapp.handleVerification(req.query);
  if (result.ok) {
    return res.status(200).send(result.challenge);
  }
  return res.sendStatus(403);
});

// --- Meta webhook: inbound messages ------------------------------------------
app.post('/webhook', (req, res) => {
  // Respond immediately - Meta expects a fast 200 and will retry aggressively
  // (with duplicate deliveries) if we take too long or error out.
  res.sendStatus(200);

  const signature = req.get('X-Hub-Signature-256');
  if (!whatsapp.verifySignature(req.rawBody, signature)) {
    console.warn('Rejected webhook payload with invalid signature.');
    return;
  }

  let incoming;
  try {
    incoming = whatsapp.parseIncomingMessages(req.body);
  } catch (err) {
    console.error('Failed to parse incoming webhook payload:', err.message);
    return;
  }

  for (const msg of incoming) {
    if (db.wasMessageProcessed(msg.waMessageId)) continue; // Meta retry - already handled
    db.markMessageProcessed(msg.waMessageId);

    whatsapp.markAsRead(msg.waMessageId);

    if (msg.text === null) {
      // Unsupported message type (image, audio, location, etc.)
      whatsapp
        .sendTextMessage(msg.from, "I can only read text messages right now 🙏 Could you type your question instead?")
        .catch((err) => console.error('Failed to send unsupported-type reply:', err.message));
      continue;
    }

    conversation
      .handleIncomingMessage({
        from: msg.from,
        text: msg.text,
        profileName: msg.profileName,
        waMessageId: msg.waMessageId,
      })
      .catch((err) => console.error('Unhandled error processing message:', err));
  }
});

// Catch-all error handler so a thrown error in any route never crashes the process.
app.use((err, req, res, next) => {
  console.error('Express error handler caught:', err);
  if (!res.headersSent) res.sendStatus(500);
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Seattle EA WhatsApp assistant listening on port ${PORT}`);
});

// Belt-and-braces: never let an unexpected error kill a production process silently.
process.on('unhandledRejection', (reason) => console.error('Unhandled promise rejection:', reason));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

module.exports = server;
