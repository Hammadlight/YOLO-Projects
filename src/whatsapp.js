const axios = require('axios');
const crypto = require('crypto');

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v21.0';
const PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID;
const ACCESS_TOKEN = process.env.META_ACCESS_TOKEN;
const APP_SECRET = process.env.META_APP_SECRET;

const client = axios.create({
  baseURL: `https://graph.facebook.com/${GRAPH_VERSION}`,
  timeout: 15000,
  headers: {
    Authorization: `Bearer ${ACCESS_TOKEN}`,
    'Content-Type': 'application/json',
  },
});

/** Simple retry wrapper for transient network/5xx failures against the Graph API. */
async function withRetry(fn, { retries = 2, baseDelayMs = 500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err.response && err.response.status;
      const retryable = !status || status >= 500 || status === 429;
      if (!retryable || attempt === retries) break;
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

/** Sends a plain text message to a WhatsApp user. `to` is the E.164-ish number WhatsApp gave us (no leading +). */
async function sendTextMessage(to, text) {
  return withRetry(() =>
    client.post(`/${PHONE_NUMBER_ID}/messages`, {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text, preview_url: false },
    })
  );
}

/** Marks an inbound message as read (blue ticks) - good practice, purely cosmetic. */
async function markAsRead(waMessageId) {
  try {
    await client.post(`/${PHONE_NUMBER_ID}/messages`, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: waMessageId,
    });
  } catch (err) {
    // Non-critical - never let a read-receipt failure break message handling.
    console.warn('markAsRead failed:', err.message);
  }
}

/**
 * Verifies the X-Hub-Signature-256 header Meta sends on every webhook POST,
 * so we know the request genuinely came from Meta and not a spoofed caller.
 */
function verifySignature(rawBody, signatureHeader) {
  if (!APP_SECRET) return true; // allow running without this in local/dev testing
  if (!signatureHeader) return false;
  const expected =
    'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  } catch {
    return false; // length mismatch etc.
  }
}

/** Handles the GET /webhook verification handshake Meta performs on setup. */
function handleVerification(query) {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.META_WEBHOOK_VERIFY_TOKEN) {
    return { ok: true, challenge };
  }
  return { ok: false };
}

/**
 * Extracts the useful bits out of Meta's webhook payload.
 * Returns null if this payload doesn't contain an actual inbound text-ish message
 * (e.g. it's just a delivery/read status update, which we don't need to act on).
 */
function parseIncomingMessages(body) {
  const results = [];
  const entries = body.entry || [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const contacts = value.contacts || [];
      const messages = value.messages || [];
      for (const message of messages) {
        const contact = contacts.find((c) => c.wa_id === message.from) || contacts[0];
        let text = null;
        if (message.type === 'text') {
          text = message.text.body;
        } else if (message.type === 'button') {
          text = message.button.text;
        } else if (message.type === 'interactive') {
          const i = message.interactive;
          text = (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title) || null;
        }
        results.push({
          waMessageId: message.id,
          from: message.from, // phone number, no leading +
          profileName: contact && contact.profile ? contact.profile.name : null,
          type: message.type,
          text, // null for unsupported types (images, audio, etc.)
          timestamp: message.timestamp,
        });
      }
    }
  }
  return results;
}

module.exports = {
  sendTextMessage,
  markAsRead,
  verifySignature,
  handleVerification,
  parseIncomingMessages,
};
