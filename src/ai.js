const axios = require('axios');
const calcom = require('./calcom');

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-4.5';

const client = axios.create({
  baseURL: 'https://openrouter.ai/api/v1',
  timeout: 30000,
  headers: {
    Authorization: `Bearer ${OPENROUTER_API_KEY}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': process.env.OPENROUTER_SITE_URL || '',
    'X-Title': process.env.OPENROUTER_SITE_NAME || 'Seattle EA WhatsApp Assistant',
  },
});

// Tools the model can call. Kept intentionally small and single-purpose.
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'check_availability',
      description:
        "Checks the appointment calendar for available time slots between two dates. Use this before promising the customer any specific time.",
      parameters: {
        type: 'object',
        properties: {
          start_date: { type: 'string', description: "Start of the search window, format YYYY-MM-DD." },
          end_date: { type: 'string', description: "End of the search window, format YYYY-MM-DD. Keep the window narrow (a few days) unless the customer is flexible." },
        },
        required: ['start_date', 'end_date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'book_appointment',
      description:
        'Books an appointment on the calendar. Only call this after confirming an exact available start time with the customer, and after collecting their name and email. Never ask the customer for their phone number - it is provided automatically.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "Customer's full name." },
          email: { type: 'string', description: "Customer's email address." },
          start_time: { type: 'string', description: 'Exact ISO 8601 UTC start time of the slot being booked, e.g. 2026-08-13T17:00:00Z. Must be a time returned by check_availability.' },
          notes: { type: 'string', description: 'Any additional context worth passing to the agent (what the customer is interested in, property of interest, etc).' },
        },
        required: ['name', 'email', 'start_time'],
      },
    },
  },
];

async function executeTool(toolName, args, context) {
  try {
    if (toolName === 'check_availability') {
      const slots = await calcom.getAvailableSlots(args.start_date, args.end_date);
      if (slots.length === 0 || slots.every((g) => g.slots.length === 0)) {
        return { available: false, message: 'No open slots in that range.' };
      }
      return { available: true, slots };
    }

    if (toolName === 'book_appointment') {
      const booking = await calcom.createBooking({
        name: args.name,
        email: args.email,
        startTime: args.start_time,
        notes: args.notes,
        phoneNumber: context.customerPhoneE164,
      });
      return {
        success: true,
        booking_uid: booking && booking.data ? booking.data.uid : undefined,
        confirmed_start_time: args.start_time,
      };
    }

    return { error: `Unknown tool: ${toolName}` };
  } catch (err) {
    const detail = (err.response && JSON.stringify(err.response.data)) || err.message;
    console.error(`Tool "${toolName}" failed:`, detail);
    return { error: true, message: 'That action failed on our end. Apologize to the customer and offer to have a human agent follow up instead of retrying repeatedly.' };
  }
}

/**
 * Runs one full turn of the conversation: sends the message history to the model,
 * executes any tool calls the model asks for, and returns the final text reply.
 *
 * @param {Array<{role: string, content: string}>} messages - full message list, system prompt first
 * @param {object} context - extra data tools need, e.g. { customerPhoneE164 }
 * @returns {Promise<string>} the assistant's final reply text
 */
async function runConversationTurn(messages, context = {}) {
  let workingMessages = [...messages];
  const MAX_TOOL_ROUNDS = 4;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const response = await callModel(workingMessages);
    const choice = response.choices[0];
    const msg = choice.message;

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return (msg.content || '').trim() || "Sorry, could you say that again?";
    }

    // Model wants to call one or more tools - execute them and feed results back.
    workingMessages.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });

    for (const toolCall of msg.tool_calls) {
      let args = {};
      try {
        args = JSON.parse(toolCall.function.arguments || '{}');
      } catch {
        args = {};
      }
      const result = await executeTool(toolCall.function.name, args, context);
      workingMessages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(result),
      });
    }
  }

  return "I'm having trouble completing that right now - let me get a member of our team to help you directly.";
}

async function callModel(messages) {
  const res = await withRetry(() =>
    client.post('/chat/completions', {
      model: MODEL,
      messages,
      tools: TOOLS,
      temperature: 0.4,
      max_tokens: 700,
    })
  );
  return res.data;
}

async function withRetry(fn, { retries = 2, baseDelayMs = 600 } = {}) {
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

module.exports = { runConversationTurn };
