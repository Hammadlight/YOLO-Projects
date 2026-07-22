const fs = require('fs');
const path = require('path');

const db = require('./db');
const whatsapp = require('./whatsapp');
const ai = require('./ai');

const SYSTEM_PROMPT_PATH = path.join(__dirname, '..', 'system-prompt.txt');
const BUSINESS_DATA_PATH = path.join(__dirname, '..', 'config', 'business-data.json');
const HISTORY_LENGTH = parseInt(process.env.CONVERSATION_HISTORY_LENGTH || '15', 10);
const BUSINESS_TIMEZONE = process.env.BUSINESS_TIMEZONE || 'America/Los_Angeles';

/** Reads the editable prompt/business files fresh each time, so edits take effect without a restart. */
function loadBasePrompt() {
  return fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
}

function loadBusinessData() {
  return JSON.parse(fs.readFileSync(BUSINESS_DATA_PATH, 'utf8'));
}

function currentDateTimeString() {
  const now = new Date();
  const formatted = now.toLocaleString('en-US', {
    timeZone: BUSINESS_TIMEZONE,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${formatted} (${BUSINESS_TIMEZONE})`;
}

/** Builds the full system message sent to the model: rules + business facts + customer context + clock. */
function buildSystemMessage({ customer, isNew }) {
  const base = loadBasePrompt();
  const business = loadBusinessData();

  const customerBlock = isNew
    ? `# Current customer\nThis is a NEW customer - we have no prior history with them.`
    : `# Current customer\nThis is an EXISTING customer we've talked to before.\nName on file: ${customer.name || 'unknown - ask naturally if it comes up'}\nWhat we know so far: ${customer.summary || 'no summary yet'}`;

  const clockBlock = `# Current date & time\n${currentDateTimeString()}\nUse this to interpret relative dates the customer mentions ("tomorrow", "this weekend", etc.) and when calling the availability tool.`;

  const businessBlock = `# Business information (only use facts from here - never invent details)\n${JSON.stringify(business, null, 2)}`;

  return [base, customerBlock, clockBlock, businessBlock].join('\n\n---\n\n');
}

/** Converts a WhatsApp "from" number (digits only, e.g. 12065550148) into +E.164 format. */
function toE164(waPhone) {
  return waPhone.startsWith('+') ? waPhone : `+${waPhone}`;
}

/**
 * Main entry point: handles one inbound WhatsApp message end to end.
 * Never throws - all errors are caught and logged so one bad message can't crash the process
 * or take down the webhook handler for everyone else.
 */
async function handleIncomingMessage({ from, text, profileName, waMessageId }) {
  try {
    if (!text || !text.trim()) {
      await whatsapp.sendTextMessage(from, "Hi! I can help with questions about homes, pricing, or booking a viewing - what would you like to know? 🏡");
      return;
    }

    const trimmed = text.trim();

    // --- Restart command -------------------------------------------------
    if (trimmed.toLowerCase() === 'restart') {
      db.clearConversation(from);
      await whatsapp.sendTextMessage(from, '🔄 Conversation has restarted. How can I help you today?');
      return;
    }

    // --- Identify customer ---------------------------------------------
    // isNew = true only on this person's very first ever message. From their
    // second message onward (including later WhatsApp sessions/days), they're
    // treated as an existing customer with history.
    const { customer, isNew } = db.getOrCreateCustomer(from, profileName);
    if (isNew) db.markCustomerExisting(from); // so every future message sees them as existing
    if (profileName) db.updateCustomerName(from, profileName);

    // --- Build message history ---------------------------------------------
    db.addMessage(from, 'user', trimmed);
    const history = db.getRecentMessages(from, HISTORY_LENGTH);

    const systemMessage = { role: 'system', content: buildSystemMessage({ customer, isNew }) };
    const messages = [systemMessage, ...history.map((m) => ({ role: m.role, content: m.content }))];

    // --- Run the model (with tool-calling for availability/booking) --------
    const reply = await ai.runConversationTurn(messages, { customerPhoneE164: toE164(from) });

    db.addMessage(from, 'assistant', reply);
    await whatsapp.sendTextMessage(from, reply);
  } catch (err) {
    console.error('handleIncomingMessage failed:', err && err.stack ? err.stack : err);
    try {
      await whatsapp.sendTextMessage(
        from,
        "Sorry, something went wrong on our end. A member of our team will follow up with you shortly 🙏"
      );
    } catch (sendErr) {
      console.error('Failed to send fallback error message:', sendErr.message);
    }
  }
}

module.exports = { handleIncomingMessage, buildSystemMessage, currentDateTimeString };
