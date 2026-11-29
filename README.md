# Bluxury WhatsApp AI

The code running live at **https://whatsapp-agent.hasya7893828468.workers.dev**.

Everything is one Cloudflare Worker in [`worker/`](worker/): the dashboard, the API, the Meta WhatsApp webhook and live updates. See [worker/README.md](worker/README.md) for how to run it locally and how to deploy.

```
worker/
  src/          Worker code (API, webhook, Durable Objects, AI, broadcasts)
  public/       Dashboard (served as static assets)
  migrations/   D1 database schema
  scripts/      release.mjs (npm run deploy) and staging checks
  test/         Tests run before every release
  wrangler.jsonc
.github/workflows/
  tests.yml     Runs the tests on every push
  uptime.yml    Checks the live /health every 15 minutes
```

Put a change live with `cd worker; npm run deploy` (tests → database backup → staging → live → health check).
