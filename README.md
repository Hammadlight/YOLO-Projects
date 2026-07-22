# Seattle EA — WhatsApp AI Assistant

Production-ready inbound WhatsApp bot for Seattle EA. Built on the Meta WhatsApp
Cloud API (direct, no BSP), OpenRouter for the AI model, and Cal.com for booking.

## What's in this project

```
seattle-ea-whatsapp-bot/
  src/
    index.js         Express server + Meta webhook endpoints
    whatsapp.js       Meta WhatsApp Cloud API client (send, parse, verify)
    ai.js             OpenRouter client + tool-calling loop (availability/booking)
    calcom.js         Cal.com API v2 client (check slots, create bookings)
    conversation.js   Orchestrator: memory, new/existing detection, restart, system prompt
    db.js             SQLite storage (customers, messages, appointments) - uses Node's
                      built-in node:sqlite module, no native compilation required
  config/
    business-data.json   Hypothetical Seattle EA business facts - EDIT THIS with real data
  system-prompt.txt      The bot's personality/rules - EDIT THIS to change how it behaves
  test/smoke.js           Offline test suite (mocks Meta/OpenRouter/Cal.com)
  .env.example            All required environment variables
```

## 1. Editing the bot's behavior and business info

You do **not** need to touch any code for day-to-day changes:

- **`system-prompt.txt`** — the bot's personality, tone rules, and behavior (one question
  at a time, emoji use, booking flow, escalation rules, etc). Edit this file, save it, and
  the change takes effect on the very next message — no restart needed.
- **`config/business-data.json`** — all business facts: address, hours, pricing, listings,
  agents, FAQs, policies. **This currently contains placeholder/hypothetical data** — replace
  it with Seattle EA's real information before going live. The bot is instructed to only use
  facts from this file and never invent details, so keeping it accurate and current matters.

## 1a. A note on the database

This project uses Node's **built-in `node:sqlite` module** rather than a third-party
package like `better-sqlite3`. That's a deliberate choice: `better-sqlite3` needs a
native binary compiled for your exact OS/architecture/Node version, and that
compilation step is a common source of install failures (missing Visual Studio Build
Tools on Windows, Python version mismatches, etc). `node:sqlite` ships inside Node
itself — nothing to compile, ever, on any machine that has Node ≥22.5 installed. You'll
see a one-line `ExperimentalWarning: SQLite is an experimental feature` in the logs on
startup — that's expected and harmless; the API this project uses has been stable
across Node versions since it shipped.

## 2. Setup

### 2.1 Install
```bash
npm install
cp .env.example .env
# then fill in .env with real credentials (see sections below)
```
`npm install` should complete quickly with no compilation step - if you see any
`node-gyp`/`prebuild-install`/MSBuild output, something else in your environment is
trying to build a native module; this project's own dependencies don't require one.

### 2.2 Meta WhatsApp Cloud API (direct, no Twilio)
1. Create a Meta app at developers.facebook.com, add the WhatsApp product.
2. Get a **phone number ID** from WhatsApp > API Setup — set as `META_PHONE_NUMBER_ID`.
3. **Long-lived access token (important for production):**
   Don't use the temporary 24-hour token shown in the quick-start screen. Instead:
   - Go to Business Settings > Users > System Users, create a System User with admin access to the app.
   - Generate a token for that system user with `whatsapp_business_messaging` and
     `whatsapp_business_management` permissions, and select "Never expire" if offered,
     or generate it against a permanent System User (system user tokens don't expire the
     way personal user tokens do).
   - Put that token in `META_ACCESS_TOKEN`. This is the single most common thing that
     breaks WhatsApp bots in production — using the wrong kind of token.
4. Set `META_WEBHOOK_VERIFY_TOKEN` to any random string you choose yourself.
5. Set `META_APP_SECRET` from App Settings > Basic — this lets the server verify that
   incoming webhook requests genuinely came from Meta (signature verification).
6. Once the server is deployed and reachable at a public HTTPS URL, go to
   WhatsApp > Configuration in the Meta app dashboard and set the webhook URL to
   `https://yourdomain.com/webhook`, with the verify token from step 4. Subscribe to
   the `messages` field.

### 2.3 OpenRouter (AI model)
1. Create an account at openrouter.ai, generate an API key → `OPENROUTER_API_KEY`.
2. Set `OPENROUTER_MODEL` to whichever model you want (default here is
   `anthropic/claude-sonnet-4.5`). OpenRouter API keys don't expire.

### 2.4 Cal.com (booking)
1. In Cal.com, create (or use an existing) Event Type for appointments/viewings —
   note its numeric ID from the event type's URL or settings → `CALCOM_EVENT_TYPE_ID`.
2. Generate an API key from Settings > Developer > API Keys → `CALCOM_API_KEY`.
   API keys don't expire unless you revoke them.
3. If your event type has a custom "additional notes" booking question with a slug
   other than `notes`, update the field name in `src/calcom.js` (`createBooking`)
   to match — check Event Type > Advanced > Booking questions in Cal.com.

### 2.5 Run it
```bash
npm start          # production
npm run dev        # auto-restarts on file changes, for local development
npm test           # runs the offline smoke test suite
```

The server listens on `PORT` (default 3000) and exposes:
- `GET /health` — health check
- `GET /webhook` — Meta's verification handshake
- `POST /webhook` — inbound WhatsApp messages

Deploy it anywhere that can run a long-lived Node process and expose HTTPS
(Render, Railway, Fly.io, an EC2/VM behind a reverse proxy, etc). It needs a
persistent disk for the SQLite file in `data/` — most PaaS providers require a
mounted volume for this; if yours doesn't, swap `better-sqlite3` for a hosted
Postgres (the `db.js` module is a thin enough layer that this is a contained change).

## 3. What's already handled for you

- **Conversation memory** — the last 15 messages (configurable via
  `CONVERSATION_HISTORY_LENGTH`) are sent with every request so the model has full
  context and can personalize responses. Older messages are automatically trimmed.
- **New vs. existing customers** — detected automatically by WhatsApp phone number;
  the model is told explicitly which one it's talking to, with prior context for
  existing customers.
- **One question at a time / tone / emoji use** — enforced via `system-prompt.txt`.
- **Appointment booking via Cal.com** — the model has two tools available:
  `check_availability` (checks real open slots before ever promising a time) and
  `book_appointment` (creates the booking). The customer's name and email are
  collected in conversation; their **phone number is taken automatically from
  WhatsApp** and passed to Cal.com — the bot is instructed never to ask for it.
- **Current date & time** — injected into every system prompt (in the business's
  timezone) so the bot correctly interprets "tomorrow", "this weekend", etc.
- **`restart` command** — typing "restart" (any case) immediately wipes that
  conversation's memory and replies "🔄 Conversation has restarted." with no AI
  call involved, so it's instant and can't fail. The customer record itself
  (name, status) is preserved — only the chat history resets.
- **Production hardening:**
  - Webhook signature verification (`X-Hub-Signature-256`) rejects spoofed requests.
  - Duplicate webhook deliveries (Meta retries aggressively) are deduplicated by
    WhatsApp message ID so nothing is processed twice.
  - The webhook responds `200` immediately and processes messages asynchronously,
    so Meta never times out or retries due to slow AI responses.
  - Every message is wrapped in try/catch — a failure on one customer's message
    (AI outage, Cal.com error, etc.) can never crash the process or affect anyone
    else; the customer gets a graceful fallback message instead.
  - Automatic retries with backoff on transient network/5xx errors to Meta,
    OpenRouter, and Cal.com.
  - `uncaughtException` / `unhandledRejection` handlers so nothing takes the
    whole process down silently.
  - No tokens expire under normal operation: Meta uses a System User token,
    OpenRouter and Cal.com use plain API keys — none of these need periodic renewal.

## 4. Testing

`npm test` runs `test/smoke.js`, which exercises the real orchestrator and database
logic (memory, restart, new/existing detection, the booking tool-calling flow, error
isolation, webhook signature verification, payload parsing, and duplicate-delivery
handling) with the three external services mocked, so it runs fully offline. All 79
checks currently pass. This is not a substitute for a live end-to-end test with real
credentials before launch — do that once Meta/OpenRouter/Cal.com are configured, using
your own WhatsApp number.

### Before you go live, manually verify
- [ ] Send a real WhatsApp message to the business number and confirm a reply arrives
- [ ] Ask a pricing/listing question and confirm the answer matches `business-data.json`
- [ ] Say "restart" and confirm the instant reset message
- [ ] Walk through a full booking (name → email → confirm) and check it appears in Cal.com
- [ ] Try booking a slot that's already taken and confirm the bot offers alternatives

## 5. Known limitations / next steps
- SQLite is fine for a single-server deployment at moderate volume; if you scale to
  multiple server instances behind a load balancer, move to Postgres so all instances
  share one database.
- There's no admin dashboard yet — appointments and customers currently live only in
  the SQLite tables (`appointments`, `customers`, `messages`). A simple internal
  dashboard could be a good phase-2 addition.
- Only text messages are handled today; images/audio/location get a polite "please
  type your question" reply rather than being processed.
