# Bluxury WhatsApp AI — Cloudflare Worker

One Cloudflare Worker runs everything: the dashboard, the API, the Meta webhook and live updates.

| Piece | Cloudflare product | What it does |
|---|---|---|
| API, webhook, dashboard | **Workers** (+ static assets) | `src/index.js`, `public/` |
| Businesses, flows, leads, messages | **D1** (SQLite) | `migrations/0001_init.sql` |
| One per customer chat | **Durable Object** `ConversationDO` | Stores each incoming message before Meta gets its 200, processes them strictly in order, remembers where the customer is in the flow |
| One per business | **Durable Object** `BusinessHub` | Live dashboard WebSockets, paced + retried broadcasts |
| AI assistant | **Workers AI** | Answers from the Business Profile, maps typed answers to buttons, hands over to a person (`src/lib/ai.js`) |
| Brochures / menus / catalogues | **R2** | Public PDF links sent on WhatsApp |

Industry templates (real estate, clinic, salon, restaurant, coaching, shop, general) live in `src/lib/templates.js`; every step is editable in the dashboard's Flow Builder.

## Languages (English + the 22 languages of India)

- **Which language:** a new customer picks from a list (9 per page, then "More languages"); the business chooses which languages are on it (AI Assistant page). A customer who writes in any Indian script, in Hinglish / Tenglish / Tanglish, or types a language's name ("Tamil", "हिंदी में") is switched to it at once. Code: `src/lib/i18n/languages.js`.
- **The bot's fixed texts** (booking, cancel, "please choose below"…) are stored translated in `src/lib/i18n/translations.js`. They were made once with Cloudflare's IndicTrans2 model (`npm run translator`, then `npm run translate:ui`); corrections checked by a person go in `src/lib/i18n/manual.js` and always win.
- **The business's own flow** is translated automatically the first time a customer uses a language, then stored; owners check / correct it in Flow Builder → Other languages.
- **AI answers** are written in English by the chat model and translated by IndicTrans2 (correct spelling and script); names in `*stars*`, prices and links are kept exactly.
- **Broadcasts:** templates are shown per language, and "each customer in their own language" sends the approved version in the customer's language.

## Sharing leads with the team

**Roles:** *Owner* — everything, including people, keys and the WhatsApp account. *Manager* — runs the work: every lead, giving leads out, CSV import and broadcasts, schedule, flow, products, AI and templates (not people, keys, the business name / alert number, or deleting a customer's data). *Agent* — only their own leads: chats, calls, follow-ups. Checked on the server (`agentMayDo` / `managerMayDo` in `src/lib/team.js`).

Team & security → *How new leads are shared*: by hand, in turn, least busy first, or by rules (language, or an answer such as area → agent). An **agent sees only their own leads** — inbox, leads, bookings, live updates and phone notifications — enforced by the server (`src/lib/assign.js`). Agents can mark themselves *Away*; a removed agent's leads go back and are shared out again.

## Run locally

```powershell
cd worker
npm install
npx wrangler d1 migrations apply whatsapp-agent --local
npx wrangler dev
```

Create `worker/.dev.vars` (never committed):

```
ADMIN_API_KEY=<at least 32 random characters>
TOKEN_ENCRYPTION_KEY=<at least 16 random characters>
WHATSAPP_VERIFY_TOKEN=<any string, also entered in Meta>
META_APP_SECRET=<Meta app secret>            # or ALLOW_UNSIGNED_WEBHOOKS=true for local tests only
# GRAPH_BASE_URL=http://127.0.0.1:4999       # optional: point sends at a fake WhatsApp API while testing
```

Open http://localhost:8787 and sign in with `ADMIN_API_KEY`. Workers AI always runs on Cloudflare (uses your account's AI allowance) even in local dev. If wrangler says "unable to verify the first certificate", set `NODE_OPTIONS=--use-system-ca`.

Try it without WhatsApp (with `ALLOW_UNSIGNED_WEBHOOKS=true` and `GRAPH_BASE_URL=http://127.0.0.1:4999` in `.dev.vars`):

```powershell
node scripts/seed-local.mjs     # demo business, 10 projects, 2 agents + an owner (keys in worker/.dev.keys)
node scripts/chat-local.mjs     # chat as a customer in the terminal, in any language
```

(Set `$env:LOCAL_URL='http://127.0.0.1:<port>'` first if `wrangler dev` is not on port 8787.)

## Deploy

1. `npx wrangler d1 create whatsapp-agent` → put the printed `database_id` into `wrangler.jsonc`.
2. `npx wrangler d1 migrations apply whatsapp-agent --remote`
3. Secrets (each command asks for the value):
   `npx wrangler secret put ADMIN_API_KEY`, `TOKEN_ENCRYPTION_KEY`, `WHATSAPP_VERIFY_TOKEN`, `META_APP_SECRET`
4. `npx wrangler deploy` → note the `https://whatsapp-agent.<your-subdomain>.workers.dev` URL.
5. In Meta → WhatsApp → Configuration, set the webhook to `https://…workers.dev/webhook` with your verify token, and subscribe to `messages`.

## Settings (`wrangler.jsonc` → `vars`)

- `AI_MODEL` — any Workers AI chat model with JSON output, default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.
- `BROADCAST_RATE_PER_SECOND` — template sends per second per business (default 10).
- `DEFAULT_BROADCAST_TEMPLATE` / `DEFAULT_BROADCAST_LANGUAGE` — used when a business hasn't set its own.
- `SITE_UTC_OFFSET` — time zone for appointment slots (default `+05:30`).
- `R2_PUBLIC_BASE_URL` — public URL of the R2 bucket.
