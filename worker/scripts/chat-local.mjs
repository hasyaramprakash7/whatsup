// Chat with the LOCAL bot as a customer, in the terminal — no WhatsApp needed. It plays WhatsApp's part:
// your typed lines go to the bot's webhook, and the bot's replies (texts, buttons, lists, photos) are printed here.
// Needs `npm run dev` running with these in worker/.dev.vars:
//   ALLOW_UNSIGNED_WEBHOOKS=true
//   GRAPH_BASE_URL=http://127.0.0.1:4999
// Run: node scripts/chat-local.mjs [phone]      e.g. node scripts/chat-local.mjs 919800000002
// Type a message (any language), or: 1, 2, 3… to tap a button / list row · /phone <number> · /name <name> · /quit
import http from 'node:http';
import readline from 'node:readline';

const WORKER = process.env.LOCAL_URL || 'http://127.0.0.1:8787';
const PNID = process.env.PHONE_NUMBER_ID || '100000000000001';
let phone = process.argv[2] || '919800000001';
let profile = 'Test Customer';
let options = []; // the last buttons / list rows the bot sent
let n = 0;

const webhook = (value) => fetch(`${WORKER}/webhook`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'local', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: PNID }, ...value } }] }] }),
}).then((r) => { if (!r.ok) console.log(`  (webhook answered ${r.status} — is ALLOW_UNSIGNED_WEBHOOKS=true set?)`); }).catch((e) => console.log(`  (could not reach ${WORKER}: ${e.message})`));

const say = (message) => webhook({ contacts: [{ wa_id: phone, profile: { name: profile } }], messages: [{ id: `wamid.local${Date.now()}${n++}`, from: phone, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] });

// ---------- the fake WhatsApp Cloud API the bot sends to ----------
const show = (p) => {
  const who = p.to === phone ? '' : ` (to +${p.to})`;
  if (p.type === 'text') return console.log(`\n🤖${who} ${p.text.body}`);
  if (p.type === 'image') return console.log(`\n🖼️${who} [photo ${p.image.link}]\n   ${String(p.image.caption || '').replace(/\n/g, '\n   ')}`);
  if (p.type === 'document') return console.log(`\n📄${who} [document ${p.document.filename || p.document.link}]`);
  if (p.type === 'location') return console.log(`\n📍${who} [map pin ${p.location.name || ''} ${p.location.address || ''}]`);
  if (p.type === 'template') return console.log(`\n📨${who} [template "${p.template.name}" in ${p.template.language?.code}]`);
  if (p.type === 'interactive') {
    const i = p.interactive;
    console.log(`\n🤖${who} ${i.body?.text || ''}`);
    if (i.type === 'button') options = i.action.buttons.map((b) => ({ id: b.reply.id, title: b.reply.title, kind: 'button_reply' }));
    else if (i.type === 'list') { options = i.action.sections.flatMap((s) => s.rows).map((r) => ({ id: r.id, title: r.title, description: r.description, kind: 'list_reply' })); console.log(`   [${i.action.button}]`); }
    else if (i.type === 'location_request_message') { options = []; console.log('   [Send location]'); return; }
    options.forEach((o, k) => console.log(`   ${k + 1}) ${o.title}${o.description ? `  — ${o.description}` : ''}`));
    return;
  }
  console.log(`\n🤖${who} [${p.type}]`);
};
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let p = {}; try { p = JSON.parse(body || '{}'); } catch { /* */ }
    const id = `wamid.out${Date.now()}${n++}`;
    if (req.method === 'POST' && /\/messages$/.test(req.url)) {
      show(p); rl?.prompt(true);
      // Tell the bot the message was delivered (it waits for that before sending what comes after a photo).
      setTimeout(() => webhook({ statuses: [{ id, status: 'delivered', recipient_id: p.to, timestamp: String(Math.floor(Date.now() / 1000)) }] }), 200);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ wa_id: p.to }], messages: [{ id }] }));
  });
}).listen(4999, '127.0.0.1', () => {
  console.log(`Fake WhatsApp on http://127.0.0.1:4999 — you are customer +${phone}. Type a message (any language), a number to tap a button, /phone, /name, /quit.`);
  rl.prompt();
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '\n🙂 you> ' });
rl.on('line', async (line) => {
  const t = line.trim();
  if (!t) return rl.prompt();
  if (t === '/quit') process.exit(0);
  if (t.startsWith('/phone ')) { phone = t.slice(7).replace(/\D/g, ''); options = []; console.log(`Now customer +${phone}`); return rl.prompt(); }
  if (t.startsWith('/name ')) { profile = t.slice(6); console.log(`WhatsApp name: ${profile}`); return rl.prompt(); }
  const k = /^\d{1,2}$/.test(t) ? Number(t) - 1 : -1;
  const o = options[k];
  if (o) {
    console.log(`  (tapped “${o.title}”)`);
    await say({ type: 'interactive', interactive: { type: o.kind, [o.kind]: { id: o.id, title: o.title } } });
  } else {
    await say({ type: 'text', text: { body: t } });
  }
  rl.prompt();
});
