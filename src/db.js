const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite'); // built into Node >=22.5 - no native compilation, ever

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'seattle-ea.db'));
db.exec('PRAGMA journal_mode = WAL;'); // safer + faster under concurrent writes

db.exec(`
CREATE TABLE IF NOT EXISTS customers (
  phone_number   TEXT PRIMARY KEY,
  name           TEXT,
  status         TEXT NOT NULL DEFAULT 'new', -- 'new' | 'existing'
  summary        TEXT,                        -- rolling free-text summary of what we know
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  phone_number   TEXT NOT NULL,
  role           TEXT NOT NULL, -- 'user' | 'assistant'
  content        TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(phone_number, id);

CREATE TABLE IF NOT EXISTS appointments (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  phone_number        TEXT NOT NULL,
  name                TEXT,
  email               TEXT,
  notes               TEXT,
  calcom_booking_uid  TEXT,
  start_time          TEXT,
  end_time            TEXT,
  status              TEXT NOT NULL DEFAULT 'booked', -- 'booked' | 'cancelled'
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Prevents double-processing a WhatsApp message if Meta retries the webhook delivery
CREATE TABLE IF NOT EXISTS processed_messages (
  wa_message_id  TEXT PRIMARY KEY,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

/** Returns the customer row, or null if we've never seen this phone number. */
function getCustomer(phoneNumber) {
  return db.prepare('SELECT * FROM customers WHERE phone_number = ?').get(phoneNumber) || null;
}

/**
 * Ensures a customer row exists for this phone number.
 * Returns { customer, isNew } where isNew tells you whether this is
 * their very first time messaging (used for the "new vs existing" logic).
 */
function getOrCreateCustomer(phoneNumber, waProfileName) {
  const existing = getCustomer(phoneNumber);
  if (existing) return { customer: existing, isNew: false };

  db.prepare(
    `INSERT INTO customers (phone_number, name, status) VALUES (?, ?, 'new')`
  ).run(phoneNumber, waProfileName || null);

  return { customer: getCustomer(phoneNumber), isNew: true };
}

function markCustomerExisting(phoneNumber) {
  db.prepare(
    `UPDATE customers SET status = 'existing', updated_at = datetime('now') WHERE phone_number = ?`
  ).run(phoneNumber);
}

function updateCustomerName(phoneNumber, name) {
  if (!name) return;
  db.prepare(
    `UPDATE customers SET name = ?, updated_at = datetime('now') WHERE phone_number = ?`
  ).run(name, phoneNumber);
}

function updateCustomerSummary(phoneNumber, summary) {
  db.prepare(
    `UPDATE customers SET summary = ?, updated_at = datetime('now') WHERE phone_number = ?`
  ).run(summary, phoneNumber);
}

function addMessage(phoneNumber, role, content) {
  db.prepare(
    `INSERT INTO messages (phone_number, role, content) VALUES (?, ?, ?)`
  ).run(phoneNumber, role, content);
}

/** Returns the last N messages for a phone number, oldest first (ready to feed to the model). */
function getRecentMessages(phoneNumber, limit) {
  const rows = db.prepare(
    `SELECT role, content FROM messages WHERE phone_number = ? ORDER BY id DESC LIMIT ?`
  ).all(phoneNumber, limit);
  return rows.reverse();
}

/** Wipes conversation history for a phone number (used by the "restart" command). */
function clearConversation(phoneNumber) {
  db.prepare(`DELETE FROM messages WHERE phone_number = ?`).run(phoneNumber);
}

function saveAppointment({ phoneNumber, name, email, notes, calcomBookingUid, startTime, endTime }) {
  const info = db.prepare(
    `INSERT INTO appointments (phone_number, name, email, notes, calcom_booking_uid, start_time, end_time)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(phoneNumber, name, email, notes || null, calcomBookingUid || null, startTime || null, endTime || null);
  return Number(info.lastInsertRowid);
}

/** Returns true if this WhatsApp message id was already processed (dedup for retried webhooks). */
function wasMessageProcessed(waMessageId) {
  return !!db.prepare('SELECT 1 FROM processed_messages WHERE wa_message_id = ?').get(waMessageId);
}

function markMessageProcessed(waMessageId) {
  try {
    db.prepare('INSERT INTO processed_messages (wa_message_id) VALUES (?)').run(waMessageId);
  } catch (err) {
    // Ignore unique constraint races - harmless, means it's already marked.
  }
}

module.exports = {
  db,
  getCustomer,
  getOrCreateCustomer,
  markCustomerExisting,
  updateCustomerName,
  updateCustomerSummary,
  addMessage,
  getRecentMessages,
  clearConversation,
  saveAppointment,
  wasMessageProcessed,
  markMessageProcessed,
};
