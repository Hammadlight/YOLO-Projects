const axios = require('axios');

const CALCOM_API_KEY = process.env.CALCOM_API_KEY;
const EVENT_TYPE_ID = process.env.CALCOM_EVENT_TYPE_ID;
const DEFAULT_TIMEZONE = process.env.CALCOM_TIMEZONE || 'America/Los_Angeles';

const client = axios.create({
  baseURL: 'https://api.cal.com/v2',
  timeout: 15000,
  headers: {
    Authorization: `Bearer ${CALCOM_API_KEY}`,
    'Content-Type': 'application/json',
  },
});

/**
 * Gets available slots for the configured event type between two dates.
 * @param {string} startDate - 'YYYY-MM-DD' (or full ISO) - start of the search window
 * @param {string} endDate   - 'YYYY-MM-DD' (or full ISO) - end of the search window
 * @param {string} [timeZone] - IANA timezone to return slot times in
 * @returns {Promise<Array<{date: string, slots: string[]}>>} slots grouped by date, ISO start times
 */
async function getAvailableSlots(startDate, endDate, timeZone = DEFAULT_TIMEZONE) {
  const res = await client.get('/slots', {
    headers: { 'cal-api-version': '2024-09-04' },
    params: {
      eventTypeId: EVENT_TYPE_ID,
      start: startDate,
      end: endDate,
      timeZone,
    },
  });

  const data = (res.data && res.data.data) || {};
  return Object.entries(data).map(([date, slots]) => ({
    date,
    slots: slots.map((s) => s.start),
  }));
}

/**
 * Checks whether one specific ISO start time is currently available, by checking
 * that day's full slot list and looking for an exact (or near) match.
 */
async function isSlotAvailable(isoStartTime, timeZone = DEFAULT_TIMEZONE) {
  const day = isoStartTime.slice(0, 10);
  const groups = await getAvailableSlots(day, day, timeZone);
  const daySlots = groups.find((g) => g.date === day);
  if (!daySlots) return false;
  return daySlots.slots.some((s) => s.slice(0, 16) === isoStartTime.slice(0, 16)); // match to the minute
}

/**
 * Creates a booking on the configured event type.
 * @param {object} params
 * @param {string} params.name - attendee full name
 * @param {string} params.email - attendee email
 * @param {string} params.startTime - ISO 8601 UTC start time, e.g. '2026-08-13T17:00:00Z'
 * @param {string} [params.notes] - free-text notes, mapped to the event type's "notes" booking field
 * @param {string} [params.phoneNumber] - the customer's WhatsApp number, in +E.164 format
 * @param {string} [params.timeZone]
 */
async function createBooking({ name, email, startTime, notes, phoneNumber, timeZone = DEFAULT_TIMEZONE }) {
  const payload = {
    eventTypeId: Number(EVENT_TYPE_ID),
    start: startTime,
    attendee: {
      name,
      email,
      timeZone,
      language: 'en',
      ...(phoneNumber ? { phoneNumber } : {}),
    },
  };

  // "notes" is the default slug for the additional-notes field on most Cal.com event
  // types. If your event type uses a different custom field slug for notes, update
  // this key to match (check Event Type > Advanced > Booking questions in Cal.com).
  if (notes) {
    payload.bookingFieldsResponses = { notes };
  }

  const res = await client.post('/bookings', payload, {
    headers: { 'cal-api-version': '2024-08-13' },
  });

  return res.data;
}

module.exports = {
  getAvailableSlots,
  isSlotAvailable,
  createBooking,
};
