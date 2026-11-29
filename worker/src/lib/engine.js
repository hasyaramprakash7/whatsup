// Runs one customer's conversation through the business's flow, with the AI for typed questions.
// Called by ConversationDO (one per chat), which persists `state` and guarantees one message at a time.
import { fill, normalizePhone } from './text.js';
import { stepById, stepAfter } from './flow.js';
import { DEFAULT_MESSAGES } from './templates.js';
import { buildVisitSlots, parseSlotId, formatSlotLong, formatSlotShort, withinAiHours, parseRequestedTime, checkLocalTime, clockLabel, localTimeString, earliestSlot } from './slots.js';
import { aiDecide } from './ai.js';
import { upsertLead, recentTurns, takeAiReply, listCatalog, itemCaption, layoutOf } from './db.js';
import { publish } from './chatlog.js';
import { detailsShort, hasPin, areasOf, inArea, itemCaptionIn } from './itemfields.js';
import { geocode, reverseGeocode, distanceKm, kmLabel, mapsLink } from './geo.js';
import { detectLanguage, ui, defaultMessage, parseAmount, rupees, amountRange, isLang, offeredLanguages, LANG_NAMES, LANG_BY_CODE, ensureFlowLanguage, asciiDigits } from './lang.js';
import { recordEvent } from './monitor.js';
import { autoAssign } from './assign.js';

const RESEND_EVERY_MS = 10 * 60 * 1000;
const MAX_UNEXPECTED = 2;             // re-ask this many times, then hand over to a person
const STATE_TTL_MS = 24 * 3600 * 1000;  // a conversation idle this long starts over
const OPT_OUT_TEXTS = ['stop', 'unsubscribe', 'opt out', 'optout', 'not interested'];
const STATUS_RANK = { NEW: 0, CONTACTED: 1, ENGAGED: 2, QUALIFIED: 3, CONVERTED: 4, COLD: -1 };

export const freshState = () => ({ stepId: null, unexpected: 0, done: false, updatedAt: Date.now() });

export function interactiveIdOf(message) {
  if (message?.type === 'interactive') return message.interactive?.button_reply?.id || message.interactive?.list_reply?.id || null;
  if (message?.type === 'button') return message.button?.payload || null;
  return null;
}
const textOf = (message) => (message?.type === 'text' ? message.text?.body || '' : message?.interactive?.button_reply?.title || message?.interactive?.list_reply?.title || message?.button?.text || '');

/** Case, punctuation and extra spaces are ignored, so "Stop." or "NOT interested!!" also opt out. */
export function isOptOut(message) {
  if (interactiveIdOf(message) === 'NOT_INTERESTED') return true;
  const t = (message?.text?.body || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return OPT_OUT_TEXTS.includes(t);
}

/** "ok", "thanks", "👍" and similar: nothing to answer, so the bot doesn't keep replying to them. */
const ACK_TEXTS = new Set(['సరే', 'సరేనండి', 'ఓకే', 'థాంక్స్', 'థ్యాంక్స్', 'ధన్యవాదాలు', 'sare', 'saree', 'ok andi', 'sare andi', 'thanks andi', 'ok', 'okay', 'okk', 'okkk', 'ok ok', 'k', 'kk', 'fine', 'cool', 'great', 'nice', 'sure', 'done', 'got it', 'noted', 'alright', 'hmm', 'hm', 'yes', 'yeah', 'yep', 'thanks', 'thank you', 'thankyou', 'thanx', 'thnx', 'thx', 'ty', 'tq', 'ok thanks', 'ok thank you', 'okay thanks', 'thanks a lot', 'welcome', 'bye', 'good', 'perfect', 'super',
  // the same in other Indian languages
  'ठीक है', 'ठीक', 'अच्छा', 'धन्यवाद', 'शुक्रिया', 'ओके', 'theek hai', 'thik hai', 'acha', 'accha', 'dhanyawad', 'dhanyavad', 'shukriya', 'ok ji', 'ঠিক আছে', 'ধন্যবাদ', 'আচ্ছা', 'சரி', 'நன்றி', 'seri', 'nandri', 'ಸರಿ', 'ಧನ್ಯವಾದ', 'ಧನ್ಯವಾದಗಳು', 'ശരി', 'നന്ദി', 'ઠીક છે', 'આભાર', 'ਠੀਕ ਹੈ', 'ਧੰਨਵਾਦ', 'ଠିକ ଅଛି', 'ଧନ୍ୟବାଦ', 'ٹھیک ہے', 'شکریہ', 'ठीक आहे', 'बरं']);
export function isAck(message) {
  if (message?.type === 'reaction') return true;
  if (message?.type !== 'text') return false;
  const raw = (message.text?.body || '').trim();
  if (raw && !/[\p{L}\p{N}]/u.test(raw)) return true; // only emoji / punctuation
  return ACK_TEXTS.has(raw.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim());
}

const REASK_AFTER_MS = 15 * 60 * 1000; // repeat a waiting question after an AI answer only if asked longer ago
// "Can I visit?", "book a slot", "schedule", "appointment" … in a finished chat → offer the visit times again.
const BOOK_INTENT = /\b(book|booking|visit|site ?visit|schedule|slot|appointment|come and see|come to see|meet|demo|reserve|chudali|choodali|ravacha|ravocha|chudocha)\b|విజిట్|బుక్|షెడ్యూల్|అపాయింట్|చూడాలి|చూడొచ్చా|చూడవచ్చా|రావచ్చా|రావొచ్చా/i;
// "Hi", "hello", "start"… → the guided steps (a fresh start after a booking or a long pause), not AI small talk.
const GREETING = /^(h+i+|h+e+l+o+|hlo|helo|hai|hey+|hiya|namaste|namasthe|namaskar(am)?|vanakkam|good (morning|afternoon|evening|day)|start|restart|menu|hi there|hello there|hii there|hi andi|hello andi|నమస్తే|నమస్కారం|నమస్కారమండి|హాయ్|హాయ్ అండి|హలో|హలో అండి|नमस्ते|नमस्कार|प्रणाम|राम राम|हैलो|हेलो|வணக்கம்|ನಮಸ್ಕಾರ|ನಮಸ್ತೆ|നമസ്കാരം|নমস্কার|নমস্তে|নমস্কাৰ|નમસ્તે|ਸਤ ਸ੍ਰੀ ਅਕਾਲ|ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ|ନମସ୍କାର|السلام علیکم|آداب|sat sri akal|salaam|assalamualaikum|namaskara|ram ram|kem cho|hello ji|hi ji)[\s!.,?🙏👋😊]*$/iu;
const RESTART_AFTER_MS = 30 * 60 * 1000;
// Asking for the language list: "language", "change language", "भाषा", "భాష", "மொழி"…
const LANGUAGE_WORDS = /^(language|languages|lang|change language|select language|choose language|bhasha|bhasa|basha|भाषा|भाषा बदलें|भाषा बदलो|భాష|భాష మార్చు|மொழி|ಭಾಷೆ|ഭാഷ|ভাষা|ભાષા|ਭਾਸ਼ਾ|ଭାଷା|زبان|🌐)[\s!.?]*$/iu;
const isGreeting = (m) => m?.type === 'text' && GREETING.test((m.text?.body || '').trim());
// The customer's own words carry a day or time (so a time the AI dug out of older messages is never acted on).
const SAYS_TIME = /\d|o'?clock|\b(am|pm|today|tonight|tomorrow|morning|evening|afternoon|noon|monday|tuesday|wednesday|thursday|friday|saturday|sunday|repu|eeroju|ellundi|ganta\w*)\b|రేపు|ఈరోజు|ఇవాళ|ఎల్లుండి|గంట|ఉదయం|సాయంత్రం|మధ్యాహ్నం|వారం|ఒకటి|రెండు|మూడు|నాలుగు|ఐదు|ఆరు|ఏడు|ఎనిమిది|తొమ్మిది|పది|పదకొండు|పన్నెండు|\p{Nd}|आज|कल|परसों|बजे|सुबह|शाम|दोपहर|सोमवार|मंगलवार|बुधवार|गुरुवार|शुक्रवार|शनिवार|रविवार|\b(aaj|kal|parso|baje|subah|shaam|dopahar)\b|இன்று|நாளை|மணி|காலை|மாலை|ಇಂದು|ನಾಳೆ|ಗಂಟೆ|ഇന്ന്|നാളെ|മണി|আজ|কাল|টায়|সকাল|বিকেল|આજે|કાલે|વાગ્યે|ਅੱਜ|ਕੱਲ੍ਹ|ਵਜੇ|ଆଜି|କାଲି|آج|کل|بجے/iu;
// After a booking: cancel / reschedule.
const CANCEL_INTENT = /\b(cancel|cancell?ation|not coming|can'?t come|cannot come|won'?t come)\b|రద్దు|క్యాన్సిల్|రాలేను|రావడం లేదు|రాను|रद्द|कैंसिल|कैन्सल|नहीं आ (पाऊंगा|पाऊँगा|सकता|सकती)|ரத்து|ರದ್ದು|റദ്ദാക്ക|বাতিল|રદ|ਰੱਦ|ରଦ୍ଦ|منسوخ/i;
const RESCHEDULE_INTENT = /\b(reschedule|re-schedule|postpone|prepone|another time|different time|other time|change (the |my )?(time|date|slot|visit|booking))\b|మార్చు|మార్చండి|వేరే సమయం|వేరే టైం|వేరే టైమ్|दूसरा समय|समय बदल|टाइम बदल|time badal|வேறு நேரம்|ಬೇರೆ ಸಮಯ|മറ്റൊരു സമയം|অন্য সময়|બીજો સમય|ਹੋਰ ਸਮਾਂ/i;
// Asking for a human: only then does the bot pause for the team.
const WANTS_PERSON = /\b(call me|call|calling|callback|call back|person|human|agent|executive|manager|someone|somebody|talk to|speak to|speak with|representative|customer care|phone me|ring me)\b|కాల్|మనిషి|మాట్లాడాలి|మాట్లాడతాను|మాట్లాడండి|ఫోన్ చేయండి|ఫోన్ చెయ్యండి|कॉल|फ़ोन कीजिए|फोन कीजिए|फोन करो|बात करनी|बात करना|किसी से बात|அழைக்க|பேச வேண்டும்|கால் பண்ணுங்க|ಕರೆ ಮಾಡಿ|ಮಾತನಾಡಬೇಕು|വിളിക്കൂ|സംസാരിക്കണം|ফোন করুন|কথা বলতে|ફોન કરો|વાત કરવી|ਫ਼ੋਨ ਕਰੋ|ਗੱਲ ਕਰਨੀ|ଫୋନ କରନ୍ତୁ|کال کریں|بات کرنی/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** "my name is ravi kumar" / "నా పేరు రవి" / "naa peru Ravi" → "Ravi Kumar" / "రవి" / "Ravi". */
export function cleanName(text) {
  let s = String(text || '').trim().replace(/[.!🙏😊]+$/u, '').trim();
  s = s.replace(/^(hi|hello|hai)[,!\s]+/i, '')
    .replace(/^(my name is|my name's|myself|i am|i'm|im|this is|it's|its|name is|name:|naa peru|na peru|naa pēru|నా పేరు|నేను|పేరు)\s*[:\-]?\s*/iu, '')
    .replace(/\s*(andi|garu|అండి|గారు)$/iu, '').replace(/\s+/g, ' ').trim();
  // Latin names: capitalise each word ("ravi kumar" → "Ravi Kumar"); other scripts stay as typed.
  return /^[a-z .'-]+$/i.test(s) ? s.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase()) : s;
}

export class Conversation {
  /**
   * ctx: { env, tenant, lead, state, phone, bot, ai, admin } where bot/ai/admin are WhatsAppClients
   * (bot and ai log to the Inbox as "bot" / "ai"; admin is for team alerts and is not logged).
   */
  constructor(ctx) {
    Object.assign(this, ctx);
    this.flow = ctx.tenant.flow || {};
    this.flow.steps = this.flow.steps || [];
    this.messages = { ...DEFAULT_MESSAGES, ...(this.flow.messages || {}) };
    this.aiCfg = ctx.tenant.ai || {};
    this.lang = ctx.lead?.language || null; // 'en' | 'te' | null (not known yet)
    // Photos, brochures and map pins take WhatsApp longer to deliver than text, so a question sent right after
    // can land ABOVE the photo on the customer's phone. Meta's advice: wait for "delivered" before the next one.
    for (const c of [this.bot, this.ai]) {
      if (!c || c._ordered) continue;
      for (const k of ['image', 'document', 'location']) {
        const send = c[k]?.bind(c); if (!send) continue;
        c[k] = async (...args) => { const res = await send(...args); await this.waitDelivered(res); return res; };
      }
      c._ordered = true;
    }
    if (!this.state || Date.now() - (this.state.updatedAt || 0) > STATE_TTL_MS) this.state = freshState();
  }

  // ---------- helpers ----------
  vars(extra = {}) {
    const p = this.tenant.profile || {};
    return { business: p.displayName || this.tenant.businessName, name: this.lead?.name || 'there', address: p.address || '', adminPhone: this.tenant.adminNotificationPhone, ...(this.lead?.data || {}), ...extra };
  }
  // Anything still empty shows as "—" instead of a raw {placeholder}.
  t(text, extra) { return fill(text, this.vars(extra)).replace(/\{(\w+)\}/g, '—'); }
  /** Not English: the customer's language needs translated texts. */
  get local() { return !!this.lang && this.lang !== 'en'; }
  /** A standard message in the customer's language (the business's own wording, else the checked standard one). */
  msg(key) {
    if (this.local) {
      const own = this.flow.i18n?.[this.lang]?.[`m.${key}`];
      const standard = this.messages[key] === DEFAULT_MESSAGES[key] ? defaultMessage(this.lang, key) : null;
      if (own || standard) return this.t(own || standard);
    }
    return this.t(this.messages[key]);
  }
  /** The bot's fixed texts in the customer's language. */
  get U() { return ui(this.lang); }
  /** The business's wording in the customer's language for one flow text (key from lang.flowStrings), else the English. */
  tr(key, english) { return (this.local && this.flow.i18n?.[this.lang]?.[key]) || english; }
  /** A step with its texts in the customer's language (a step with its own one-off text keeps that text). */
  L(step) {
    if (!this.local || !step) return step;
    const k = (f) => this.tr(`s.${step.id}.${f}`, step[f]);
    const out = { ...step, text: step._custom ? step.text : k('text') };
    if (step.type === 'choice') {
      Object.assign(out, { listHeader: k('listHeader'), listButton: k('listButton'), listSection: k('listSection') });
      out.options = (step.options || []).map((o) => ({ ...o, title: this.tr(`o.${step.id}.${o.id}.title`, o.title), description: this.tr(`o.${step.id}.${o.id}.description`, o.description) }));
    }
    return out;
  }
  /** Remembers the customer's language on their lead (a clear signal or their own choice). */
  async setLang(lang, { chosen = false } = {}) {
    if (chosen) this.state.langLocked = true;
    if (!lang || !isLang(lang) || lang === this.lang) return;
    this.lang = lang;
    await this.saveLead({ set: { language: lang } });
    await this.flowInLanguage();
  }
  /** The business's own flow texts in the customer's language (translated once per language, then stored). */
  async flowInLanguage() {
    if (!this.local) return;
    try { await ensureFlowLanguage(this.env, this.tenant, this.lang); } catch (err) { console.warn('[Flow] translation failed:', err.message); }
    this.flow = this.tenant.flow || this.flow;
    this.flow.steps = this.flow.steps || [];
  }
  /** A fresh start that keeps the customer's language choice. */
  restart() { this.state = { ...freshState(), langLocked: !!this.state.langLocked }; }
  /**
   * "Please choose your language": the business's languages as a WhatsApp list (only when we can't tell).
   * A list shows at most 10 rows, so 9 languages per page and "More languages" for the next page.
   */
  async askLanguage(page = 0) {
    this.state.awaitingLang = true;
    const all = offeredLanguages(this.tenant);
    if (all.length <= 3) {
      return this.bot.buttons(this.phone, this.languageQuestion(all), all.map((c) => ({ id: `LANG_${c}`, title: LANG_NAMES[c] })));
    }
    const per = 9; const pages = Math.ceil(all.length / per);
    const p = Math.min(Math.max(page, 0), pages - 1);
    const rows = all.slice(p * per, p * per + per).map((c) => ({ id: `LANG_${c}`, title: LANG_NAMES[c], description: c === 'en' ? undefined : LANG_BY_CODE[c].name }));
    const more = all.length - (p + 1) * per;
    if (more > 0) rows.push({ id: `LANGPAGE_${p + 1}`, title: `➡️ ${ui('en').moreLanguages}`, description: `${ui('en').moreLanguagesHint} (${more})` });
    else if (all.length === 10 && rows.length < 10) rows.push(...all.slice(9).map((c) => ({ id: `LANG_${c}`, title: LANG_NAMES[c] })));
    return this.bot.list(this.phone, { body: this.languageQuestion(all), button: 'Language / भाषा', sections: [{ title: 'Languages', rows: rows.slice(0, 10) }] });
  }
  /** The question in English, Hindi and the business's first other language (customers may read only one of them). */
  languageQuestion(all) {
    const extra = [...new Set(['hi', ...all.filter((c) => c !== 'en' && c !== 'hi').slice(0, 1)])].filter((c) => all.includes(c) || c === 'hi');
    return [ui('en').chooseLanguage, ...extra.map((c) => ui(c).chooseLanguage)].join('\n');
  }
  /** After the language is known: carry on with the waiting question, or start the guided steps. */
  async continueInLanguage() {
    this.state.awaitingLang = false;
    const flowOn = this.flow.enabled !== false && this.flow.steps.length > 0;
    if (!flowOn) return this.touch();
    const current = this.state.stepId && stepById(this.flow, this.state.stepId);
    if (current && !this.state.done) { await this.ask(current); return this.touch(); }
    this.restart();
    await this.raiseStatus('ENGAGED');
    await this.advance(null);
    return this.touch();
  }

  async saveLead(opts) {
    this.lead = await upsertLead(this.env, this.tenant._id, this.phone, opts);
    // Sharing by rules: an answer (area, budget…) or the language may now point to the right agent.
    if (!this.lead?.assignedTo && this.tenant.team?.mode === 'rules') this.lead = await this.assignNow('update');
    await publish(this.env, this.tenant._id, 'lead:update', { lead: this.lead });
    return this.lead;
  }
  /** Gives this lead to an agent by the business's sharing settings (never throws; the lead as it is otherwise). */
  async assignNow(stage) {
    try { return await autoAssign(this.env, this.tenant, this.lead, stage); } catch (err) { console.warn('[Assign]', err.message); return this.lead; }
  }
  /** Moves the lead forward (never backwards) through NEW → … → CONVERTED. */
  async raiseStatus(status) {
    if (!status) return;
    const cur = this.lead?.status || 'NEW';
    if (cur === 'COLD' || STATUS_RANK[status] > (STATUS_RANK[cur] ?? 0)) await this.saveLead({ set: { status } });
  }

  /** Active products/services of the selected layout, loaded once per message. */
  async catalog() {
    if (!this._catalog) {
      const items = await listCatalog(this.env, this.tenant._id, { activeOnly: true, layout: layoutOf(this.tenant) });
      if (this.state.area && items.length && !items.some((it) => inArea(it, this.state.area.key))) delete this.state.area;
      const pinned = items.filter(hasPin);
      if (this.state.point && pinned.length && Math.min(...pinned.map((it) => distanceKm(this.state.point, { lat: it.details.lat, lng: it.details.lng }))) > 80) delete this.state.point;
      const at = this.state.point; const area = this.state.area?.key;
      if (at || area) { // the chosen area first, then nearest; items without a pin keep their order at the end
        if (at) for (const it of items) if (hasPin(it)) it.km = distanceKm(at, { lat: it.details.lat, lng: it.details.lng });
        items.sort((a, b) => (inArea(b, area) - inArea(a, area)) || (a.km ?? Infinity) - (b.km ?? Infinity));
      }
      this._catalog = items;
    }
    return this._catalog;
  }
  async item(id) { return id ? (await this.catalog()).find((x) => x._id === id) || null : null; }

  /**
   * Lead details for a product the customer picked: the flow's project field (the choice step whose options
   * link products) and its area field (the location step), so the booking pass and team alert name the project
   * they actually chose last — not one they looked at days ago.
   */
  chosenItemData(it) {
    const data = {};
    if (!it) return data;
    const pickStep = this.flow.steps.find((s) => s.type === 'choice' && s.field && s.options?.some((o) => o.itemId));
    if (pickStep) data[pickStep.field] = pickStep.options.find((o) => o.itemId === it._id)?.label || it.name;
    const area = String(it.details?.address || '').trim();
    const areaStep = this.flow.steps.find((s) => s.type === 'question' && s.input === 'location' && s.field);
    if (area && areaStep) data[areaStep.field] = area;
    return data;
  }
  /** "Financial District 500032" for the chosen product, else the business address. */
  siteAddress(it) {
    return (it && [it.details?.address, it.details?.pincode].filter(Boolean).join(' ')) || this.tenant.profile?.address || '';
  }
  async rememberItem(it) {
    this.state.itemId = it._id;
    const data = this.chosenItemData(it);
    if (Object.keys(data).length) await this.saveLead({ mergeData: data });
  }

  /** Sends each item as a photo with its name, price and description (text-only if it has no photo). */
  async sendItems(items, client = this.bot) {
    for (const it of items.slice(0, 10)) await this.sendItem(it, '', client);
  }

  /** One product as one message: its photo with the caption (and an optional lead-in text above it). */
  async sendItem(it, lead = '', client = this.bot) {
    const caption = `${lead ? `${lead}\n\n` : ''}${itemCaptionIn(it, this.lang, itemCaption)}`.slice(0, 1024);
    try {
      if (it.imageUrl) await client.image(this.phone, it.imageUrl, caption);
      else await client.text(this.phone, caption);
    } catch (e) { console.warn('[Flow] item photo failed', e.message); }
  }

  /**
   * Several products as ONE list message: the customer taps one to get its photo.
   * Every message the bot sends is billed by WhatsApp, so this costs 1 message instead of one per photo.
   */
  async sendItemList(items, body = '', client = this.bot) {
    const list = items.slice(0, 10);
    const fit = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
    try {
      await client.list(this.phone, {
        body: (body || this.U.photosBody).slice(0, 1024),
        button: this.U.photosButton,
        sections: [{ title: this.U.photosSection, rows: list.map((it) => ({ id: `ITEM_${it._id}`, title: fit(it.name, 24), description: fit([it.km != null && this.U.away(kmLabel(it.km)), it.price, detailsShort(it), it.description].filter(Boolean).join(' · ').replace(/\s+/g, ' '), 72) || undefined })) }],
      });
    } catch (e) { console.warn('[Flow] item list failed', e.message); }
  }

  /** One product → its photo; several → a tap-to-open list. `lead` is shown with it (caption or list text). */
  async showItems(items, lead = '', client = this.bot) {
    if (!items.length) return lead ? client.text(this.phone, lead) : null;
    if (items.length === 1) return this.sendItem(items[0], lead, client);
    return this.sendItemList(items, lead, client);
  }

  async aiAvailable(message) {
    if (!this.aiCfg.enabled || !textOf(message) || message.type !== 'text') return false;
    if (!withinAiHours(this.aiCfg)) return false; // outside the AI's hours the bot's normal replies are used
    return takeAiReply(this.env, this.tenant._id, this.aiCfg.dailyLimit ?? 300);
  }

  // ---------- entry point ----------
  /** Handles one inbound message. Returns the new state for the Durable Object to store. */
  async handle(message) {
    const iid = interactiveIdOf(message);
    if (isOptOut(message)) {
      await this.saveLead({ set: { status: 'COLD' } });
      await this.bot.text(this.phone, this.msg('optOut')).catch(() => {});
      return freshState();
    }

    // Language: the customer's choice (the language list, or typing "Tamil" / "हिंदी"), or a clear signal in what they
    // wrote (its script, Hinglish / Tenglish words, an English sentence). "hi", "ok", numbers and taps keep the current one.
    if (iid?.startsWith('LANGPAGE_')) { await this.askLanguage(Number(iid.slice(9)) || 0); return this.touch(); }
    if (iid?.startsWith('LANG_') && isLang(iid.slice(5))) { await this.setLang(iid.slice(5), { chosen: true }); return this.continueInLanguage(); }
    // "language", "change language", "भाषा", "భాష"…: the language list again, at any time.
    if (message.type === 'text' && LANGUAGE_WORDS.test(textOf(message).trim())) { this.state.langLocked = false; await this.askLanguage(); return this.touch(); }
    await this.flowInLanguage(); // the flow's texts in this customer's language (only translates what is missing)
    // A name ("Sunil garu") says nothing about the language they want — don't switch on it.
    const waitingStep = this.state.stepId && stepById(this.flow, this.state.stepId);
    const said = message.type === 'text' && waitingStep?.input !== 'name' ? detectLanguage(textOf(message), { current: this.lang, offered: offeredLanguages(this.tenant) }) : null;
    if (said?.explicit) { await this.setLang(said.lang, { chosen: true }); return this.continueInLanguage(); }
    if (said && !this.state.langLocked) {
      // Not chosen yet: follow what they write (Telugu letters, Tenglish, an English sentence).
      await this.setLang(said.lang);
      if (this.state.awaitingLang) return this.continueInLanguage();
    } else if (this.state.awaitingLang && !isGreeting(message)) {
      // Didn't pick a language and nothing tells us: carry on in the language we knew (else English) rather than asking again.
      await this.setLang(this.lang || 'en');
      return this.continueInLanguage();
    }

    // A time button tapped again after the booking (double tap, or an older message): never a second booking.
    if (iid?.startsWith('SLOT_') && this.state.done && !this.state.stepId) {
      const at = parseSlotId(iid); const booked = this.upcomingBooking(); const visit = this.visitStep();
      if (at && booked && at.getTime() === booked.getTime()) { await this.bot.text(this.phone, this.U.alreadyBooked(this.bookingWords())).catch(() => {}); return this.touch(); }
      if (at && visit && at.getTime() > Date.now()) {
        this.reopenVisit(visit); if (booked) this.state.rescheduling = true;
        await this.offerTime(visit, { at }); return this.touch();
      }
    }

    // Cancel / keep a booking (buttons from afterFlow).
    if (iid === 'BOOKING_CANCEL' || iid === 'BOOKING_KEEP') {
      const what = this.bookingWords();
      if (iid === 'BOOKING_KEEP' || !this.upcomingBooking()) { await this.bot.text(this.phone, this.U.kept(what)).catch(() => {}); return this.touch(); }
      const visitField = this.visitStep()?.field;
      await this.saveLead({ set: { bookedAt: null, status: 'QUALIFIED' }, mergeData: { booking_note: 'Cancelled', ...(visitField ? { [visitField]: `Cancelled (was ${this.lead?.data?.[visitField] || '—'})` } : {}) } });
      await this.bot.text(this.phone, this.U.cancelled(what)).catch(() => {});
      await this.alertTeam({ kind: 'handoff', headline: 'Visit cancelled', details: `Cancelled: ${what}`,
        text: `❌ *VISIT CANCELLED*\n\n• *Name:* ${this.lead?.name || '—'}\n• *Phone:* +${this.phone}\n• *Was:* ${what}` });
      return this.touch();
    }

    // Tapped a product in a photo list: send that one photo. Where they are in the flow doesn't change,
    // and the question above stays tappable, so nothing is repeated (each message costs money).
    if (iid?.startsWith('ITEM_')) {
      const it = await this.item(iid.slice(5));
      if (it) { await this.rememberItem(it); await this.sendItem(it); await this.offerVisitFor(it); }
      else await this.bot.text(this.phone, this.U.itemGone).catch(() => {});
      return this.touch();
    }

    // An almost-clear voice note: show what was understood (the English meaning), then carry on as usual.
    if (message.doubtful && message.voice) {
      const meaning = (/\(English:\s*([^)]+)\)/.exec(textOf(message))?.[1] || textOf(message)).trim().slice(0, 200);
      await this.bot.text(this.phone, this.U.heard(meaning)).catch(() => {});
    }

    // A voice note too unclear to write down: ask to type it or say it again — never guess, never hand over for it.
    if (message.unclear) {
      const again = Date.now() - (this.state.unclearAt || 0) < 10 * 60 * 1000;
      this.state.unclearAt = Date.now();
      await this.bot.text(this.phone, again ? this.U.voiceUnclearAgain : this.U.voiceUnclear).catch(() => {});
      return this.touch();
    }

    // A message Meta can't share (poll, view-once, edited…): it isn't a wrong answer, so it never counts
    // towards handing the chat to the team. Ask them to resend (at most once per 10 minutes, each message costs).
    // A brand-new chat still gets the welcome below, like a "Hi".
    if (message.type === 'unsupported' && (this.state.stepId || this.state.done)) {
      if (!this.state.resendAskedAt || Date.now() - this.state.resendAskedAt > RESEND_EVERY_MS) {
        this.state.resendAskedAt = Date.now();
        await this.bot.text(this.phone, this.U.unsupported).catch(() => {});
      }
      return this.touch();
    }

    try {
      const flowOn = this.flow.enabled !== false && this.flow.steps.length > 0;
      if (!flowOn) { await this.afterFlow(message); return this.touch(); }

      // First reply to a campaign about one project ("Hi", "Price?", a voice note…): straight to that project.
      // A tap on one of the template's quick-reply buttons that answers the first question still does that.
      const first = this.flow.steps[0];
      const answersFirst = iid && first?.type === 'choice' && first.options.some((o) => o.id === iid);
      if (!this.state.stepId && this.state.campaignItem && !answersFirst && await this.startFromCampaign(message, iid)) return this.touch();

      if (isGreeting(message)) {
        const idle = Date.now() - (this.state.updatedAt || 0) > RESTART_AFTER_MS;
        const current = this.state.stepId && stepById(this.flow, this.state.stepId);
        if (current && !this.state.done && !idle) { await this.ask(current); return this.touch(); } // carry on where they were
        this.restart();
        // Every new conversation asks the language, unless they picked one in this conversation or wrote in one
        // ("नमस्ते", "வணக்கம்" go straight into that language).
        if (!this.state.langLocked && !said) { await this.askLanguage(); return this.touch(); }
        await this.raiseStatus('ENGAGED');
        await this.advance(null);
        return this.touch();
      }

      if (!this.state.stepId) {
        const first = this.flow.steps[0];
        // A quick-reply button on the broadcast template can answer the first question directly.
        if (iid && first.type === 'choice' && first.options.some((o) => o.id === iid)) this.state.stepId = first.id;
        else if (this.state.done) { await this.afterFlow(message); return this.touch(); }
        else if (!this.lang) { await this.askLanguage(); return this.touch(); }
        else { await this.raiseStatus('ENGAGED'); await this.advance(null); return this.touch(); }
      }

      const step = stepById(this.flow, this.state.stepId);
      if (!step) { this.restart(); await this.advance(null); return this.touch(); }

      // "ok", "👍", "సరే" while a question waits: show its buttons again (no AI needed), so they can carry on.
      if (isAck(message) && message.type !== 'reaction') { await this.ask(step, { short: true }); return this.touch(); }

      const r = step.type === 'question' && step.input === 'location' ? await this.answerLocation(message) : this.answer(step, message);
      if (r?.prompted) { // "Other location": ask for a pin or a pincode, stay on this step
        await this.bot.locationRequest(this.phone, this.U.locationPrompt).catch(() => {});
      } else if (r?.location) {
        await this.unexpected(step, message, false); // not a place we know: the AI may still match it to one of our areas
      } else if (r?.passed) {
        await this.bot.text(this.phone, this.msg('slotPassed'));
        await this.ask(step);
      } else if (r && !r.invalid) {
        await this.accept(step, r);
      } else {
        await this.unexpected(step, message, !!r?.invalid);
      }
    } catch (err) {
      console.error(`[Flow] +${this.phone}:`, err.message);
      await recordEvent(this.env, 'flow_error', `${err.message}`.slice(0, 300), this.tenant._id).catch(() => {});
      await this.bot.text(this.phone, this.msg('error')).catch(() => {});
    }
    return this.touch();
  }

  touch() { this.state.updatedAt = Date.now(); return this.state; }

  /** Waits (max 6 s) until WhatsApp reports this message delivered/read — the status webhook updates its row. */
  async waitDelivered(res, maxMs = 6000) {
    const id = res?.messages?.[0]?.id;
    if (!id || !this.env?.DB) return;
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 400));
      const row = await this.env.DB.prepare('SELECT status FROM messages WHERE tenant_id = ? AND wa_message_id = ?').bind(this.tenant._id, id).first().catch(() => null);
      if (row && ['delivered', 'read', 'failed'].includes(String(row.status).toLowerCase())) return;
    }
  }

  // ---------- steps ----------
  /** Sends the question for a step that waits for an answer. */
  async ask(step, { short = false } = {}) {
    this.state.askedAt = Date.now(); this.state.askedStep = step.id; this.state.aiSinceAsk = 0;
    step = this.L(step);
    // A repeat of a question with buttons/list: a short line instead of the whole text again.
    const text = short && (step.type === 'choice' || step.type === 'slots' || step.input === 'location') ? this.U.chooseBelow : this.t(step.text);
    if (step.type === 'choice') {
      const photo = (await this.item(step.imageItemId))?.imageUrl || null;
      step = await this.nearestOptions(step);
      if (step.forceList || step.options.length > 3) {
        // WhatsApp lists can't carry a photo, so it goes just before the list.
        if (photo) await this.bot.image(this.phone, photo).catch((e) => console.warn('[Flow] photo failed', e.message));
        return this.bot.list(this.phone, {
          header: this.t(step.listHeader || this.U.listHeader), body: text, button: this.t(step.listButton || this.U.listButton),
          sections: [{ title: this.t(step.listSection || this.U.listSection), rows: step.options.map((o) => ({ id: o.id, title: o.title, ...(o.description ? { description: o.description } : {}) })) }],
        });
      }
      return this.bot.buttons(this.phone, text, step.options.map((o) => ({ id: o.id, title: o.title })), photo);
    }
    if (step.type === 'slots') {
      const slots = buildVisitSlots(new Date(), 10, step.plan, this.lang);
      // More than 3 times: a WhatsApp list (up to 10), each with the full date underneath.
      if (slots.length > 3) {
        return this.bot.list(this.phone, {
          header: this.t(step.label || this.U.listHeader).slice(0, 60), body: text, button: this.t(this.U.listButton),
          sections: [{ title: this.t(this.U.listSection), rows: slots.map((s) => ({ id: s.id, title: s.title.slice(0, 24), description: formatSlotLong(s.at, this.lang).slice(0, 72) })) }],
        });
      }
      return this.bot.buttons(this.phone, text, slots.map((s) => ({ id: s.id, title: s.title })));
    }
    if (step.type === 'question' && step.input === 'location') {
      const areas = areasOf(await this.catalog()).slice(0, 9);
      if (areas.length) {
        // Our locations to pick from; typing a pincode/area or choosing "Other location" also works.
        const fit = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
        return this.bot.list(this.phone, {
          header: this.U.areasHeader, body: text, button: this.U.areasButton,
          sections: [{ title: this.U.areasSection, rows: [
            ...areas.map((a) => ({ id: `AREA_${a.key}`.slice(0, 200), title: fit(a.name, 24), description: fit([this.U.projects(a.count), a.pincodes.join(', ')].filter(Boolean).join(' · '), 72) })),
            { id: 'LOC_OTHER', title: this.U.otherLocation, description: this.U.otherLocationHint },
          ] }],
        }).catch(() => this.bot.locationRequest(this.phone, text));
      }
      // No locations on products yet: "Send location" button; typing an area name or pincode also works.
      return this.bot.locationRequest(this.phone, text).catch(() => this.bot.text(this.phone, text));
    }
    return this.bot.text(this.phone, text);
  }

  /** The place the customer gave (for the AI), e.g. "Kokapet, Hyderabad 500075". */
  customerPlace() {
    if (this.state.area) return this.state.area.name;
    if (!this.state.point) return null;
    const f = this.flow.steps.find((s) => s.type === 'question' && s.input === 'location');
    return (f && this.lead?.data?.[f.field]) || 'shared on WhatsApp';
  }

  /** Options linked to products with a pin are shown nearest first (with "2.4 km away" in lists). */
  async nearestOptions(step) {
    if (!(this.state.point || this.state.area) || !step.options.some((o) => o.itemId)) return step;
    const all = await this.catalog();
    const itemOf = (o) => all.find((x) => x._id === o.itemId);
    const km = (o) => itemOf(o)?.km;
    let opts = step.options;
    const keep = (test) => { const f = opts.filter((o) => !o.itemId || test(itemOf(o))); if (f.some((o) => o.itemId)) opts = f; };
    // Only that area's projects (when it has any)…
    if (this.state.area) keep((it) => it && inArea(it, this.state.area.key));
    // …of the home type they asked for (e.g. "3 BHK"), when products say what they are.
    const want = String(this.lead?.data?.configuration || '').toLowerCase();
    if (want) keep((it) => { const c = String(it?.details?.config || '').toLowerCase(); return !c || want.includes(c) || c.includes(want); }); // '4 BHK / Villa' matches '4 BHK' and 'Villa'
    const options = opts.map((o, i) => ({ ...o, _i: i, _km: km(o) }))
      .sort((a, b) => (a._km ?? Infinity) - (b._km ?? Infinity) || a._i - b._i)
      .map(({ _i, _km, ...o }) => (_km != null ? { ...o, description: [this.U.away(kmLabel(_km)), o.description].filter(Boolean).join(' · ').slice(0, 72) } : o));
    return { ...step, options };
  }

  /** Shared pin → nearest place name; typed area/pincode → looked up. Returns an answer, { invalid } or null. */
  async answerLocation(message) {
    const areas = areasOf(await this.catalog());
    const pick = (a, point = a.center) => ({ value: a.name, area: { key: a.key, name: a.name }, point });
    const nearArea = (p) => { // our area within 8 km of a point, if any
      let best = null;
      for (const a of areas) if (a.center) { const km = distanceKm(p, a.center); if (km <= 8 && (!best || km < best.km)) best = { a, km }; }
      return best?.a || null;
    };
    const iid = interactiveIdOf(message);
    if (iid === 'LOC_OTHER') return { prompted: true };
    if (iid?.startsWith('AREA_')) { const a = areas.find((x) => x.key === iid.slice(5)); return a ? pick(a) : null; }
    if (message.type === 'location') {
      const l = message.location || {};
      const lat = Number(l.latitude); const lng = Number(l.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const point = { lat, lng }; const a = nearArea(point);
      if (a) return pick(a, point);
      const label = [l.name, l.address].filter(Boolean).join(', ') || await reverseGeocode(this.env, lat, lng);
      return { value: label.slice(0, 120), point };
    }
    if (message.type !== 'text') return null;
    const text = textOf(message).trim();
    if (!text || text.length > 120) return null; // a question, not a place: let the AI answer it
    const low = text.toLowerCase().replace(/\s+/g, ' ');
    // 1) one of our areas or pincodes, by name
    const pin = /\b\d{6}\b/.exec(text)?.[0];
    const byText = areas.find((a) => (pin && a.pincodes.includes(pin)) || (low.length >= 3 && (a.key.includes(low) || low.includes(a.key))));
    if (byText) return pick(byText);
    // 2) any place: look it up, then use our nearest area (if close) or just sort by distance
    const g = await geocode(this.env, text);
    if (!g) return { invalid: true, location: true };
    const point = { lat: g.lat, lng: g.lng }; const a = nearArea(point);
    const centers = areas.filter((x) => x.center);
    if (!a && centers.length && Math.min(...centers.map((x) => distanceKm(point, x.center))) > 80) return { invalid: true, location: true };
    return a ? pick(a, point) : { value: g.label || text, point };
  }

  /** Runs steps after `from` (or from the start) until one needs an answer or the flow finishes. */
  async advance(from, explicitNext = null) {
    let step = from ? stepAfter(this.flow, from, explicitNext) : this.flow.steps[0];
    while (step) {
      if (step.type === 'send') { await this.sendContent(step); step = stepAfter(this.flow, step); continue; }
      if (step.type === 'finish') { await this.finish(step); return; }
      if (step.type === 'question' && step.input === 'name' && step.field && this.lead?.data?.[step.field]) { step = stepAfter(this.flow, step); continue; }
      if (this.state.skipTo && step.id !== this.state.skipTo && !(step.type === 'question' && step.input === 'name')) { step = stepAfter(this.flow, step); continue; }
      if (step.id === this.state.skipTo) this.state.skipTo = null;
      if (step.type === 'slots' && this.state.wantTime) { // the time they asked for earlier comes first
        const req = checkLocalTime(this.state.wantTime, new Date(), this.visitHours(step));
        this.state.wantTime = null;
        if (req) { this.state.stepId = step.id; this.state.unexpected = 0; await this.offerTime(step, { ...req, noted: true }); return; }
      }
      await this.ask(step);
      this.state.stepId = step.id;
      this.state.unexpected = 0;
      return;
    }
    this.state.stepId = null;
    this.state.done = true;
  }

  async sendContent(step) {
    step = this.L(step);
    const p = this.tenant.profile || {};
    const business = p.displayName || this.tenant.businessName;
    if (step.kind === 'document') {
      await this.sendDocument(this.bot, this.t(step.text) || undefined);
    } else if (step.kind === 'catalog') {
      const all = await this.catalog();
      const items = step.itemIds?.length
        ? step.itemIds.map((id) => all.find((x) => x._id === id)).filter(Boolean)
        : all.filter((x) => !step.category || x.category.toLowerCase() === step.category.toLowerCase());
      if (!items.length) return; // nothing added yet
      if (step.display === 'photos') { // every photo at once (one billed message each)
        if (step.text) await this.bot.text(this.phone, this.t(step.text));
        await this.sendItems(items);
      } else await this.showItems(items, this.t(step.text || ''));
    } else if (step.kind === 'location') {
      // The project/branch the customer chose has its own pin → send that one; otherwise the business pin.
      const chosen = await this.item(this.state.itemId);
      if (hasPin(chosen)) {
        const d = chosen.details;
        return this.bot.location(this.phone, { latitude: d.lat, longitude: d.lng, name: chosen.name, address: d.address || p.address || '' }).catch((e) => console.warn('[Flow] location failed', e.message));
      }
      if (p.latitude == null || p.longitude == null) return;
      await this.bot.location(this.phone, { latitude: p.latitude, longitude: p.longitude, name: business, address: p.address || '' }).catch((e) => console.warn('[Flow] location failed', e.message));
    } else if (step.text) {
      await this.bot.text(this.phone, this.t(step.text));
    }
  }

  /** The uploaded brochure/menu PDF (no-op if none). */
  async sendDocument(client, caption) {
    const p = this.tenant.profile || {};
    if (!p.documentUrl) return false;
    const base = this.t(p.documentName || p.displayName || this.tenant.businessName).replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '').trim() || 'Document';
    try { await client.document(this.phone, p.documentUrl, `${base}.pdf`, caption); return true; }
    catch (e) { console.warn('[Flow] document failed', e.message); return false; }
  }

  /** Sends what the AI decided: its reply, then the brochure and product photos it asked for. */
  // The reply travels inside the photo caption (1 product) or the list text (several), so a product
  // answer is a single message instead of a text plus one photo each.
  async sendAi(d) {
    const all = await this.catalog();
    const items = (d.itemIds || []).map((id) => all.find((x) => x._id === id)).filter(Boolean);
    if (items.length) await this.showItems(items, d.reply, this.ai);
    else if (d.reply) await this.ai.text(this.phone, d.reply);
    if (d.sendDocument) await this.sendDocument(this.ai);
  }

  async finish(step) {
    const chosen = await this.item(this.state.itemId);
    const extra = { address: this.siteAddress(chosen) };
    await this.saveLead({ mergeData: { booking_note: this.state.rescheduling ? 'Rescheduled' : '' } });
    const visit = this.visitStep();
    if (this.local && visit?.field && this.lead?.bookedAt) extra[visit.field] = formatSlotLong(new Date(this.lead.bookedAt), this.lang);
    await this.bot.text(this.phone, this.t(this.L(step).text, extra));
    await this.raiseStatus('CONVERTED');
    this.state.stepId = null;
    this.state.done = true;
    if (step.alertTeam !== false) {
      const fields = this.fieldSummary();
      await this.alertTeam({
        kind: 'booking',
        headline: this.state.rescheduling ? 'Visit rescheduled' : 'New booking',
        details: fields.map(([l, v]) => `${l}: ${v}`).join(' · ') || 'Completed the conversation',
        text: `${this.state.rescheduling ? '🔁 *VISIT RESCHEDULED*' : `🎉 *NEW ${String(this.tenant.profile?.displayName || this.tenant.businessName).toUpperCase()} LEAD*`}\n\n• *Name:* ${this.lead.name || '—'}\n• *Phone:* +${this.phone}\n${fields.map(([l, v]) => `• *${l}:* ${v}`).join('\n')}`,
      });
    }
    this.state.rescheduling = false;
  }

  fieldSummary() {
    return this.flow.steps.filter((s) => s.field && this.lead?.data?.[s.field]).map((s) => [s.label || s.field, this.lead.data[s.field]]);
  }

  /** Parses a reply for the waiting step. null = not an answer; { invalid } = wrong format; { passed } = expired slot. */
  answer(step, message) {
    const iid = interactiveIdOf(message);
    const text = textOf(message).trim();
    if (step.type === 'choice') {
      const lower = text.toLowerCase();
      const te = this.L(step).options || [];
      const opt = step.options.find((o) => o.id === iid) || (text && step.options.find((o, i) => o.title.toLowerCase() === lower || o.label.toLowerCase() === lower || te[i]?.title?.toLowerCase() === lower));
      return opt ? { value: opt.label, next: opt.next, itemId: opt.itemId || null } : null;
    }
    if (step.type === 'slots') {
      const at = parseSlotId(iid);
      if (!at) return null;
      if (at.getTime() <= Date.now()) return { passed: true };
      return { value: formatSlotLong(at), bookedAt: at.toISOString() };
    }
    if (step.type === 'question' && step.input === 'file') {
      // Resume / document upload: the ConversationDO already copied the file to private storage (message._media).
      if (['document', 'image'].includes(message.type)) {
        const m = message._media;
        if (m?.tooLarge) return { invalid: true };
        const file = m?.key ? m.key.split('/').pop() : null;
        return { value: (m?.filename || message.document?.filename || (message.type === 'image' ? 'Photo of resume' : 'Resume')).slice(0, 120), file };
      }
      if (/^(later|skip|not now|no resume|don'?t have|dont have|i don'?t have)\b/i.test(text)) return { value: 'Will share later' };
      return ['audio', 'voice', 'video', 'sticker'].includes(message.type) ? { invalid: true } : null; // typed text: the AI may answer it
    }
    if (step.type === 'question') {
      if (!text) return null;
      switch (step.input) {
        case 'name': {
          const name = cleanName(text);
          return /^\p{L}[\p{L}\p{M} .'-]{0,79}$/u.test(name) && name.replace(/[^\p{L}]/gu, '').length >= 2 ? { value: name, isName: true } : { invalid: true };
        }
        case 'email': return EMAIL_RE.test(text) ? { value: text.toLowerCase() } : { invalid: true };
        case 'phone': { const p = normalizePhone(text); return p ? { value: `+${p}` } : { invalid: true }; }
        case 'number': return /^\d+(\.\d+)?$/.test(text.replace(/[, ]/g, '')) ? { value: text.replace(/[, ]/g, '') } : { invalid: true };
        default: return text.length <= 1000 ? { value: text } : { invalid: true };
      }
    }
    return null;
  }

  async accept(step, r) {
    const set = {};
    if (r.isName || step.field === 'name') set.name = r.value;
    if (r.bookedAt) set.bookedAt = r.bookedAt;
    if (r.point) this.state.point = r.point; // nearest projects first from now on
    if (r.area) this.state.area = r.area;    // and only that area's projects, when it has some
    await this.saveLead({ set, mergeData: { [step.field]: r.value, ...(r.point ? { [`${step.field}_map`]: mapsLink(r.point) } : {}), ...(r.file ? { [`${step.field}_file`]: r.file } : {}) } });
    this._catalog = null;
    await this.raiseStatus(step.setStatus);
    this.state.unexpected = 0;
    // The option is linked to a product/service: show its photo before moving on.
    const linked = await this.item(r.itemId);
    if (linked) this.state.itemId = linked._id; // e.g. the project whose site pin the location step sends
    if (linked) await this.sendItems([linked]);
    await this.advance(step, r.next || null);
  }

  pendingFor(step) {
    step = this.L(step);
    if (step.type === 'choice') return { question: this.t(step.text), options: step.options.map((o) => ({ id: o.id, title: o.title })) };
    if (step.type === 'slots') return { slots: true, question: this.t(step.text), options: buildVisitSlots(new Date(), 10, step.plan, this.lang).map((s) => ({ id: s.id, title: s.title })) };
    if (step.input === 'location') return { question: this.t(step.text), options: areasOf(this._catalog || []).map((a) => ({ id: `AREA_${a.key}`, title: [a.name, ...a.pincodes].join(' ') })) };
    return { question: this.t(step.text), options: [] };
  }

  /** The customer typed (or sent media) instead of answering. AI first, then nudge, then hand over. */
  async unexpected(step, message, invalid) {
    // "Is it possible today at 4?" while choosing a time: offer exactly that time as a one-tap booking.
    if (step.type === 'slots' && message.type === 'text') {
      const req = parseRequestedTime(textOf(message), new Date(), this.visitHours(step));
      if (req) return this.offerTime(step, req);
    }
    // "My budget is 20 lakhs" / "రెండు కోట్లు": exact answer from the real prices (never an AI guess about money).
    if (message.type === 'text') {
      const amount = parseAmount(textOf(message));
      if (amount) { const handled = await this.budgetReply(step, amount); if (handled) return handled; }
    }
    // "Book me today 4 PM" before the time step: remember it, say so, and carry on with this question.
    const visitStep = this.visitStep();
    if (step.type !== 'slots' && visitStep && message.type === 'text' && BOOK_INTENT.test(textOf(message))) {
      const req = parseRequestedTime(textOf(message), new Date(), this.visitHours(visitStep));
      if (req && !req.error) {
        this.state.wantTime = localTimeString(req.at);
        await this.bot.text(this.phone, this.U.timeNoted);
        return this.ask(step, { short: true });
      }
    }
    if (!invalid && await this.aiAvailable(message)) {
      const pending = this.pendingFor(step);
      const d = await aiDecide(this.env, { tenant: this.tenant, aiCfg: this.aiCfg, pending, catalog: await this.catalog(), customerPlace: this.customerPlace(), history: await recentTurns(this.env, this.tenant._id, this.phone), language: this.lang });
      // On the time step the AI may have misheard ("today 4 PM" → "Tomorrow 11 AM"): never book from its guess —
      // offer the time it understood as a ✅ button, so the customer confirms it with one tap.
      if (d?.action === 'select' && step.type === 'slots') {
        const at = parseSlotId(d.optionId);
        if (at && at.getTime() > Date.now()) return this.offerTime(step, { at });
      }
      if (d?.action === 'select' && step.type !== 'slots') {
        const fake = { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: d.optionId } } };
        const r = step.input === 'location' ? await this.answerLocation(fake) : this.answer(step, fake);
        if (r && !r.invalid && !r.passed && !r.prompted && !r.location) return this.accept(step, r);
      }
      if (d?.requestedTime && !SAYS_TIME.test(textOf(message))) d.requestedTime = null; // not said now: ignore
      // "రేపు మూడు గంటలకి…": the AI understood a day and time in any language → one-tap booking of it.
      if (d?.requestedTime && step.type === 'slots') {
        const req = checkLocalTime(d.requestedTime, new Date(), this.visitHours(step));
        if (req) return this.offerTime(step, req);
      }
      // Asked for a time before reaching the time step ("book today 4 PM" while choosing an area): keep it and
      // offer exactly that time when the time step comes — never hand the chat over for it.
      if (d?.requestedTime && step.type !== 'slots' && this.visitStep()) {
        this.state.wantTime = d.requestedTime;
        if (d.action === 'handoff') { await this.ai.text(this.phone, this.U.timeNoted); return this.ask(step, { short: true }); }
      }
      if (d?.action === 'answer') {
        await this.sendAi(d);
        // Keep the way forward in reach: after an AI answer the step's buttons come again (short line), unless
        // they are right above (the question was the last thing sent). A different step is asked in full.
        this.state.aiSinceAsk = (this.state.aiSinceAsk || 0) + 1;
        if (this.state.askedStep !== step.id) return this.ask(step);
        if (this.state.aiSinceAsk >= 2 || Date.now() - (this.state.askedAt || 0) > REASK_AFTER_MS || d.itemIds?.length) return this.ask(step, { short: true });
        return null;
      }
      if (d?.action === 'handoff') return this.aiHandoff(message, d.reply, step);
    }

    this.state.unexpected = (this.state.unexpected || 0) + 1;
    if (this.state.unexpected <= MAX_UNEXPECTED) {
      const tip = step.input === 'location' ? this.U.locationNotFound : this.msg(invalid || step.type === 'question' ? 'invalidInput' : 'nudge');
      await this.bot.text(this.phone, tip);
      return this.ask(step);
    }
    return this.handoff(message, null);
  }

  /** Photos of the products/services the AI talked about (max 3), sent as the AI. */
  /** After the flow (or with no flow): AI answers, otherwise the "completed" reply. */
  // "ok"/"thanks" get the closing message once and are then left alone (no AI call, no repeats).
  // Real questions go to the AI; without an answer the closing message is sent once, then a person takes over.
  async afterFlow(message) {
    const visit = this.visitStep();
    if (visit && this.upcomingBooking() && message.type === 'text') {
      const text = textOf(message);
      if (CANCEL_INTENT.test(text)) {
        this.state.cancelAsked = Date.now();
        return this.bot.buttons(this.phone, this.U.cancelAsk(this.bookingWords()), [{ id: 'BOOKING_CANCEL', title: this.U.cancelYes }, { id: 'BOOKING_KEEP', title: this.U.cancelNo }]);
      }
      if (RESCHEDULE_INTENT.test(text)) {
        this.reopenVisit(visit); this.state.rescheduling = true;
        const req = parseRequestedTime(text, new Date(), this.visitHours(visit));
        if (req) return this.offerTime(visit, req);
        return this.ask({ ...visit, _custom: true, text: this.U.rescheduleAsk(this.bookingWords()) });
      }
    }
    if (visit && this.state.done && message.type === 'text') {
      const text = textOf(message);
      const req = parseRequestedTime(text, new Date(), this.visitHours(visit));
      if (req || BOOK_INTENT.test(text)) {
        this.reopenVisit(visit);
        if (req) return this.offerTime(visit, req);
        const it = await this.item(this.state.itemId);
        return this.ask({ ...visit, _custom: true, text: this.U.askWhen(it?.name, this.visitWord() === 'visit') });
      }
    }
    if (message.type === 'text') {
      const amount = parseAmount(textOf(message));
      if (amount) { const handled = await this.budgetReply(null, amount); if (handled) return null; }
    }
    if (isAck(message)) {
      if (this.state.done && !this.state.closed) { this.state.closed = true; await this.bot.text(this.phone, this.msg('completed')); }
      return null;
    }
    if (this.aiCfg.answerAfterFlow !== false && await this.aiAvailable(message)) {
      const d = await aiDecide(this.env, { tenant: this.tenant, aiCfg: this.aiCfg, pending: null, catalog: await this.catalog(), customerPlace: this.customerPlace(), history: await recentTurns(this.env, this.tenant._id, this.phone), language: this.lang, booking: this.bookingSummary() });
      if (d?.action === 'handoff') return this.aiHandoff(message, d.reply, null);
      const visitStep = this.visitStep();
      if (d?.requestedTime && !SAYS_TIME.test(textOf(message))) d.requestedTime = null;
      if (d?.requestedTime && visitStep) {
        const req = checkLocalTime(d.requestedTime, new Date(), this.visitHours(visitStep));
        if (req) { this.reopenVisit(visitStep); return this.offerTime(visitStep, req); }
      }
      if (d?.reply || d?.sendDocument) return this.sendAi(d);
    }
    if (!this.state.done) return null;
    if (!this.state.closed) { this.state.closed = true; return this.bot.text(this.phone, this.msg('completed')); }
    return this.handoff(message, null);
  }

  // ---------- budget ----------
  /**
   * A budget the customer stated: on a budget question, the range it falls in is picked for them; otherwise
   * the projects that fit (or, if none, the closest ones) are shown, then the waiting question again.
   */
  async budgetReply(step, amount) {
    if (step?.type === 'choice') {
      const opt = step.options.find((o) => { const r = amountRange(o.label) || amountRange(o.title); return r && amount >= r[0] && amount <= r[1]; });
      if (opt) { await this.accept(step, { value: opt.label, next: opt.next, itemId: opt.itemId || null }); return true; }
    }
    const priced = (await this.catalog()).map((it) => ({ it, p: parseAmount(it.price) })).filter((x) => x.p);
    if (!priced.length) return null;
    const fit = priced.filter((x) => x.p <= amount * 1.05).sort((a, b) => b.p - a.p);   // best that fit first
    const pick = (fit.length ? fit : priced.sort((a, b) => a.p - b.p)).slice(0, 3).map((x) => x.it);
    await this.sendItemList(pick.length > 1 ? pick : [...pick], (fit.length ? this.U.budgetFits : this.U.budgetClosest)(rupees(amount)));
    if (step) await this.ask(step, { short: true });
    return true;
  }

  // ---------- booking ----------
  upcomingBooking() { const at = this.lead?.bookedAt && new Date(this.lead.bookedAt); return at && at.getTime() > Date.now() ? at : null; }
  /** "site visit on Thursday, 26 Nov 2026 at 10:00 AM" (for the customer, in their language). */
  bookingWords() {
    const at = this.upcomingBooking();
    return this.U.bookingWord(at ? formatSlotLong(at, this.lang) : '—', this.visitWord() === 'visit');
  }
  /** For the AI: what is already booked. */
  bookingSummary() {
    const at = this.upcomingBooking(); if (!at) return null;
    const pick = this.flow.steps.find((s) => s.type === 'choice' && s.options?.some((o) => o.itemId));
    const project = pick && this.lead?.data?.[pick.field];
    return `${this.visitWord() === 'visit' ? 'site visit' : 'booking'}${project ? ` to ${project}` : ''} on ${formatSlotLong(at)}`;
  }
  visitStep() { return this.flow.steps.find((s) => s.type === 'slots') || null; }

  /**
   * First reply to a campaign about one project: no location or budget questions — its photo and details,
   * an answer if they asked something, then (their name if we don't have it and) the visit times.
   * Returns false when the project or the visit step is gone (then the normal flow runs).
   */
  async startFromCampaign(message, iid) {
    const it = await this.item(this.state.campaignItem);
    const visit = this.visitStep();
    this.state.campaignItem = null;
    if (!it || !visit) return false;
    // The campaign's template language ("hi", "pa_IN", "en_US") says which language they were written to.
    if (!this.lang) { const l = String(this.state.campaignLang || 'en').split('_')[0]; await this.setLang(isLang(l) ? l : 'en'); }
    await this.raiseStatus('ENGAGED');
    await this.rememberItem(it);
    await this.sendItem(it);
    const nameStep = this.flow.steps.find((s) => s.type === 'question' && s.input === 'name');
    const needName = nameStep && !(nameStep.field && this.lead?.data?.[nameStep.field]);
    const target = needName ? nameStep : visit;
    const text = textOf(message).trim();
    const asked = !iid && text.length > 2 && !isGreeting(message) && !isAck(message);
    this.state.skipTo = visit.id;
    if (asked) { // "Price?", "parking undha?", a voice note…: answer it, then ask the next thing
      this.state.stepId = target.id; this.state.unexpected = 0;
      if (target === visit) this.state.skipTo = null;
      await this.unexpected(target, message, false);
    } else {
      await this.advance(null);
    }
    return true;
  }
  visitWord() { return this.tenant.industry === 'real_estate' ? 'visit' : 'book'; }
  visitHours(step) { return { from: step.hoursFrom || '09:00', to: step.hoursTo || '19:00' }; }
  /** Back to the time step after a finished chat (one booking per visit; each new one alerts the team). */
  reopenVisit(visit) {
    this.state.done = false; this.state.closed = false;
    this.state.stepId = visit.id; this.state.unexpected = 0;
  }

  /** The customer typed a day/time: one tap books exactly that, or say why not and show the times we have. */
  async offerTime(step, req) {
    const listed = buildVisitSlots(new Date(), 3, step.plan, this.lang);
    const visit = this.visitWord() === 'visit';
    this.state.askedAt = Date.now(); this.state.askedStep = step.id; this.state.unexpected = 0;
    if (!req.error) {
      const others = listed.filter((s) => s.at.getTime() !== req.at.getTime()).slice(0, 2);
      return this.bot.buttons(this.phone, (req.noted ? this.U.notedTimeWorks : this.U.timeWorks)(formatSlotLong(req.at, this.lang), visit),
        [{ id: `SLOT_${req.at.getTime()}`, title: ((t) => (`✅ ${t}`.length <= 20 ? `✅ ${t}` : t))(formatSlotShort(req.at, new Date(), this.lang)) }, ...others.map((s) => ({ id: s.id, title: s.title }))]);
    }
    const h = this.visitHours(step);
    const why = req.error === 'hours' ? this.U.outsideHours(clockLabel(h.from), clockLabel(h.to), visit) : req.error === 'soon' ? this.U.tooSoon : this.U.tooFar;
    const first = req.error === 'far' ? null : earliestSlot(new Date(), h);
    const buttons = [
      ...(first ? [{ id: `SLOT_${first.getTime()}`, title: formatSlotShort(first, new Date(), this.lang) }] : []),
      ...listed.filter((s) => !first || s.at.getTime() !== first.getTime()).map((s) => ({ id: s.id, title: s.title })),
    ].slice(0, 3);
    return this.bot.buttons(this.phone, `${why}${first ? ` ${this.U.earliestToday(formatSlotLong(first, this.lang))}` : ''} ${this.U.pickTimes}`, buttons);
  }

  /** Opened a project after their visit was booked (or while choosing a time): offer a visit for it. */
  async offerVisitFor(it) {
    const visit = this.visitStep();
    if (!visit || !(this.state.done || this.state.stepId === visit.id)) return;
    if (Date.now() - (this.state.offeredAt || 0) < REASK_AFTER_MS) return; // one offer per 15 minutes (each message costs)
    this.state.offeredAt = Date.now();
    if (this.state.done) this.reopenVisit(visit);
    await this.ask({ ...visit, _custom: true, text: this.U.offerVisit(it.name, this.visitWord() === 'visit') });
  }

  /**
   * A voice note the AI couldn't make sense of is usually a bad transcript (Indian languages are hard for the
   * speech engine), not a customer who needs a person. Ask once to type it or send it again; a second unclear
   * voice note within 10 minutes goes to the team as usual. Returns true when it asked.
   */
  async unclearVoice(message) {
    if (!message?.voice) return false;
    if (Date.now() - (this.state.voiceRetryAt || 0) < 10 * 60 * 1000) return false;
    this.state.voiceRetryAt = Date.now();
    await this.bot.text(this.phone, this.U.voiceRetry);
    return true;
  }

  /**
   * The AI couldn't answer from the business information. Only a customer who asks for a person (or a call)
   * gets the chat handed over and the bot paused; anyone else hears that the team will follow up, the team is
   * alerted, and the bot carries on with the booking steps — a question about schools shouldn't stop a booking.
   */
  async aiHandoff(message, reply, step) {
    if (await this.unclearVoice(message)) return true;
    const said = textOf(message).replace(/\(English:[^)]*\)/i, '').trim();
    if (WANTS_PERSON.test(textOf(message))) return this.handoff(message, reply);
    if (reply) await this.ai.text(this.phone, reply);
    if (Date.now() - (this.state.questionAlertAt || 0) > 10 * 60 * 1000) { // one alert per 10 minutes per chat
      this.state.questionAlertAt = Date.now();
      await this.alertTeam({
        kind: 'handoff', headline: 'Question for your team',
        details: `They asked: ${said.replace(/\s+/g, ' ').slice(0, 200)}`,
        text: `❓ *QUESTION FOR YOUR TEAM*\n\n• *Name:* ${this.lead?.name || '—'}\n• *Phone:* +${this.phone}\n• *They asked:* ${said}\n\nThe bot is still running this chat (the booking continues). Reply from the Inbox if needed.`,
      });
    }
    if (step) return this.ask(step, { short: true });
    return null;
  }

  /** Hands the chat to the team: tells the customer, pauses the bot for this chat, alerts the team. */
  async handoff(message, aiReply) {
    if (aiReply) await this.ai.text(this.phone, aiReply);
    else await this.bot.text(this.phone, this.msg('handoff'));
    await this.saveLead({ set: { botPaused: true } });
    this.state.unexpected = 0; // when the team turns the bot back on, it continues from this step
    const said = message.type === 'text' ? (message.text?.body || '').trim() : `(sent ${/^[aeiou]/i.test(message.type) ? 'an' : 'a'} ${message.type} message)`;
    await this.alertTeam({
      kind: 'handoff',
      headline: 'Customer needs a person',
      details: `Last message: ${said.replace(/\s+/g, ' ').slice(0, 200)}`,
      text: `📞 *CUSTOMER NEEDS A PERSON*\n\n• *Name:* ${this.lead?.name || '—'}\n• *Phone:* +${this.phone}\n• *Their message:* ${said}\n\nThe bot is paused for this chat. Reply from the Inbox.`,
    });
  }

  /** WhatsApp alert to the business's team number; result recorded on the lead. */
  async alertTeam({ kind, headline, details, text }) {
    // Done or handed over and still nobody's: share it out now (rules that matched nothing use the fallback).
    if (!this.lead?.assignedTo) { const before = this.lead; this.lead = await this.assignNow('final'); if (this.lead !== before && this.lead?.assignedTo) await publish(this.env, this.tenant._id, 'lead:update', { lead: this.lead }); }
    if (kind) await publish(this.env, this.tenant._id, 'alert', { kind, headline, details, phone: this.phone, name: this.lead?.name || '', assignedTo: this.lead?.assignedTo || null });
    const tpl = this.tenant.templates || {};
    const to = this.tenant.adminNotificationPhone;
    let messageId = null; let error = null;
    let res = null;
    // Templates in order of preference (e.g. "team_booking_alert,team_lead_alert": a new one still waiting for
    // Meta's approval falls back to the approved one), then a normal message.
    const names = String(tpl.adminAlertName || '').split(',').map((x) => x.trim()).filter(Boolean);
    const params = [headline, this.lead?.name || 'Customer', `+${this.phone}`, details].map((v) => String(v || '-').replace(/\s+/g, ' ').trim() || '-');
    for (const name of names) {
      try { res = await this.admin.template(to, name, params, tpl.adminAlertLanguage || 'en'); error = null; break; } catch (err) {
        // Not approved yet / wrong name or language: try the next one, finally a normal message (works while the
        // team number has messaged the business number in the last 24 hours).
        error = `Template "${name}": ${err.text || err.message}`;
        console.warn('[Flow] team alert template failed:', error);
      }
    }
    if (!res) {
      try { res = await this.admin.text(to, text); if (error) error = null; } catch (err) {
        const why = err.text || err.message;
        error = error ? `${error} · Normal message also failed: ${why}` : why;
        console.warn('[Flow] team alert failed:', error);
      }
    }
    messageId = res?.messages?.[0]?.id || null;
    await this.saveLead({ set: { adminAlertStatus: error ? 'FAILED' : 'SENT', adminAlertAt: new Date().toISOString(), adminAlertMessageId: messageId, adminAlertError: error } });
  }
}
