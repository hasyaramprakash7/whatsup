// Product captions and descriptions for Telugu customers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { itemCaptionTe } from '../src/lib/itemfields.js';
import { itemCaption } from '../src/lib/db.js';
import { translateCatalogs } from '../src/lib/lang.js';

const IT = { name: 'Skyline Towers 2 BHK', price: '₹95 Lakh', layout: 'real_estate', description: 'Gated community with clubhouse.',
  details: { config: '2 BHK', area: '1,250 sq.ft', floor: '14th floor', facing: 'North-East', possession: 'Ready to move', availability: 'Few left', address: 'Kokapet', pincode: '500075' } };

test('Telugu caption: labels, values and price in Telugu; name and place unchanged', () => {
  const c = itemCaptionTe(IT, itemCaption);
  assert.match(c, /^\*Skyline Towers 2 BHK\* — ₹95 లక్షలు/);
  assert.match(c, /అంతస్తు: 14వ\n/);
  assert.match(c, /ఫేసింగ్: ఈశాన్యం/);
  assert.match(c, /పొజెషన్: రెడీ టు మూవ్/);
  assert.match(c, /📍 Kokapet 500075/);
  assert.match(c, /Gated community/, 'English description until the Telugu one exists');
  const withTe = itemCaptionTe({ ...IT, details: { ...IT.details, te_description: 'క్లబ్‌హౌస్‌తో గేటెడ్ కమ్యూనిటీ.' } }, itemCaption);
  assert.match(withTe, /క్లబ్‌హౌస్‌తో/);
  assert.doesNotMatch(withTe, /Gated community/);
});

test('descriptions are translated once, again only when the English changes', async () => {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const m of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(m, dir), 'utf8'));
  db.exec(`INSERT INTO tenants (id, business_name, phone_number_id, access_token_enc, api_key_hash, admin_phone) VALUES ('t', 'T', 'p1', 'x', 'h1', '91'), ('en-only', 'E', 'p2', 'x', 'h2', '91');
    INSERT INTO leads (id, tenant_id, phone, language) VALUES ('l1', 't', '1', 'te'), ('l2', 't', '2', 'te'), ('l3', 't', '3', 'en'), ('l4', 'en-only', '4', 'en');
    INSERT INTO catalog_items (id, tenant_id, name, description, details) VALUES ('a', 't', 'A', 'Gated community.', '{}'), ('b', 'en-only', 'B', 'English only business.', '{}'), ('c', 't', 'C', '', '{}');`);
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), run: async () => { db.prepare(sql).run(...args); }, all: async () => ({ results: db.prepare(sql).all(...args) }) });
  let calls = 0;
  const env = { DB: { prepare: (s) => stmt(s) }, AI: { run: async (m, input) => { calls++; return { translations: input.text.map(() => 'గేటెడ్ కమ్యూనిటీ.') }; } } };
  assert.equal(await translateCatalogs(env), 1, 'only the language its customers use (Telugu), only businesses that have such customers');
  const details = JSON.parse(db.prepare("SELECT details FROM catalog_items WHERE id='a'").get().details);
  assert.equal(details.tr.te, 'గేటెడ్ కమ్యూనిటీ.');
  assert.equal(await translateCatalogs(env), 0, 'not translated again');
  db.exec(`UPDATE catalog_items SET description = 'Gated community with pool.' WHERE id = 'a'`);
  assert.equal(await translateCatalogs(env), 1, 'English changed → translated again');
  assert.equal(calls, 2);
  db.exec(`INSERT INTO leads (id, tenant_id, phone, language) VALUES ('l5', 't', '5', 'hi')`);
  assert.equal(await translateCatalogs(env), 1, 'a new customer language → that language too');
});
