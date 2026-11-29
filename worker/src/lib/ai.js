import { detailPairs } from './itemfields.js';
import { LANG_BY_CODE, isLang } from './i18n/languages.js';
import { translateWithEnv, TRANSLATE_MODEL } from './i18n/translate.js';

/** Already written in that language's own script (the model sometimes ignores the "English" rule): kept as it is. */
const SCRIPT_OF = { hi: /[ऀ-ॿ]/, mr: /[ऀ-ॿ]/, ne: /[ऀ-ॿ]/, mai: /[ऀ-ॿ]/, kok: /[ऀ-ॿ]/, doi: /[ऀ-ॿ]/, brx: /[ऀ-ॿ]/, sa: /[ऀ-ॿ]/,
  bn: /[ঀ-৿]/, as: /[ঀ-৿]/, mni: /[ঀ-৿]/, te: /[ఀ-౿]/, ta: /[஀-௿]/, kn: /[ಀ-೿]/, ml: /[ഀ-ൿ]/,
  gu: /[઀-૿]/, pa: /[਀-੿]/, or: /[଀-୿]/, ur: /[؀-ۿ]/, ks: /[؀-ۿ]/, sd: /[؀-ۿ]/, sat: /[᱐-᱿]/ };
/** An English reply in the customer's language; if the translation fails, the plain translation, else the English. */
export async function inLanguage(env, lang, english) {
  if (!isLang(lang) || lang === 'en' || !env.AI) return english;
  if (SCRIPT_OF[lang]?.test(english)) return english;
  try {
    const [safe] = await translateWithEnv(env, lang, [english]);
    if (safe) return safe;
    const r = await env.AI.run(TRANSLATE_MODEL, { text: [english], target_language: LANG_BY_CODE[lang].it2 });
    const plain = String(r?.translations?.[0] || '').trim();
    if (plain && SCRIPT_OF[lang]?.test(plain)) return plain;
  } catch (err) { console.warn('[AI] translation failed:', err.message); }
  return english;
}
const where = (it) => (it.details?.address ? ` | location: ${it.details.address}` : '') + (it.km != null ? ` | distance from customer: ${it.km < 1 ? '<1' : Math.round(it.km)} km` : '');
// Workers AI assistant: answers from the business's own profile, maps typed replies to options,
// and hands over to a person when it can't help. Always returns structured JSON.

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['answer', 'select', 'handoff'] },
    option_id: { type: ['string', 'null'] },
    reply: { type: 'string' },
    item_ids: { type: 'array', items: { type: 'string' } },
    send_document: { type: 'boolean' },
    requested_time: { type: ['string', 'null'] },
  },
  required: ['action', 'reply'],
};

/** Products/services list for the prompt; short ids keep it compact. */
function catalogFacts(catalog) {
  if (!catalog?.length) return '';
  return 'PRODUCTS & SERVICES (id | name | price | category | details | description | has photo):\n'
    + catalog.slice(0, 80).map((it, i) => `P${i + 1} | ${it.name} | ${it.price || '-'} | ${it.category || '-'} | ${detailPairs(it).map(([k, v]) => `${k}: ${v}`).join(', ') || '-'} | ${(it.description || '-').replace(/\s+/g, ' ').slice(0, 160)} | ${it.imageUrl ? 'yes' : 'no'}${where(it)}`).join('\n')
    + '\nIf a detail says sold out / out of stock / batch full, tell the customer it is not available.'
    + '\nIf they ask where a product/project is, give its location and put its id in item_ids: its photo is sent with a map link.';
}

function businessFacts(tenant) {
  const p = tenant.profile || {};
  const lines = [
    `Business name: ${p.displayName || tenant.businessName}`,
    p.about && `About: ${p.about}`,
    p.services && `Services, products and prices:\n${p.services}`,
    p.hours && `Opening hours: ${p.hours}`,
    p.address && `Address: ${p.address}`,
    p.contactPhone && `Phone: +${String(p.contactPhone).replace(/^\+/, '')}`,
    p.website && `Website: ${p.website}`,
    p.documentUrl && `Brochure PDF: "${p.documentName || 'brochure'}". You cannot see what is inside it. To send it again, set "send_document": true (never write a link to it).`,
  ].filter(Boolean);
  if (Array.isArray(p.faq) && p.faq.length) lines.push('FAQ:\n' + p.faq.map((f) => `Q: ${f.q}\nA: ${f.a}`).join('\n'));
  return lines.join('\n');
}

function systemPrompt(tenant, aiCfg, pending, catalog, customerPlace = null, offset = '+05:30', language = null, booking = null) {
  const name = tenant.profile?.displayName || tenant.businessName;
  const items = catalogFacts(catalog);
  return [
    `You are the WhatsApp assistant for "${name}". Tone: ${aiCfg.tone || 'friendly and concise'}.`,
    '',
    'BUSINESS INFORMATION (the only facts you may use):',
    businessFacts(tenant),
    items,
    customerPlace ? `CUSTOMER'S LOCATION: ${customerPlace}. The list above is sorted nearest first; when they ask what is near them or what you have, suggest the nearest ones and mention the distance.` : '',
    items ? '- When your reply is about specific products/services, put their ids (e.g. "P2") in "item_ids" — never write these ids in your reply text. One id: its photo is sent with your reply. Several (at most 10, e.g. when they ask what you have): they get a list to tap for photos, so just introduce them briefly and do not list every price. Use [] otherwise.' : '',
    '',
    'RULES:',
    '- Answer ONLY from the business information above. Never invent prices, availability, offers, addresses or policies.',
    items ? '- BUDGET: when the customer says their budget (e.g. "20 lakhs", "2 crores", "50 L"), compare it with the prices above: answer with the products that fit or come closest (cheapest first, at most 3; put their ids in "item_ids") and say so in one line. A low budget is never a reason to hand over.' : '',
    '- Opinions like "is it good?", "is it worth it?": answer only with the facts above (features, location, possession, availability) — never promise returns, appreciation or quality you were not told about.',
    '- If the answer is not in the information, or the customer asks for a person, a call, a complaint or anything sensitive, use action "handoff" and say a team member will contact them.',
    language && language !== 'en' && LANG_BY_CODE[language]
      ? `- The customer speaks ${LANG_BY_CODE[language].name} (they may write in English letters). Write "reply" in simple, clear ENGLISH: it is translated into ${LANG_BY_CODE[language].name} automatically by a translation system, so never write it in ${LANG_BY_CODE[language].name} yourself. Put project / product names between *stars* exactly as written above, so they are not translated. Keep replies short: 1–3 sentences, plain WhatsApp text. State ONLY facts written in the business information above; if something (schools, hospitals, distances, offers, loans, amenities…) is not written there, do NOT say yes or no — say our team will confirm it (action "handoff" if they insist).`
      : language === 'en'
        ? '- Reply in English. Keep replies short: 1–3 sentences, plain WhatsApp text (you may use *bold*).'
        : '- Reply in the same language the customer writes in. Keep replies short: 1–3 sentences, plain WhatsApp text (you may use *bold*).',
    '- Never ask for payment details, passwords or ID numbers.',
    tenant.industry === 'placement' ? '- Recruitment agency: never guarantee a job, selection or a salary, and never ask candidates for any fee or deposit (registration is free). Salary and openings only as written above; otherwise say the recruiter will confirm. If they ask how to send a resume, say they can upload it here as a PDF or Word document.' : '',
    tenant.industry === 'software' ? '- Never write prices, budgets or amounts. If they ask about cost, say every project gets its own quotation and ask for their budget and the options they need; our team will send an exact quotation by email or call.' : '',
    '- Never write a web link unless it appears exactly in the business information above. Never make up links (no example.com or placeholders).',
    '- Do not point to the brochure instead of answering. If the answer is not in the information, use "handoff". If the customer asks for the brochure, set "send_document": true with a short reply.',
    aiCfg.instructions ? `- Extra instructions from the business: ${aiCfg.instructions}` : '',
    '',
    pending
      ? `CURRENT STEP: the customer was asked: "${pending.question}"\nThe valid options are:\n${pending.options.map((o) => `- ${o.id}: ${o.title}`).join('\n')}\n`
        + `Today is ${todayLabel(offset)}. `
        + 'If the customer\'s message clearly picks one of these options (in any wording or language), use action "select" with that option_id and a short acknowledgement as reply. '
        + (pending.slots ? 'These options are appointment times. Only select one if its day AND time match what the customer asked for. If they ask for a different day or time (in any language, e.g. Telugu "repu moodu gantalaki" = tomorrow at 3), do NOT select and do NOT refuse: use action "answer", set "requested_time" to that day and time as "YYYY-MM-DD HH:MM" (24-hour, local time; times 1–8 without AM/PM mean PM) and a short reply. If they give a day but no time, ask what time suits them. ' : '')
        + (pending.slots
          ? 'If they ask a question instead, use action "answer": answer it, then end with ONE short sentence inviting them to book — tap one of the times above, or type the day and time that suits them (for example "today 5 PM"). Booking the visit is the goal of this chat.'
          : 'If they ask a question instead, use action "answer": answer it, then gently ask them to answer the question above (do not list the options).')
        + (pending.slots ? `
Use "select" only when BOTH the day and the time the customer asked for match that option exactly (e.g. "tomorrow 4pm"). Never pick a different day or time for them.` : '')
      : 'The customer has finished the guided conversation. Answer their questions with action "answer". If they show interest in a product or project, end by inviting them to book a visit: they can type the day and time they prefer (for example "Saturday 11 AM"). If they ask to visit or book at a specific day and time (in any language), set "requested_time" to it as "YYYY-MM-DD HH:MM" (24-hour, local time; 1–8 without AM/PM mean PM). Today is ' + todayLabel(offset) + '.',
    '',
    booking ? `ALREADY BOOKED: the customer has a confirmed ${booking}. Do not ask them to book that again; mention it when relevant (e.g. "You're booked for … 👍"). They can ask to reschedule or cancel.` : '',
    '',
    'Respond with JSON only: {"action": "answer" | "select" | "handoff", "option_id": string or null, "reply": string, "item_ids": string[], "send_document": boolean, "requested_time": "YYYY-MM-DD HH:MM" or null}.',
  ].filter((l) => l !== '').join('\n');
}

/** "Tuesday, 24 Nov 2026, 5:51 AM" in site time (IST by default), so the AI knows what "today" is. */
const todayLabel = (offset, now = new Date()) => {
  const off = (() => { const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(offset || '+05:30')); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 330; })();
  const d = new Date(now.getTime() + off * 60000);
  const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()];
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  const h = d.getUTCHours(); const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day}, ${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}, ${h % 12 || 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
};

const turnText = (t) => {
  if (t.sent_by === 'customer') return t.text || `[${t.type}]`;
  return t.text || (t.type === 'template' ? '[template message]' : `[${t.type}]`);
};

/**
 * Asks the model what to do with a customer's typed message.
 * pending: { question, options: [{ id, title }] } while a step waits for an answer, else null.
 * Returns { action, optionId, reply } or null if the AI is unavailable or returned nonsense.
 */
export async function aiDecide(env, { tenant, aiCfg, pending, history, catalog = [], customerPlace = null, language = null, booking = null }) {
  if (!env.AI) return null;
  const messages = [{ role: 'system', content: systemPrompt(tenant, aiCfg, pending, catalog, customerPlace, env.SITE_UTC_OFFSET, language, booking) }];
  for (const t of history) messages.push({ role: t.direction === 'in' ? 'user' : 'assistant', content: turnText(t).slice(0, 1500) });
  if (messages[messages.length - 1].role !== 'user') return null;

  let out;
  try {
    const res = await env.AI.run(env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages,
      response_format: { type: 'json_schema', json_schema: RESPONSE_SCHEMA },
      max_tokens: 400,
      temperature: 0.2,
    });
    out = typeof res?.response === 'string' ? JSON.parse(res.response.replace(/^```(?:json)?\s*|\s*```$/g, '')) : res?.response;
  } catch (err) {
    console.warn('[AI] call failed:', err.message);
    return null;
  }
  if (!out || !['answer', 'select', 'handoff'].includes(out.action)) return null;
  // Drop any link the business didn't give us (the model sometimes invents placeholder URLs).
  const known = messages[0].content;
  let reply = String(out.reply || '')
    .replace(/(?:https?:\/\/|www\.)[^\s)]+/gi, (url) => (known.includes(url.replace(/[.,!?]+$/, '')) ? url : ''))
    .replace(/\s*\(\s*P\d{1,3}\s*\)|\bP\d{1,3}\b\s*[:\-–]?\s*/g, ' ') // internal product ids are never shown
    .replace(/\s+([.,!?])/g, '$1').replace(/:\s*$/, '.').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 1000);
  let shown = reply;
  for (const o of pending?.options || []) if (o.id) shown = shown.split(o.id).join(o.title);
  shown = shown.replace(/\b(?:SLOT|AREA|ITEM|OPT|LANG|LOC)_[A-Za-z0-9_]+\b|\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/g, '').replace(/\(\s*\)/g, '').replace(/\s+([,.!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim();
  reply = shown;
  // Into the customer's language with the translation model (exact spelling in every Indian language).
  if (reply && language && language !== 'en' && LANG_BY_CODE[language]) reply = await inLanguage(env, language, reply);
  const sendDocument = out.send_document === true && !!tenant.profile?.documentUrl;
  const optionId = out.option_id ? String(out.option_id) : null;
  if (out.action === 'select' && !(pending && pending.options.some((o) => o.id === optionId))) {
    return reply ? { action: 'answer', optionId: null, reply } : null;
  }
  if (out.action !== 'select' && !reply && !sendDocument) return null;
  // "P2" → the real item id; ignore anything that isn't in the list.
  const itemIds = (Array.isArray(out.item_ids) ? out.item_ids : [])
    .map((x) => catalog[Number(String(x).replace(/\D/g, '')) - 1]?._id).filter(Boolean).slice(0, 10);
  const requestedTime = /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}$/.test(String(out.requested_time || '').trim()) ? String(out.requested_time).trim() : null;
  return { action: out.action, optionId, reply, itemIds: [...new Set(itemIds)], sendDocument, requestedTime };
}
