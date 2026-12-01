// WhatsApp agent for any business — Cloudflare Worker entry: API, Meta webhook, WebSockets, dashboard.
import { Hono } from 'hono';
import { ConversationDO } from './do/conversation.js';
import { BusinessHub } from './do/hub.js';
import {
  getTenant, rowToTenant, getTenantByPhoneNumberId, getTenantByKeyHash, listTenants, insertTenant, updateTenant, publicTenant, tenantAccessToken,
  getLead, upsertLead, updateLeads, listLeads, leadStats, listChats, listMessages, applyMessageStatus,
} from './lib/db.js';
import { sha256Hex, safeEqual, verifyMetaSignature, generateApiKey, encryptToken, TENANT_KEY_PREFIX, signWsTicket, verifyWsTicket } from './lib/crypto.js';
import { normalizePhone, isValidPhone, parseCsv, pickPhone, pickName, nowIso } from './lib/text.js';
import { validateFlow, validateProfile, validateAi, flowFields } from './lib/flow.js';
import { translateFlow, translateCatalogs, isLang, LANGS } from './lib/lang.js';
import { LANGUAGES } from './lib/i18n/languages.js';
import { assignSettings, validateAssign, setAssignee, shareUnassigned, shareEverywhere, releaseMember, workload, canSee, onlyFor } from './lib/assign.js';
import { scheduleBetween, setFollowUp, dueReminders, validAt } from './lib/schedule.js';
import { recordEvent, findProblems, runMonitor, dailySummary } from './lib/monitor.js';
import { forgetCustomer, applyRetention } from './lib/privacy.js';
import { runBackup, lastBackup } from './lib/backup.js';
import { archiveOld } from './lib/archive.js';
import { forwardWebhook, otherCells, FORWARDED } from './lib/cells.js';
import { MEMBER_KEY_PREFIX, SESSION_PREFIX, ROLES, createMember, listMembers, getMember, memberByKey, memberKey, revokeMember, memberAuth, setAvailable,
  startTwoStep, confirmTwoStep, checkTwoStep, disableTwoStep, signSession, verifySession, audit, recentActivity, describeAction, agentMayDo, managerMayDo } from './lib/team.js';
import { TEMPLATES, flowFromTemplate, getTemplate, personalizeFlow } from './lib/templates.js';
import { WhatsAppClient } from './lib/whatsapp.js';
import { cleanFilter, reportSummary, reportRows, reportCount, reportPeople, reportCsv } from './lib/report.js';
import { sendingSettings, dailyLimit, usage, sendingWindow, daysNeeded, costEach, cleanSending, templateShape, cleanParams, createCampaign, getCampaign, listCampaigns, listRecipients,
  dailyHistory, waitingQueue, recentSends, planSending, siteDay, setCampaignStatus, pauseAll, applyRecipientStatus, refreshMetaLimits, PAUSE_REASONS } from './lib/campaigns.js';
import { outboundRecorder, publish } from './lib/chatlog.js';
import { aiDecide } from './lib/ai.js';
import { MEDIA_FILE, moveInboundToPrivate } from './lib/media.js';
import { ITEM_FIELDS, cleanDetails, resolveMapPoint } from './lib/itemfields.js';
import { geocode, reverseGeocode } from './lib/geo.js';
import { pushConfigured, saveSubscription, deleteSubscription, getSubscription, sendPush, NOTIFY_KINDS, testPushPayload, markSent, recordAck, deliveryHealth } from './lib/push.js';
import { takeAiReply, layoutOf, listCatalog, getItem, insertItem, updateItem, deleteItem, MAX_CATALOG_ITEMS } from './lib/db.js';

export { ConversationDO, BusinessHub };

const app = new Hono();
const REPLY_WINDOW_MS = 24 * 3600 * 1000;
const fail = (c, status, error, extra = {}) => c.json({ success: false, error, ...extra }, status);
const isId = (s) => /^[0-9a-f-]{36}$/i.test(String(s || ''));

// ---------------- security ----------------
// Browser hardening on everything the Worker answers (static files get the same from public/_headers).
app.use('*', async (c, next) => {
  await next();
  if (c.res.status === 101) return; // live-update connection
  try {
    const h = c.res.headers;
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    h.set('X-Frame-Options', 'DENY');
    if (c.req.path.startsWith('/api/')) h.set('Cache-Control', 'no-store');
  } catch { /* read-only headers (static files carry their own from public/_headers) */ }
});
const MAX_BODY = { '/webhook': 2 * 1024 * 1024 };
app.use('*', async (c, next) => {
  const len = Number(c.req.header('content-length') || 0);
  const max = MAX_BODY[c.req.path] ?? 12 * 1024 * 1024;   // uploads: 10 MB CSV / 5 MB photos + form overhead
  if (len > max) return fail(c, 413, 'Request too large.');
  return next();
});
const clientIp = (c) => c.req.header('cf-connecting-ip') || 'unknown';
/** Cloudflare rate limiter; allows the request if the limiter is not configured. */
const limited = async (binding, key) => { try { return binding ? !(await binding.limit({ key })).success : false; } catch { return false; } };

app.onError((err, c) => {
  console.error('[Worker] unhandled:', err.stack || err.message);
  c.executionCtx?.waitUntil?.(recordEvent(c.env, 'server_error', `${c.req.method} ${c.req.path}: ${err.message}`));
  return fail(c, 500, 'Internal Server Error');
});

// ---------------- auth ----------------
async function resolveApiKey(env, key) {
  if (!key) return null;
  if (key.startsWith(SESSION_PREFIX)) return verifySession(env, key);
  if (key.startsWith(MEMBER_KEY_PREFIX)) {
    const m = await memberByKey(env, key);
    if (!m) return null;
    if (m.totp_on) return { needsTwoStep: true }; // only through /auth/session, with the code
    const t = m.tenant_id ? await getTenant(env, m.tenant_id) : null;
    if (m.tenant_id && (!t || !t.isActive)) return null;
    return memberAuth(m, t?.businessName || null);
  }
  if (env.ADMIN_API_KEY && env.ADMIN_API_KEY.length >= 32 && await safeEqual(key, env.ADMIN_API_KEY)) return { role: 'admin' };
  if (key.startsWith(TENANT_KEY_PREFIX)) {
    const t = await getTenantByKeyHash(env, await sha256Hex(key));
    if (t && t.isActive) return { role: 'tenant', tenantId: t._id, businessName: t.businessName };
  }
  return null;
}
const bearer = (c) => (c.req.header('authorization') || '').match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null;

app.use('/api/*', async (c, next) => {
  const ip = clientIp(c);
  if (await limited(c.env.API_LIMIT, `api:${ip}`)) return fail(c, 429, 'Too many requests. Please wait a moment.');
  const auth = await resolveApiKey(c.env, bearer(c));
  if (!auth) {
    // Guessing keys: after 20 wrong keys a minute from one address, block it for the rest of the minute.
    if (await limited(c.env.AUTH_LIMIT, `auth:${ip}`)) return fail(c, 429, 'Too many failed sign-in attempts. Try again in a minute.');
    return fail(c, 401, 'Missing or invalid API key. Send "Authorization: Bearer <key>".');
  }
  if (auth.needsTwoStep) return fail(c, 401, 'This key uses 2-step sign-in. Sign in on the dashboard with your code.');
  // Agents: inbox, leads and bookings; everything else (settings, flow, products, broadcasts, team) is for owners.
  if (auth.memberRole === 'agent' && !agentMayDo(c.req.method, c.req.path)) return fail(c, 403, 'Your role (agent) can use the Inbox, Leads, Confirmed and Schedule pages. Ask the business owner for this.');
  if (auth.memberRole === 'manager' && auth.role === 'tenant' && !managerMayDo(c.req.method, c.req.path)) return fail(c, 403, 'Only the business owner can add or remove people, change keys or the WhatsApp account, or delete a customer\'s data.');
  c.set('auth', auth);
  await next();
  // Activity log: every change, with who made it.
  if (c.req.method !== 'GET' && c.res.status < 400 && !/^\/api\/(push|ws-ticket|me)\//.test(c.req.path) && !/^\/api\/team\/[^/]+\/[^/]+\/key$/.test(c.req.path) && !/\/read$/.test(c.req.path) && !/\/(preview|ai-test|translate)$/.test(c.req.path)) {
    const seg = c.req.path.split('/')[3];
    c.executionCtx.waitUntil(audit(c.env, auth, describeAction(c.req.method, c.req.path), '', isId(seg) ? seg : auth.tenantId || null));
  }
});
const requireAdmin = (c, next) => (c.get('auth').role === 'admin' ? next() : fail(c, 403, 'Admin access required.'));
/** Admins, or the business whose id is in the URL. */
const tenantAccess = (param = 'tid') => async (c, next) => {
  const id = c.req.param(param);
  if (!isId(id)) return fail(c, 400, 'Invalid business id');
  const a = c.get('auth');
  if (a.role === 'admin' || a.tenantId === id) return next();
  return fail(c, 403, 'You do not have access to this business.');
};

// ---------------- sign-in: a key (and 2-step code) → a session ----------------
app.post('/auth/session', async (c) => {
  const ip = clientIp(c);
  if (await limited(c.env.AUTH_LIMIT, `signin:${ip}`)) return fail(c, 429, 'Too many sign-in attempts. Try again in a minute.');
  const b = await c.req.json().catch(() => ({}));
  const key = String(b.key || '').trim();
  let auth = null;
  if (key.startsWith(MEMBER_KEY_PREFIX)) {
    const m = await memberByKey(c.env, key);
    if (m) {
      if (m.totp_on && !b.code) return c.json({ success: false, needsCode: true, error: 'Enter the 6-digit code from your authenticator app.' }, 401);
      if (!(await checkTwoStep(c.env, m, b.code))) { await limited(c.env.AUTH_LIMIT, `auth:${ip}`); return c.json({ success: false, needsCode: true, error: 'That code is not right. Use the newest code in your authenticator app.' }, 401); }
      const t = m.tenant_id ? await getTenant(c.env, m.tenant_id) : null;
      if (!m.tenant_id || (t && t.isActive)) auth = memberAuth(m, t?.businessName || null);
    }
  } else if (!key.startsWith(SESSION_PREFIX)) auth = await resolveApiKey(c.env, key);
  if (!auth) { await limited(c.env.AUTH_LIMIT, `auth:${ip}`); return fail(c, 401, 'That key is not valid.'); }
  const hours = b.remember ? 24 * 30 : 12;
  const token = await signSession(c.env, auth, hours);
  await audit(c.env, auth, 'Signed in', b.remember ? 'kept signed in on this device' : '');
  return c.json({ success: true, token, expiresAt: new Date(Date.now() + hours * 3600e3).toISOString(), auth });
});

// ---------------- health ----------------
app.get('/health', async (c) => {
  // A real row: 'SELECT 1' reads nothing, so it still says OK when the database refuses reads.
  try { await c.env.DB.prepare('SELECT id FROM tenants LIMIT 1').first(); return c.json({ status: 'OK', d1: 'up', timestamp: nowIso() }); }
  catch { return c.json({ status: 'DEGRADED', d1: 'down', timestamp: nowIso() }, 503); }
});

// ---------------- Meta webhook ----------------
/**
 * The phone's background script calls this when the browser silently replaced its notification address
 * (happens on some phones and after updates). Proof = knowing the old address, which only that device and the push service have.
 */
app.post('/push/renew', async (c) => {
  if (await limited(c.env.AUTH_LIMIT, `renew:${clientIp(c)}`)) return fail(c, 429, 'Too many requests.');
  const b = await c.req.json().catch(() => ({}));
  if (!pushConfigured(c.env) || typeof b.oldEndpoint !== 'string' || b.oldEndpoint.length > 1000 || !validSub(b.subscription)) return fail(c, 400, 'Invalid request.');
  const old = await getSubscription(c.env, b.oldEndpoint);
  if (!old) return fail(c, 404, 'Unknown device.');
  const s = b.subscription;
  await saveSubscription(c.env, { scope: old.scope, endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, prefs: old.prefs, userAgent: c.req.header('user-agent') });
  if (s.endpoint !== old.endpoint) await deleteSubscription(c.env, old.endpoint);
  console.log('[Push] a device renewed its notification address');
  return c.json({ success: true });
});

/** The phone's background script: "this alert just arrived" (lets us tell, per phone, whether alerts get through when the app is closed). */
app.post('/push/ack', async (c) => {
  if (await limited(c.env.API_LIMIT, `ack:${clientIp(c)}`)) return fail(c, 429, 'Too many requests.');
  const b = await c.req.json().catch(() => ({}));
  const sentAt = Number(b.sentAt); const now = Date.now();
  if (typeof b.endpoint !== 'string' || b.endpoint.length > 1000 || !Number.isFinite(sentAt) || sentAt > now + 5000 || sentAt < now - 26 * 3600e3) return fail(c, 400, 'Invalid request.');
  const ok = await recordAck(c.env, b.endpoint, { sentAt, awake: b.awake === true, test: b.test === true });
  return ok ? c.json({ success: true }) : fail(c, 404, 'Unknown device.');
});

app.get('/webhook', async (c) => {
  const expected = c.env.WHATSAPP_VERIFY_TOKEN;
  const token = c.req.query('hub.verify_token');
  if (expected && c.req.query('hub.mode') === 'subscribe' && token && await safeEqual(token, expected)) return c.text(c.req.query('hub.challenge') || '');
  return c.text('Forbidden', 403);
});

app.post('/webhook', async (c) => {
  const raw = await c.req.arrayBuffer();
  const secret = c.env.META_APP_SECRET;
  if (secret) {
    if (!await verifyMetaSignature(secret, raw, c.req.header('x-hub-signature-256'))) return c.text('Invalid signature', 401);
  } else if (c.env.ALLOW_UNSIGNED_WEBHOOKS !== 'true') {
    console.error('[Webhook] META_APP_SECRET is not set — rejecting.');
    return c.text('Webhook secret not configured', 500);
  }
  let body;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return c.text('Bad JSON', 400); }

  const tenants = new Map();
  const tenantFor = async (pnid) => {
    if (!tenants.has(pnid)) tenants.set(pnid, await getTenantByPhoneNumberId(c.env, pnid));
    return tenants.get(pnid);
  };

  let elsewhere = false; // a number this database doesn't have: another cell's business
  try {
    for (const entry of body?.entry || []) {
      for (const change of entry?.changes || []) {
        const v = change?.value; const pnid = v?.metadata?.phone_number_id;
        if (!pnid) continue;
        const tenant = await tenantFor(pnid);
        if (!tenant) { elsewhere = true; if (!otherCells(c.env).length) console.warn(`[Webhook] no business for phone number id ${pnid}`); continue; }
        const names = new Map((v.contacts || []).map((x) => [x?.wa_id, x?.profile?.name]));
        // Messages: stored durably in the chat's Durable Object before we answer Meta.
        for (const m of v.messages || []) {
          if (!m?.id || !m?.from) continue;
          const stub = c.env.CONVERSATION.get(c.env.CONVERSATION.idFromName(`${tenant._id}:${m.from}`));
          await stub.enqueue({ tenantId: tenant._id, from: m.from, profileName: names.get(m.from) || null, message: m });
        }
        // Delivery statuses: applied straight to D1 (idempotent; a failure makes Meta retry).
        for (const s of v.statuses || []) if (s?.id && s?.status) await applyStatus(c.env, tenant, s);
      }
    }
    if (elsewhere && !c.req.header(FORWARDED)) await forwardWebhook(c.env, raw, c.req.header('x-hub-signature-256'));
  } catch (err) {
    console.error('[Webhook] could not store events, asking Meta to retry:', err.message);
    return c.text('Retry later', 500);
  }
  return c.text('OK');
});

const MARKETING_OPT_OUT = 131050;
const RANK = { SENT: 1, DELIVERED: 2, READ: 3 };
async function applyStatus(env, tenant, s) {
  const up = String(s.status).toUpperCase();
  const err = s.errors?.[0];
  const errorText = err ? `${err.code}: ${err.error_data?.details || err.message || err.title || 'Unknown error'}` : null;
  const at = s.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : nowIso();
  const msg = await applyMessageStatus(env, tenant._id, s.id, s.status, errorText, at);
  const camp = await applyRecipientStatus(env, tenant._id, s.id, s.status, err).catch((e) => { console.warn('[Campaigns] status failed:', e.message); return null; });
  if (camp?.action === 'opted_out') await updateLeads(env, tenant._id, 'phone = ?', [camp.phone], { status: 'COLD' });
  if (camp?.action?.startsWith('pause_')) {
    const reason = camp.action.slice(6);
    if (await pauseAll(env, tenant._id, reason) || camp.paused) {
      await env.HUB.get(env.HUB.idFromName(tenant._id)).notify(tenant._id, 'broadcast', { title: '⏸️ Broadcast paused', body: `${PAUSE_REASONS[reason]} (${camp.error})`.slice(0, 180), url: '/#/broadcast', tag: 'campaign-paused' }).catch(() => {});
    }
  }
  if (msg) await publish(env, tenant._id, 'message:status', { id: msg._id, waMessageId: s.id, phone: msg.phone, status: msg.status, error: msg.error });
  const changed = [];
  if (up === 'FAILED') {
    changed.push(...await updateLeads(env, tenant._id, 'last_broadcast_message_id = ?', [s.id], { broadcastStatus: 'FAILED', broadcastStatusAt: at, broadcastError: errorText, ...(err?.code === MARKETING_OPT_OUT ? { status: 'COLD' } : {}) }));
    changed.push(...await updateLeads(env, tenant._id, 'admin_alert_message_id = ?', [s.id], { adminAlertStatus: 'FAILED', adminAlertError: errorText }));
  } else if (RANK[up]) {
    const earlier = Object.keys(RANK).filter((k) => RANK[k] < RANK[up]);
    changed.push(...await updateLeads(env, tenant._id, `last_broadcast_message_id = ? AND (broadcast_status IS NULL OR broadcast_status IN (${earlier.map(() => '?').join(',') || "''"}))`, [s.id, ...earlier], { broadcastStatus: up, broadcastStatusAt: at }));
    if (up !== 'SENT') changed.push(...await updateLeads(env, tenant._id, "admin_alert_message_id = ? AND admin_alert_status = 'SENT'", [s.id], { adminAlertStatus: 'DELIVERED' }));
  }
  for (const lead of changed) await publish(env, tenant._id, 'lead:update', { lead });
}

// ---------------- live dashboard WebSocket ----------------
app.get('/ws', async (c) => {
  if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
  const tenantId = c.req.query('tenant');
  const ticket = isId(tenantId) ? await verifyWsTicket(c.env, c.req.query('ticket'), tenantId) : false;
  if (!ticket) return c.text('Unauthorized', 401);
  // An agent's ticket names them: the hub then sends that dashboard only their own leads.
  const headers = new Headers(c.req.raw.headers); headers.delete('X-Agent-Member'); headers.delete('X-Team-Member');
  if (ticket.member) headers.set('X-Agent-Member', ticket.member);
  if (ticket.who) headers.set('X-Team-Member', ticket.who);
  return c.env.HUB.get(c.env.HUB.idFromName(tenantId)).fetch(new Request(c.req.raw, { headers }));
});
/** One-minute pass for the live-updates connection, so the API key never appears in a URL or log. */
app.post('/api/ws-ticket/:tid', tenantAccess(), async (c) => c.json({ success: true, ticket: await signWsTicket(c.env, c.req.param('tid'), 60, onlyFor(c.get('auth')), c.get('auth').memberId || null) }));

// ---------------- businesses (tenants) ----------------
const templateSummaries = () => TEMPLATES.map(({ key, name, description, icon }) => ({ key, name, description, icon, itemFields: ITEM_FIELDS[key] || ITEM_FIELDS.general }));
const tenantPayload = (t) => ({ success: true, data: publicTenant(t), fields: flowFields(t.flow), templates: templateSummaries() });

app.get('/api/tenants/me', (c) => c.json({ success: true, auth: c.get('auth') }));

// ---------------- phone notifications ----------------
const pushScope = (a) => (a.role === 'admin' ? '*' : a.tenantId);
const cleanPrefs = (p) => Object.fromEntries(NOTIFY_KINDS.map((k) => [k, p?.[k] !== false]));
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /\.notify\.windows\.com$/, /^push\.services\.mozilla\.com$/];
const pushHostOk = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && !x.port && PUSH_HOSTS.some((re) => re.test(x.hostname)); } catch { return false; } };
const validSub = (s) => s && typeof s.endpoint === 'string' && pushHostOk(s.endpoint) && s.endpoint.length < 1000
  && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string' && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;

app.get('/api/push/key', (c) => c.json({ success: true, enabled: pushConfigured(c.env), publicKey: c.env.VAPID_PUBLIC_KEY || null, kinds: NOTIFY_KINDS }));

/** Turns notifications on for this phone/computer (or updates its choices). */
app.post('/api/push/subscribe', async (c) => {
  if (!pushConfigured(c.env)) return fail(c, 503, 'Notifications are not set up on the server yet.');
  const b = await c.req.json().catch(() => ({}));
  if (!validSub(b.subscription)) return fail(c, 400, 'Invalid subscription.');
  const prefs = cleanPrefs(b.prefs);
  await saveSubscription(c.env, { scope: pushScope(c.get('auth')), endpoint: b.subscription.endpoint, p256dh: b.subscription.keys.p256dh, auth: b.subscription.keys.auth, prefs, userAgent: c.req.header('user-agent'), memberId: onlyFor(c.get('auth')) });
  return c.json({ success: true, prefs });
});

/** This device's saved choices. */
app.post('/api/push/status', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const sub = b.endpoint ? await getSubscription(c.env, String(b.endpoint)) : null;
  if (!sub || sub.scope !== pushScope(c.get('auth'))) return c.json({ success: true, subscribed: false });
  return c.json({ success: true, subscribed: true, prefs: cleanPrefs(sub.prefs), health: deliveryHealth(sub) });
});

app.post('/api/push/unsubscribe', async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const sub = b.endpoint ? await getSubscription(c.env, String(b.endpoint)) : null;
  if (sub && sub.scope === pushScope(c.get('auth'))) await deleteSubscription(c.env, sub.endpoint);
  return c.json({ success: true });
});

/** Sends a test notification to this device only. */
app.post('/api/push/test', async (c) => {
  if (!pushConfigured(c.env)) return fail(c, 503, 'Notifications are not set up on the server yet.');
  const b = await c.req.json().catch(() => ({}));
  const sub = b.endpoint ? await getSubscription(c.env, String(b.endpoint)) : null;
  if (!sub || sub.scope !== pushScope(c.get('auth'))) return fail(c, 404, 'Turn notifications on first.');
  // "Test with the app closed": the phone gets it a little later, after the app has been closed and the screen locked.
  const delay = Math.min(60, Math.max(0, Math.round(Number(b.delay) || 0)));
  if (delay) {
    await c.env.HUB.get(c.env.HUB.idFromName(`pushtest:${await sha256Hex(sub.endpoint)}`)).scheduleTestPush(sub.endpoint, delay * 1000);
    return c.json({ success: true, scheduled: true, delay });
  }
  let r; const payload = testPushPayload(false);
  try { r = await sendPush(c.env, sub, payload, { urgency: 'high' }); } // same path as a real customer message
  catch (err) { return fail(c, 502, `Could not reach the notification service: ${err.message}`); }
  if (r.gone) { await deleteSubscription(c.env, sub.endpoint); return fail(c, 410, 'This device turned notifications off. Turn them on again.'); }
  if (!r.ok) return fail(c, 502, `The notification service refused it (${r.status}).`);
  await markSent(c.env, sub.endpoint, payload.at);
  return c.json({ success: true });
});
app.get('/api/templates', (c) => c.json({ success: true, data: TEMPLATES }));

app.get('/api/tenants', async (c) => {
  const a = c.get('auth');
  const list = await listTenants(c.env, a.role === 'admin' ? null : a.tenantId);
  return c.json({ success: true, count: list.length, data: list.map(publicTenant) });
});

app.post('/api/tenants', requireAdmin, async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const errors = [];
  const businessName = String(b.businessName || '').trim();
  const phoneNumberId = String(b.phoneNumberId || '').trim();
  const accessToken = String(b.accessToken || '').trim();
  const adminPhone = normalizePhone(b.adminNotificationPhone);
  if (!businessName) errors.push('Business name is required.');
  if (!/^\d{5,30}$/.test(phoneNumberId)) errors.push('Phone number ID must be digits (from Meta → WhatsApp → API Setup).');
  if (!accessToken) errors.push('Access token is required.');
  if (!isValidPhone(adminPhone)) errors.push('Team alert number must include the country code.');
  const industry = getTemplate(b.industry).key;
  const { value: profile, errors: pErr } = validateProfile({ displayName: b.displayName || businessName, address: b.address, latitude: b.latitude, longitude: b.longitude, faq: [] });
  errors.push(...pErr);
  if (errors.length) return fail(c, 400, errors[0], { errors });
  if (await getTenantByPhoneNumberId(c.env, phoneNumberId)) return fail(c, 409, 'That phone number ID is already connected to another business.');

  const { key, hash } = await generateApiKey();
  const tenant = await insertTenant(c.env, {
    businessName, industry, phoneNumberId, wabaId: String(b.wabaId || '').trim(), accessTokenEnc: await encryptToken(c.env.TOKEN_ENCRYPTION_KEY, accessToken),
    apiKeyHash: hash, adminNotificationPhone: adminPhone, tier: [0, 1, 2, 3].includes(Number(b.tier)) ? Number(b.tier) : 0, isActive: true,
    profile, flow: flowFromTemplate(industry), ai: validateAi({ enabled: false }).value, templates: {},
  });
  return c.json({ success: true, tenant: publicTenant(tenant), apiKey: key }, 201);
});

app.get('/api/tenants/:tid', tenantAccess(), async (c) => {
  const t = await getTenant(c.env, c.req.param('tid'));
  return t ? c.json(tenantPayload(t)) : fail(c, 404, 'Not found');
});

const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;
const ALERT_NAMES_RE = /^[a-z0-9_]{1,100}(,[a-z0-9_]{1,100}){0,3}$/; // team alert: up to 4 names, tried in order
const LANGUAGE_RE = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/** Every language customers can use (for the dashboard's language lists). */
app.get('/api/languages', (c) => c.json({ success: true, data: LANGUAGES.map(({ code, name, native }) => ({ code, name, native })) }));

/**
 * The flow's texts in another language (Cloudflare's IndicTrans2 translation model, free).
 * Body: { flow (the builder's draft), lang: "hi" | "ta" | …, onlyMissing } — returns { lang, texts, skipped } to review, not saved.
 */
app.post('/api/tenants/:tid/translate', tenantAccess(), async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const lang = b.lang || 'te';
  if (!isLang(lang) || lang === 'en') return fail(c, 400, 'Choose a language to translate into.');
  const current = await getTenant(c.env, c.req.param('tid'));
  if (!current) return fail(c, 404, 'Not found');
  const { value, errors } = validateFlow(b.flow || current.flow);
  if (!value) return fail(c, 400, errors.join(' '));
  if (!c.env.AI) return fail(c, 503, 'The AI is not available.');
  const keep = b.onlyMissing ? (value.i18n?.[lang] || {}) : null;
  const { texts, skipped } = await translateFlow(c.env, value, { lang, onlyMissing: keep });
  const all = { ...(keep || {}), ...texts };
  return c.json({ success: true, lang, texts: all, skipped, ...(lang === 'te' ? { te: all } : {}) });
});

/** How new leads are shared between the team: { mode: off|turn|least|rules, rules: [...], fallback }. */
app.put('/api/tenants/:tid/assignment', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const agents = (await listMembers(c.env, tid)).filter((m) => !m.revokedAt && m.role === 'agent').map((m) => m.id);
  const { value, errors } = validateAssign(await c.req.json().catch(() => ({})), agents);
  if (errors.length) return fail(c, 400, errors[0], { errors });
  const t = await updateTenant(c.env, tid, { team: value });
  return c.json({ success: true, data: assignSettings(t) });
});

app.patch('/api/tenants/:tid', tenantAccess(), async (c) => {
  const id = c.req.param('tid');
  const current = await getTenant(c.env, id);
  if (!current) return fail(c, 404, 'Not found');
  const b = await c.req.json().catch(() => ({}));
  const isAdmin = c.get('auth').role === 'admin';
  const patch = {}; const errors = [];
  if (c.get('auth').memberRole === 'manager' && (b.businessName !== undefined || b.adminNotificationPhone !== undefined)) return fail(c, 403, 'Only the business owner can change the business name or the team alert number.');

  if (b.businessName !== undefined) { const v = String(b.businessName).trim(); if (!v || v.length > 120) errors.push('Business name: 1–120 characters.'); patch.businessName = v; }
  if (b.adminNotificationPhone !== undefined) { const p = normalizePhone(b.adminNotificationPhone); if (!isValidPhone(p)) errors.push('Team alert number must include the country code.'); patch.adminNotificationPhone = p; }
  if (b.industry !== undefined) patch.industry = getTemplate(b.industry).key;
  if (b.profile !== undefined) {
    // documentUrl is only set by the upload endpoint (or cleared with null).
    const { value, errors: e } = validateProfile({ ...b.profile, documentUrl: b.profile?.documentUrl === null ? null : current.profile.documentUrl });
    errors.push(...e); patch.profile = value;
  }
  if (b.flow !== undefined) {
    const { value, errors: e } = validateFlow(b.flow); errors.push(...e); patch.flow = value;
    // Publishing a template from the Flow Builder also sets the business's industry.
    if (value?.template && TEMPLATES.some((t) => t.key === value.template) && b.industry === undefined) patch.industry = value.template;
  }
  if (b.ai !== undefined) { const { value, errors: e } = validateAi(b.ai); errors.push(...e); patch.ai = value; }
  if (b.templates !== undefined) {
    const t = { ...current.templates };
    for (const [k, re, label] of [['broadcastName', TEMPLATE_NAME_RE, 'Broadcast template name'], ['adminAlertName', ALERT_NAMES_RE, 'Alert template name'],
      ['broadcastLanguage', LANGUAGE_RE, 'Broadcast language'], ['adminAlertLanguage', LANGUAGE_RE, 'Alert language']]) {
      if (b.templates[k] === undefined) continue;
      const v = String(b.templates[k] ?? '').trim();
      if (v && !re.test(v)) errors.push(`${label} looks invalid (names use lowercase letters, numbers and _; languages look like en or en_US).`);
      t[k] = v || null;
    }
    if (b.templates.broadcastHasParams !== undefined) t.broadcastHasParams = b.templates.broadcastHasParams === null ? null : !!b.templates.broadcastHasParams;
    patch.templates = t;
  }
  const adminOnly = ['tier', 'isActive', 'wabaId', 'accessToken', 'phoneNumberId'];
  if (!isAdmin && adminOnly.some((k) => b[k] !== undefined)) return fail(c, 403, 'Only an admin can change WhatsApp credentials, tier or account status.');
  if (isAdmin) {
    if (b.tier !== undefined) { const v = Number(b.tier); if (![0, 1, 2, 3].includes(v)) errors.push('Tier must be 0–3.'); patch.tier = v; }
    if (b.isActive !== undefined) patch.isActive = !!b.isActive;
    if (b.wabaId !== undefined) patch.wabaId = String(b.wabaId).trim();
    if (b.accessToken) patch.accessTokenEnc = await encryptToken(c.env.TOKEN_ENCRYPTION_KEY, String(b.accessToken).trim());
    if (b.phoneNumberId !== undefined && b.phoneNumberId !== current.phoneNumberId) {
      const v = String(b.phoneNumberId).trim();
      if (!/^\d{5,30}$/.test(v)) errors.push('Phone number ID must be digits.');
      else if (await getTenantByPhoneNumberId(c.env, v)) errors.push('That phone number ID is already used by another business.');
      patch.phoneNumberId = v;
    }
  }
  if (errors.length) return fail(c, 400, errors[0], { errors });
  if (!Object.keys(patch).length) return fail(c, 400, 'Nothing to update.');
  return c.json(tenantPayload(await updateTenant(c.env, id, patch)));
});

app.post('/api/tenants/:tid/apply-template', tenantAccess(), async (c) => {
  const { template } = await c.req.json().catch(() => ({}));
  if (!TEMPLATES.some((t) => t.key === template)) return fail(c, 400, 'Unknown template');
  const catalog = await listCatalog(c.env, c.req.param('tid'), { activeOnly: true, layout: template });
  return c.json(tenantPayload(await updateTenant(c.env, c.req.param('tid'), { industry: template, flow: personalizeFlow(flowFromTemplate(template), template, catalog) })));
});

/** A template's flow filled with this business's own products/services (not saved). */
app.get('/api/tenants/:tid/templates/:key', tenantAccess(), async (c) => {
  const key = c.req.param('key');
  if (!TEMPLATES.some((t) => t.key === key)) return fail(c, 404, 'Unknown template');
  const catalog = await listCatalog(c.env, c.req.param('tid'), { activeOnly: true, layout: key });
  return c.json({ success: true, data: personalizeFlow(getTemplate(key).flow, key, catalog) });
});

/** "Try the assistant": runs the AI on a sample question with the saved (or draft) profile; sends nothing. */
app.post('/api/tenants/:tid/ai-test', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  const b = await c.req.json().catch(() => ({}));
  const question = String(b.message || '').trim().slice(0, 500);
  if (!question) return fail(c, 400, 'Type a question to try.');
  const profile = b.profile ? validateProfile({ ...b.profile, documentUrl: tenant.profile.documentUrl }).value : tenant.profile;
  const aiCfg = b.ai ? validateAi(b.ai).value : tenant.ai;
  const allowed = await takeAiReply(c.env, tenant._id, aiCfg.dailyLimit ?? 300);
  if (!allowed) return fail(c, 429, "Today's AI reply limit is used up.");
  const catalog = await listCatalog(c.env, tenant._id, { activeOnly: true, layout: layoutOf(tenant) });
  const decision = await aiDecide(c.env, { tenant: { ...tenant, profile }, aiCfg, pending: null, catalog, history: [{ direction: 'in', sent_by: 'customer', type: 'text', text: question }] });
  if (!decision) return fail(c, 502, 'The AI model did not answer. Try again in a moment.');
  const items = (decision.itemIds || []).map((id) => catalog.find((x) => x._id === id)).filter(Boolean);
  return c.json({ success: true, data: { ...decision, items } });
});

app.post('/api/tenants/:tid/rotate-key', requireAdmin, async (c) => {
  if (!await getTenant(c.env, c.req.param('tid'))) return fail(c, 404, 'Not found');
  const { key, hash } = await generateApiKey();
  await updateTenant(c.env, c.req.param('tid'), { apiKeyHash: hash });
  return c.json({ success: true, apiKey: key });
});

// ---------------- Meta (Graph API) setup ----------------
async function graph(c, tenant, method, path, body) {
  const base = String(c.env.GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '');
  const res = await fetch(`${base}/${c.env.GRAPH_API_VERSION || 'v25.0'}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await tenantAccessToken(c.env, tenant)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Template approval status, webhook subscription and number status for one business. */
app.get('/api/tenants/:tid/meta-status', requireAdmin, async (c) => {
  const t = await getTenant(c.env, c.req.param('tid'));
  if (!t) return fail(c, 404, 'Not found');
  if (!t.wabaId) return fail(c, 400, 'This business has no WABA ID.');
  const [templates, subscribed, phone] = await Promise.all([
    graph(c, t, 'GET', `${t.wabaId}/message_templates?fields=name,status,language,category,rejected_reason&limit=100`),
    graph(c, t, 'GET', `${t.wabaId}/subscribed_apps`),
    graph(c, t, 'GET', `${t.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,status,messaging_limit_tier`),
  ]);
  return c.json({ success: true, templates: templates.data, subscribedApps: subscribed.data, phone: phone.data });
});

/** webhook: true → point this WhatsApp account's webhook (WABA-level override) at this Worker. */
app.post('/api/tenants/:tid/meta-setup', requireAdmin, async (c) => {
  const t = await getTenant(c.env, c.req.param('tid'));
  if (!t) return fail(c, 404, 'Not found');
  if (!t.wabaId) return fail(c, 400, 'This business has no WABA ID.');
  const b = await c.req.json().catch(() => ({}));
  const out = { success: true };
  if (b.webhook) {
    const callback = `${new URL(c.req.url).origin}/webhook`;
    out.webhook = { callback, ...(await graph(c, t, 'POST', `${t.wabaId}/subscribed_apps`, { override_callback_uri: callback, verify_token: c.env.WHATSAPP_VERIFY_TOKEN })) };
    if (!out.webhook.ok) out.success = false;
  }
  // register: { pin } → switch a verified number on for the Cloud API (Pending → Connected). The PIN becomes its two-step PIN.
  if (b.register) {
    const pin = String(b.register.pin || '');
    if (!/^\d{6}$/.test(pin)) return fail(c, 400, 'The PIN must be 6 digits.');
    out.register = await graph(c, t, 'POST', `${t.phoneNumberId}/register`, { messaging_product: 'whatsapp', pin });
    if (!out.register.ok) out.success = false;
  }
  // template: { name, language, category, components } → submit a message template for Meta's review.
  if (b.template) {
    const { name, language = 'en', category = 'MARKETING', components } = b.template;
    if (!/^[a-z0-9_]{1,512}$/.test(String(name || '')) || !Array.isArray(components)) return fail(c, 400, 'Template needs a lowercase name and components.');
    out.template = await graph(c, t, 'POST', `${t.wabaId}/message_templates`, { name, language, category, components });
    if (!out.template.ok) out.success = false;
  }
  return c.json(out, out.success ? 200 : 502);
});

/** Admin: sets the WhatsApp profile photo from an uploaded JPG/PNG (body = the image bytes). */
app.post('/api/tenants/:tid/meta-profile-photo', requireAdmin, async (c) => {
  const t = await getTenant(c.env, c.req.param('tid'));
  if (!t) return fail(c, 404, 'Not found');
  const type = (c.req.header('content-type') || '').split(';')[0].trim();
  if (!['image/jpeg', 'image/png'].includes(type)) return fail(c, 400, 'Send a JPG or PNG image.');
  const bytes = await c.req.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > 5 * 1024 * 1024) return fail(c, 400, 'The image must be under 5 MB.');
  const base = `${String(c.env.GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '')}/${c.env.GRAPH_API_VERSION || 'v25.0'}`;
  const token = await tenantAccessToken(c.env, t);
  // Resumable upload: start a session on the app, send the bytes, then point the profile at the returned handle.
  const app = await graph(c, t, 'GET', 'app');
  if (!app.ok || !app.data?.id) return c.json({ success: false, step: 'app', ...app }, 502);
  const session = await graph(c, t, 'POST', `${app.data.id}/uploads?file_length=${bytes.byteLength}&file_type=${encodeURIComponent(type)}`);
  if (!session.ok || !session.data?.id) return c.json({ success: false, step: 'session', ...session }, 502);
  const up = await fetch(`${base}/${session.data.id}`, { method: 'POST', headers: { Authorization: `OAuth ${token}`, file_offset: '0' }, body: bytes });
  const handle = (await up.json().catch(() => ({})))?.h;
  if (!up.ok || !handle) return c.json({ success: false, step: 'upload', status: up.status }, 502);
  const profile = await graph(c, t, 'POST', `${t.phoneNumberId}/whatsapp_business_profile`, { messaging_product: 'whatsapp', profile_picture_handle: handle });
  return c.json({ success: profile.ok, profile }, profile.ok ? 200 : 502);
});

// ---------------- documents (R2) ----------------
app.post('/api/uploads/document/:tid', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || typeof file === 'string') return fail(c, 400, 'Choose a PDF to upload.');
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return fail(c, 400, 'Only PDF files are allowed.');
  if (file.size > 20 * 1024 * 1024) return fail(c, 400, 'PDFs can be at most 20 MB.');
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (String.fromCharCode(...head) !== '%PDF-') return fail(c, 400, "That file doesn't look like a PDF.");
  const tenant = await getTenant(c.env, tid);
  const safe = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_').slice(-120);
  const key = `documents/${tid}/${Date.now()}_${safe}`;
  await c.env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: 'application/pdf', cacheControl: 'public, max-age=31536000, immutable' } });
  const url = `${String(c.env.R2_PUBLIC_BASE_URL).replace(/\/$/, '')}/${key}`;
  const old = tenant.profile?.documentUrl;
  const updated = await updateTenant(c.env, tid, { profile: { ...tenant.profile, documentUrl: url } });
  const base = String(c.env.R2_PUBLIC_BASE_URL).replace(/\/$/, '') + '/';
  if (old && old.startsWith(base)) c.executionCtx.waitUntil(c.env.MEDIA.delete(old.slice(base.length)).catch(() => {}));
  return c.json({ success: true, data: { documentUrl: url, size: file.size }, tenant: publicTenant(updated) }, 201);
});

// ---------------- products & services (photos in R2) ----------------
const IMAGE_MAX = 5 * 1024 * 1024; // WhatsApp's limit for image messages
function itemFields(src, errors, layout = 'general') {
  const f = {}; const str = (v) => String(v ?? '').trim();
  if (src.name !== undefined) { f.name = str(src.name); if (!f.name || f.name.length > 60) errors.push('Name: 1–60 characters.'); }
  for (const [k, max, label] of [['category', 40, 'Category'], ['description', 500, 'Description'], ['price', 40, 'Price']]) {
    if (src[k] !== undefined) { f[k] = str(src[k]); if (f[k].length > max) errors.push(`${label}: up to ${max} characters.`); }
  }
  if (src.layout !== undefined) { f.layout = str(src.layout); if (!TEMPLATES.some((t) => t.key === f.layout)) errors.push('Unknown layout.'); }
  if (src.details !== undefined) f.details = cleanDetails(f.layout || layout, src.details, errors);
  if (src.active !== undefined) f.active = src.active === true || src.active === 'true';
  return f;
}
/** Turns the pasted Google Maps link into an exact pin (for the WhatsApp location message). */
async function addMapPoint(f, old = {}) {
  if (!f.details) return;
  if (!f.details.map) return;
  const same = f.details.map === old?.map && Number.isFinite(old?.lat);
  const p = same ? { lat: old.lat, lng: old.lng } : await resolveMapPoint(f.details.map);
  if (p) Object.assign(f.details, p);
}
/** Checks the real file type (not just the name) and stores the photo in R2. */
async function storeImage(c, tid, file) {
  if (file.size > IMAGE_MAX) throw Object.assign(new Error('Photos can be at most 5 MB (WhatsApp limit).'), { status: 400 });
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  const isJpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (!isPng && !isJpeg) throw Object.assign(new Error('Only JPEG or PNG photos can be sent on WhatsApp.'), { status: 400 });
  const ext = isPng ? 'png' : 'jpg';
  const key = `images/${tid}/${Date.now()}_${crypto.randomUUID().slice(0, 8)}.${ext}`;
  await c.env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: isPng ? 'image/png' : 'image/jpeg', cacheControl: 'public, max-age=31536000, immutable' } });
  return { imageKey: key, imageUrl: `${String(c.env.R2_PUBLIC_BASE_URL).replace(/\/$/, '')}/${key}` };
}
async function readItemRequest(c) {
  const type = c.req.header('content-type') || '';
  if (type.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const fields = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string'));
    const image = form.get('image');
    return { fields, image: image && typeof image !== 'string' && image.size ? image : null, removeImage: fields.removeImage === 'true' };
  }
  const body = await c.req.json().catch(() => ({}));
  return { fields: body, image: null, removeImage: body.removeImage === true };
}

/** Dashboard map picker: pincode / area name → point, or point → place name. Signed-in users only; results cached. */
app.get('/api/geocode', async (c) => {
  const { q, lat, lng } = c.req.query();
  if (lat && lng && Number.isFinite(+lat) && Number.isFinite(+lng)) return c.json({ success: true, data: { lat: +lat, lng: +lng, label: await reverseGeocode(c.env, +lat, +lng) } });
  const g = await geocode(c.env, q);
  return g ? c.json({ success: true, data: g }) : fail(c, 404, "Couldn't find that place. Try a pincode or a nearby landmark.");
});

app.get('/api/catalog/:tid', tenantAccess(), async (c) => c.json({ success: true, data: await listCatalog(c.env, c.req.param('tid')) }));

app.post('/api/catalog/:tid', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const { fields, image } = await readItemRequest(c);
  // New items go to the layout given, else the business's selected layout.
  const errors = []; const f = itemFields({ ...fields, name: fields.name ?? '', layout: fields.layout || layoutOf(await getTenant(c.env, tid)) }, errors);
  if (errors.length) return fail(c, 400, errors[0], { errors });
  await addMapPoint(f);
  const existing = await listCatalog(c.env, tid, { layout: f.layout });
  if (existing.length >= MAX_CATALOG_ITEMS) return fail(c, 400, `Up to ${MAX_CATALOG_ITEMS} products and services per layout.`);
  try { if (image) Object.assign(f, await storeImage(c, tid, image)); } catch (err) { return fail(c, err.status || 500, err.message); }
  return c.json({ success: true, data: await insertItem(c.env, tid, f) }, 201);
});

app.patch('/api/catalog/:tid/:itemId', tenantAccess(), async (c) => {
  const { tid, itemId } = c.req.param();
  const item = await getItem(c.env, tid, itemId);
  if (!item) return fail(c, 404, 'Not found');
  const { fields, image, removeImage } = await readItemRequest(c);
  const errors = []; const f = itemFields(fields, errors, item.layout);
  if (errors.length) return fail(c, 400, errors[0], { errors });
  await addMapPoint(f, item.details);
  try { if (image) Object.assign(f, await storeImage(c, tid, image)); } catch (err) { return fail(c, err.status || 500, err.message); }
  if (removeImage && !image) Object.assign(f, { imageUrl: null, imageKey: null });
  if ((image || removeImage) && item.imageKey) c.executionCtx.waitUntil(c.env.MEDIA.delete(item.imageKey).catch(() => {}));
  return c.json({ success: true, data: await updateItem(c.env, tid, itemId, f) });
});

app.delete('/api/catalog/:tid/:itemId', tenantAccess(), async (c) => {
  const { tid, itemId } = c.req.param();
  const item = await getItem(c.env, tid, itemId);
  if (!item) return fail(c, 404, 'Not found');
  await deleteItem(c.env, tid, itemId);
  if (item.imageKey) c.executionCtx.waitUntil(c.env.MEDIA.delete(item.imageKey).catch(() => {}));
  return c.json({ success: true });
});

app.post('/api/catalog/:tid/reorder', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const { ids } = await c.req.json().catch(() => ({}));
  if (!Array.isArray(ids) || ids.length > MAX_CATALOG_ITEMS) return fail(c, 400, 'Send { ids: [...] } in the new order.');
  const stmt = c.env.DB.prepare('UPDATE catalog_items SET sort = ? WHERE tenant_id = ? AND id = ?');
  if (ids.length) await c.env.DB.batch(ids.map((id, i) => stmt.bind(i, tid, String(id))));
  return c.json({ success: true, data: await listCatalog(c.env, tid) });
});

// ---------------- leads & broadcast ----------------
/** The owner's "assigned to" filter: a member id, "none" (nobody yet) or "" (all). */
const assignedFilter = (v) => (v === 'none' || isId(v) ? v : '');

app.get('/api/leads/:tid', tenantAccess(), async (c) => {
  const q = c.req.query();
  const res = await listLeads(c.env, c.req.param('tid'), {
    page: Math.max(parseInt(q.page, 10) || 1, 1), limit: Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 500), status: q.status || '', search: (q.search || '').trim(),
    only: onlyFor(c.get('auth')), assigned: assignedFilter(q.assigned), language: isLang(q.language) || q.language === 'unknown' ? q.language : '',
  });
  return c.json({ success: true, count: res.data.length, ...res });
});

app.get('/api/leads/:tid/stats', tenantAccess(), async (c) => c.json({ success: true, data: await leadStats(c.env, c.req.param('tid'), { only: onlyFor(c.get('auth')) }) }));

/** Owner: give leads to a team member ({ phones: [...], memberId }), or back to nobody (memberId null). */
app.post('/api/leads/:tid/assign', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const b = await c.req.json().catch(() => ({}));
  const phones = [...new Set((Array.isArray(b.phones) ? b.phones : []).map(String).filter((p) => /^\d{6,15}$/.test(p)))].slice(0, 1000);
  if (!phones.length) return fail(c, 400, 'Choose at least one lead.');
  let member = null;
  if (b.memberId) {
    member = await getMember(c.env, String(b.memberId));
    if (!member || member.tenant_id !== tid || member.revoked_at) return fail(c, 400, 'That team member is not part of this business.');
  }
  let done = 0;
  for (const phone of phones) {
    const lead = await setAssignee(c.env, tid, phone, member?.id || null);
    if (!lead) continue;
    done++;
    await publish(c.env, tid, 'lead:update', { lead });
  }
  await audit(c.env, c.get('auth'), member ? `Gave ${done} lead(s) to ${member.name}` : `Took ${done} lead(s) back (not assigned)`, '', tid);
  return c.json({ success: true, assigned: done, memberId: member?.id || null });
});

/** Owner: share every open lead nobody has yet between the available agents ({ how: turn | least }). */
app.post('/api/leads/:tid/share-out', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  if (!tenant) return fail(c, 404, 'Not found');
  const { how } = await c.req.json().catch(() => ({}));
  const n = await shareUnassigned(c.env, tenant, how === 'least' ? 'least' : 'turn');
  if (n) await publish(c.env, tenant._id, 'leads:assigned', { count: n });
  return c.json({ success: true, assigned: n, message: n ? `${n} lead(s) shared out.` : 'Nothing to share: no open leads without a person, or no available agent.' });
});


/** A CSV row's columns (up to 30, 300 characters each) for the template's blanks. */
const rowVars = (row) => { const out = {}; for (const [k, v] of Object.entries(row || {}).slice(0, 30)) if (k.trim() && v !== '') out[k.trim().slice(0, 60)] = String(v).slice(0, 300); return Object.keys(out).length ? out : null; };

/** Reads the uploaded CSV: unique valid numbers (first name wins), plus invalid samples and duplicate count. */
async function readCsvRecipients(c) {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  // Contacts typed in by hand on the Broadcast page: JSON [{ name, phone }]. They come first, so their name wins.
  let manual = [];
  const manualRaw = form?.get('manual');
  if (typeof manualRaw === 'string' && manualRaw) {
    try { manual = JSON.parse(manualRaw); } catch { manual = []; }
    if (!Array.isArray(manual)) manual = [];
    if (manual.length > 500) throw Object.assign(new Error('Up to 500 numbers can be added by hand. Use a CSV for more.'), { status: 400 });
    manual = manual.map((m) => ({ phone: String(m?.phone ?? '').slice(0, 40), name: String(m?.name ?? '').trim().slice(0, 80) }));
  }
  const hasFile = file && typeof file !== 'string';
  if (!hasFile && !manual.length) throw Object.assign(new Error('Add a number or choose a CSV file.'), { status: 400 });
  if (hasFile && file.size > 10 * 1024 * 1024) throw Object.assign(new Error('CSV files can be at most 10 MB.'), { status: 400 });
  const csvRows = hasFile ? parseCsv(await file.text()) : [];
  if (hasFile && !csvRows.length && !manual.length) throw Object.assign(new Error('The CSV is empty.'), { status: 400 });
  const rows = [...manual, ...csvRows];
  const seen = new Set(); const recipients = []; const invalid = [];
  for (const row of rows) {
    const raw = pickPhone(row); const phone = normalizePhone(raw);
    if (!isValidPhone(phone)) { invalid.push(raw || '(blank)'); continue; }
    if (seen.has(phone)) continue;
    seen.add(phone); recipients.push({ phone, name: pickName(row) || '', vars: rowVars(row) });
  }
  let selected = null; // phones the user ticked on the Broadcast page (null = everyone in the file)
  const raw = form.get('phones');
  if (typeof raw === 'string' && raw) { try { selected = new Set(JSON.parse(raw).map((p) => normalizePhone(String(p)))); } catch { /* ignore */ } }
  const columns = csvRows.length ? Object.keys(csvRows[0]).filter((k) => k.trim()).slice(0, 30) : [];
  return { form, rows, recipients, invalid, selected, columns, duplicates: rows.length - recipients.length - invalid.length };
}
/** What we already know about these numbers: opted out, broadcast before (when, delivery), chatted. */
async function knownLeads(c, tid, phones) {
  const map = new Map();
  for (let i = 0; i < phones.length; i += 90) {
    const chunk = phones.slice(i, i + 90);
    const { results } = await c.env.DB.prepare(`SELECT phone, name, status, reach_status, last_broadcast_at, broadcast_status, broadcast_error, last_message_at, last_message_direction FROM leads WHERE tenant_id = ? AND phone IN (${chunk.map(() => '?').join(',')})`).bind(tid, ...chunk).all();
    for (const l of results) map.set(l.phone, l);
  }
  return map;
}

/** Step 1 of a broadcast: shows who is in the CSV and who already got a broadcast, so the user can choose. */
app.post('/api/leads/:tid/preview', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const tenant = await getTenant(c.env, tid);
  if (!tenant) return fail(c, 404, 'Not found');
  let csv; try { csv = await readCsvRecipients(c); } catch (err) { return fail(c, err.status || 500, err.message); }
  if (!csv.recipients.length) return fail(c, 400, 'No valid phone numbers found.', { invalidSamples: csv.invalid.slice(0, 10) });
  if (csv.recipients.length > 20000) return fail(c, 400, 'Up to 20,000 numbers per campaign.');
  const known = await knownLeads(c, tid, csv.recipients.map((r) => r.phone));
  const contacts = csv.recipients.map((r) => {
    const l = known.get(r.phone);
    const state = l?.status === 'COLD' ? 'optedOut' : l?.reach_status === 'invalid' ? 'invalid' : l?.last_broadcast_at ? 'sent' : 'new';
    return { phone: r.phone, name: r.name || l?.name || '', state, leadStatus: l?.status || null, lastBroadcastAt: l?.last_broadcast_at || null, broadcastStatus: l?.broadcast_status || null, broadcastError: l?.broadcast_error || null, replied: !!(l?.last_broadcast_at && l.last_message_direction === 'in' && l.last_message_at > l.last_broadcast_at) };
  });
  const lim = await limitInfo(c, tenant);
  return c.json({ success: true, data: contacts, summary: { total: csv.rows.length, duplicates: csv.duplicates, invalid: csv.invalid.length, invalidSamples: csv.invalid.slice(0, 10), columns: csv.columns }, limit: lim });
});

// ---------------- campaigns (bulk sending) ----------------
/** Daily limit, what's used, sending hours and prices: everything the Broadcast page shows at the top. */
async function limitInfo(c, tenant) {
  const s = sendingSettings(tenant);
  const lim = dailyLimit(tenant);
  const [{ used, freesAt }, { waiting, paused }] = await Promise.all([usage(c.env, tenant._id, Date.now(), lim.limit), waitingQueue(c.env, tenant._id)]);
  // Room again at freesAt — or when the sending hours start, if that is during the night.
  const at = freesAt ? sendingWindow(freesAt, s, c.env.SITE_UTC_OFFSET) : null;
  const nextRoomAt = !freesAt ? null : at.open ? freesAt : at.nextOpenAt;
  const win = sendingWindow(Date.now(), s, c.env.SITE_UTC_OFFSET);
  const unlimited = !Number.isFinite(lim.limit);
  return {
    limit: unlimited ? null : lim.limit, unlimited, mode: lim.mode, manualLimit: s.manualLimit ?? null,
    metaLimit: lim.meta == null ? null : Number.isFinite(lim.meta) ? lim.meta : 'unlimited', aboveMeta: lim.aboveMeta,
    quality: s.quality || null, metaCheckedAt: s.metaCheckedAt || null,
    used, room: unlimited ? null : Math.max(lim.limit - used, 0), freesAt: nextRoomAt ? new Date(nextRoomAt).toISOString() : null, waiting, paused,
    startHour: s.startHour, endHour: s.endHour, open: win.open, nextOpenAt: win.nextOpenAt ? new Date(win.nextOpenAt).toISOString() : null,
    costMarketing: s.costMarketing, costUtility: s.costUtility,
  };
}

/** The business's approved templates, ready for the Broadcast page (variables, photo header, buttons). */
async function approvedTemplates(c, tenant) {
  if (String(c.env.GRAPH_BASE_URL) === 'fake' || !tenant.wabaId) {
    // Staging / no WhatsApp account linked: the template from Settings, assumed to be "Hi {{1}} … {{2}}".
    const tp = tenant.templates || {};
    const name = tp.broadcastName || c.env.DEFAULT_BROADCAST_TEMPLATE;
    return [templateShape({ name, language: tp.broadcastLanguage || c.env.DEFAULT_BROADCAST_LANGUAGE || 'en', category: 'MARKETING', status: 'APPROVED',
      components: [{ type: 'BODY', text: tp.broadcastName && tp.broadcastHasParams === false ? 'Hello from {business}!' : 'Hi {{1}}, an update from {{2}}.' }] })];
  }
  const r = await graph(c, tenant, 'GET', `${tenant.wabaId}/message_templates?fields=name,status,language,category,components,parameter_format&limit=200`);
  if (!r.ok) throw Object.assign(new Error(r.data?.error?.message || 'Could not load your templates from WhatsApp.'), { status: 502 });
  return (r.data?.data || []).filter((t) => t.status === 'APPROVED').map(templateShape)
    .sort((a, b) => (a.category === 'MARKETING' ? 0 : 1) - (b.category === 'MARKETING' ? 0 : 1) || a.name.localeCompare(b.name));
}

app.get('/api/campaigns/:tid/templates', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  if (!tenant) return fail(c, 404, 'Not found');
  try { return c.json({ success: true, data: await approvedTemplates(c, tenant), defaultName: tenant.templates?.broadcastName || c.env.DEFAULT_BROADCAST_TEMPLATE }); }
  catch (err) { return fail(c, err.status || 500, err.message); }
});

app.get('/api/campaigns/:tid', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  if (!tenant) return fail(c, 404, 'Not found');
  const [campaigns, limit] = await Promise.all([listCampaigns(c.env, tenant._id, { limit: Math.min(parseInt(c.req.query('limit'), 10) || 30, 100) }), limitInfo(c, tenant)]);
  return c.json({ success: true, data: campaigns, limit, reasons: PAUSE_REASONS });
});

/** Day by day: what was sent and when (last 14 days), today, and the coming days for everyone still waiting. */
app.get('/api/campaigns/:tid/days', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  if (!tenant) return fail(c, 404, 'Not found');
  const now = Date.now(); const offset = c.env.SITE_UTC_OFFSET; const settings = sendingSettings(tenant);
  const [history, { queue, waiting, paused }, recent] = await Promise.all([dailyHistory(c.env, tenant._id, { offset, now }), waitingQueue(c.env, tenant._id, now), recentSends(c.env, tenant._id, now)]);
  const plan = planSending({ now, queue, recent, limit: dailyLimit(tenant).limit, settings, offset });
  return c.json({ success: true, today: siteDay(now, offset), history, plan, waiting, paused });
});

/** The delivery report: every message of the chosen days — who, when, delivered or not, why, and what happens next. */
app.get('/api/campaigns/:tid/report', tenantAccess(), async (c) => {
  const tid = c.req.param('tid'); const q = c.req.query(); const offset = c.env.SITE_UTC_OFFSET; const size = 50;
  const { value: f, error } = cleanFilter(q, { offset });
  if (error) return fail(c, 400, error);
  if (['waiting', 'skipped'].includes(q.people)) {
    const r = await reportPeople(c.env, tid, q.people, { campaign: f.campaign, search: f.search, page: f.page, limit: size });
    return c.json({ success: true, data: r.data, total: r.total, page: f.page, size });
  }
  if (q.export === '1') {
    const csv = await reportCsv(c.env, tid, f, offset);
    await audit(c.env, c.get('auth'), 'Exported the delivery report', `${f.from} – ${f.to}`, tid);
    return c.body('\uFEFF' + csv, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
  }
  const [rows, total, summary, waiting, skipped] = await Promise.all([reportRows(c.env, tid, f, offset, { limit: size }), reportCount(c.env, tid, f, offset),
    q.rows === '1' ? null : reportSummary(c.env, tid, f, offset),
    q.rows === '1' ? null : reportPeople(c.env, tid, 'waiting', { campaign: f.campaign, search: f.search, limit: 1 }), q.rows === '1' ? null : reportPeople(c.env, tid, 'skipped', { campaign: f.campaign, search: f.search, limit: 1 })]);
  return c.json({ success: true, data: rows, total, page: f.page, size, today: siteDay(Date.now(), offset), ...(summary || {}), waiting: waiting?.total, skipped: skipped?.total });
});

app.get('/api/campaigns/:tid/:cid/recipients', tenantAccess(), async (c) => {
  const { tid, cid } = c.req.param();
  if (!await getCampaign(c.env, tid, cid)) return fail(c, 404, 'Campaign not found');
  const status = c.req.query('status') || '';
  if (status && !['waiting', 'sent', 'delivered', 'read', 'replied', 'failed', 'capped', 'invalid', 'skipped', 'cancelled'].includes(status)) return fail(c, 400, 'Unknown status');
  return c.json({ success: true, data: await listRecipients(c.env, tid, cid, { status, page: Math.max(parseInt(c.req.query('page'), 10) || 1, 1) }) });
});

app.post('/api/campaigns/:tid/:cid/:action{pause|resume|cancel}', tenantAccess(), async (c) => {
  const { tid, cid, action } = c.req.param();
  const camp = await getCampaign(c.env, tid, cid);
  if (!camp) return fail(c, 404, 'Campaign not found');
  if (['done', 'cancelled'].includes(camp.status)) return fail(c, 400, 'This campaign has finished.');
  if (action === 'pause') await setCampaignStatus(c.env, tid, cid, 'paused', 'user');
  if (action === 'resume') {
    await setCampaignStatus(c.env, tid, cid, Date.parse(camp.startAt) > Date.now() ? 'scheduled' : 'sending');
    await c.env.HUB.get(c.env.HUB.idFromName(tid)).kick(tid);
  }
  if (action === 'cancel') {
    await c.env.DB.prepare("UPDATE campaign_recipients SET status = 'cancelled' WHERE campaign_id = ? AND status = 'waiting'").bind(cid).run();
    await setCampaignStatus(c.env, tid, cid, 'cancelled');
  }
  const [updated] = await listCampaigns(c.env, tid, { ids: [cid] });
  return c.json({ success: true, data: updated });
});

/** Daily limit (auto from Meta, or a number), sending hours, price per message. Owners only. */
app.put('/api/tenants/:tid/sending', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  if (!tenant) return fail(c, 404, 'Not found');
  const b = await c.req.json().catch(() => ({}));
  const { value, error } = cleanSending(b, tenant.sending || {});
  if (error) return fail(c, 400, error);
  const updated = await updateTenant(c.env, tenant._id, { sending: value });
  await c.env.HUB.get(c.env.HUB.idFromName(tenant._id)).kick(tenant._id); // a higher limit starts waiting campaigns now
  return c.json({ success: true, limit: await limitInfo(c, updated) });
});

/** Asks Meta for the live limit and quality now (instead of waiting for the next check). */
app.post('/api/tenants/:tid/sending/refresh', tenantAccess(), async (c) => {
  const tenant = await getTenant(c.env, c.req.param('tid'));
  if (!tenant) return fail(c, 404, 'Not found');
  await refreshMetaLimits(c.env, { tenants: [tenant], token: (t) => tenantAccessToken(c.env, t), force: true });
  return c.json({ success: true, limit: await limitInfo(c, await getTenant(c.env, tenant._id)) });
});

/** Creates a campaign from the ticked contacts and starts (or schedules) it. Big lists continue day after day. */
app.post('/api/campaigns/:tid', tenantAccess(), async (c) => {
  const tid = c.req.param('tid');
  const tenant = await getTenant(c.env, tid);
  if (!tenant || !tenant.isActive) return fail(c, 400, 'This business is not active.');
  let csv; try { csv = await readCsvRecipients(c); } catch (err) { return fail(c, err.status || 500, err.message); }
  let spec; try { spec = JSON.parse(csv.form.get('campaign') || '{}'); } catch { return fail(c, 400, 'Invalid campaign settings.'); }

  // Template: must be one of the approved ones, with every blank filled.
  let templates; try { templates = await approvedTemplates(c, tenant); } catch (err) { return fail(c, err.status || 500, err.message); }
  const shape = templates.find((t) => t.name === spec.templateName && t.language === spec.templateLang);
  if (!shape) return fail(c, 400, 'Choose one of your approved templates.');
  if (shape.unsupported) return fail(c, 400, `This template has ${shape.unsupported}, which can't be sent from here yet. Choose another one.`);
  const params = cleanParams(spec.params, shape);
  if (params.error) return fail(c, 400, params.error);
  // Other approved languages of the same template (same blanks), so each customer can get their own language.
  const ownLanguage = spec.ownLanguage === true || spec.telugu === true;
  const versions = {};
  for (const t of templates) {
    if (t.name !== shape.name || t.unsupported) continue;
    const code = String(t.language).split('_')[0].toLowerCase();
    if (isLang(code) && !versions[code]) versions[code] = t.language;
  }
  const item = spec.itemId ? await getItem(c.env, tid, String(spec.itemId)) : null;
  if (spec.itemId && !item) return fail(c, 400, 'That project / product no longer exists.');
  if (params.value.some((p) => ['project', 'price'].includes(p.src)) && !item) return fail(c, 400, 'Choose the project for the {{project}} blanks.');
  let image = null;
  if (shape.header?.format === 'IMAGE') {
    if (spec.headerImage === 'project') { if (!item?.imageUrl) return fail(c, 400, 'This template needs a photo: choose a project that has one.'); image = 'project'; }
    else if (/^https:\/\/\S{8,900}$/.test(String(spec.headerImage || ''))) image = String(spec.headerImage);
    else return fail(c, 400, 'This template needs a photo: choose the project photo or paste a photo link.');
  }
  const startAt = spec.startAt ? new Date(spec.startAt) : new Date();
  if (Number.isNaN(startAt.getTime()) || startAt.getTime() > Date.now() + 30 * 864e5) return fail(c, 400, 'Start time: within the next 30 days.');

  const { rows, invalid, selected } = csv;
  const recipients = selected ? csv.recipients.filter((r) => selected.has(r.phone)) : csv.recipients;
  const summary = { total: rows.length, enqueued: 0, duplicatesSkipped: csv.duplicates, invalidSkipped: invalid.length, notSelected: csv.recipients.length - recipients.length, optedOutSkipped: 0, notOnWhatsappSkipped: 0 };
  if (!recipients.length) return fail(c, 400, selected ? 'Select at least one contact to send to.' : 'No valid phone numbers found.', { invalidSamples: invalid.slice(0, 10), summary });
  if (recipients.length > 20000) return fail(c, 400, 'Up to 20,000 numbers per campaign.');

  // Never message people who opted out, or numbers WhatsApp said are not on WhatsApp.
  const skip = new Set();
  for (const l of (await knownLeads(c, tid, recipients.map((r) => r.phone))).values()) {
    if (l.status === 'COLD') { skip.add(l.phone); summary.optedOutSkipped++; }
    else if (l.reach_status === 'invalid') { skip.add(l.phone); summary.notOnWhatsappSkipped++; }
  }
  const toSend = recipients.filter((r) => !skip.has(r.phone));
  if (!toSend.length) return c.json({ success: true, message: 'Nothing to send: every number opted out or is not on WhatsApp.', summary });

  // Everyone becomes a customer record now (so replies are recognised); the broadcast time is set when it is sent.
  const now = nowIso();
  const stmt = c.env.DB.prepare(`INSERT INTO leads (id, tenant_id, phone, name, status, updated_at) VALUES (?, ?, ?, ?, 'NEW', ?)
    ON CONFLICT (tenant_id, phone) DO UPDATE SET name = CASE WHEN leads.name = '' AND excluded.name <> '' THEN excluded.name ELSE leads.name END`);
  for (let i = 0; i < toSend.length; i += 50) await c.env.DB.batch(toSend.slice(i, i + 50).map((r) => stmt.bind(crypto.randomUUID(), tid, r.phone, r.name, now)));

  const settings = sendingSettings(tenant);
  const cid = await createCampaign(c.env, tid, {
    name: String(spec.name || '').trim().slice(0, 80) || `${item?.name || shape.name} · ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`,
    templateName: shape.name, templateLang: shape.language, category: shape.category, params: params.value,
    // "Each customer in their own language": the approved versions of this template, by language ({ hi: "hi", pa: "pa_IN" }).
    header: { named: shape.named, image, ...(ownLanguage ? { versions } : {}) }, itemId: item?._id || null, telugu: ownLanguage,
    startAt: startAt.toISOString(), costEach: costEach(settings, shape.category), createdBy: c.get('auth')?.memberId || c.get('auth')?.role || null,
  }, toSend);
  await c.env.HUB.get(c.env.HUB.idFromName(tid)).kick(tid);
  summary.enqueued = toSend.length;
  const lim = await limitInfo(c, tenant);
  const days = lim.unlimited ? 1 : daysNeeded(Math.max(lim.waiting, toSend.length), lim.room, lim.limit);
  const [campaign] = await listCampaigns(c.env, tid, { ids: [cid] });
  return c.json({ success: true, message: `Campaign started: ${toSend.length.toLocaleString('en-IN')} people${days > 1 ? `, over about ${days} days (daily limit ${lim.limit.toLocaleString('en-IN')})` : ''}.`, summary, days, campaign, invalidSamples: invalid.slice(0, 10) }, 202);
});

// ---------------- inbox ----------------
const phoneOk = (c, next) => (/^\d{6,15}$/.test(c.req.param('phone')) ? next() : fail(c, 400, 'Invalid phone'));
/** An agent only reaches the chats of their own leads (anything else looks like it does not exist). */
const mineOnly = async (c, next) => {
  if (!onlyFor(c.get('auth'))) return next();
  const lead = await getLead(c.env, c.req.param('tid'), c.req.param('phone'));
  return lead && canSee(c.get('auth'), lead) ? next() : fail(c, 404, 'Chat not found');
};

// ---------------- schedule: bookings + follow-up reminders on a calendar ----------------
/** ?from&to (ISO, at most ~6 weeks); owners may add ?person=<member id>|none. Agents always get only their own leads. */
app.get('/api/schedule/:tid', tenantAccess(), async (c) => {
  const q = c.req.query();
  if (!validAt(q.from) || !validAt(q.to)) return fail(c, 400, 'Send ?from= and ?to= as dates.');
  if (Date.parse(q.to) - Date.parse(q.from) > 45 * 864e5 || Date.parse(q.to) <= Date.parse(q.from)) return fail(c, 400, 'Ask for at most 45 days.');
  const only = onlyFor(c.get('auth'));
  const items = await scheduleBetween(c.env, c.req.param('tid'), new Date(q.from).toISOString(), new Date(q.to).toISOString(), { only, person: only ? '' : String(q.person || '') });
  return c.json({ success: true, items });
});
/** Sets a reminder { at, note, memberId? } (owners may also give the lead to someone). Agents: their own leads only. */
app.put('/api/schedule/:tid/:phone', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const b = await c.req.json().catch(() => ({}));
  if (!validAt(b.at)) return fail(c, 400, 'Pick a date and time.');
  let lead = await getLead(c.env, tid, phone);
  if (!lead) return fail(c, 404, 'Customer not found');
  if (b.memberId !== undefined && !onlyFor(c.get('auth')) && (b.memberId || null) !== (lead.assignedTo || null)) {
    if (b.memberId) { const m = await getMember(c.env, b.memberId); if (!m || m.tenant_id !== tid || m.revoked_at) return fail(c, 400, 'Pick someone from your team.'); }
    await setAssignee(c.env, tid, phone, b.memberId || null);
  }
  lead = await setFollowUp(c.env, tid, phone, new Date(b.at).toISOString(), b.note);
  await publish(c.env, tid, 'lead:update', { lead });
  return c.json({ success: true, lead });
});
app.delete('/api/schedule/:tid/:phone', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const lead = await setFollowUp(c.env, tid, phone, null);
  if (!lead) return fail(c, 404, 'Customer not found');
  await publish(c.env, tid, 'lead:update', { lead });
  return c.json({ success: true, lead });
});
/** Cron: reminders that are due go to the dashboard (and phone) of the person who has the lead; owners get all. */
async function remindersTick(env) {
  for (const lead of await dueReminders(env)) {
    await publish(env, lead.tenantId, 'alert', { kind: 'reminder', phone: lead.phone, name: lead.name || '', details: lead.followUpNote || 'Follow up now', assignedTo: lead.assignedTo || null, at: lead.followUpAt });
  }
}


app.get('/api/chats/:tid', tenantAccess(), async (c) => {
  const q = c.req.query();
  const res = await listChats(c.env, c.req.param('tid'), { limit: Math.min(Math.max(parseInt(q.limit, 10) || 30, 1), 100), search: (q.search || '').trim(), unread: q.unread === 'true', before: q.before || null, only: onlyFor(c.get('auth')), assigned: assignedFilter(q.assigned) });
  return c.json({ success: true, ...res });
});

app.get('/api/chats/:tid/:phone/messages', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const lead = await getLead(c.env, tid, phone);
  if (!lead) return fail(c, 404, 'Chat not found');
  const res = await listMessages(c.env, tid, phone, { limit: Math.min(Math.max(parseInt(c.req.query('limit'), 10) || 50, 1), 200), before: c.req.query('before') || null });
  return c.json({ success: true, lead, ...res });
});

app.post('/api/chats/:tid/:phone/messages', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const body = await c.req.json().catch(() => ({}));
  const text = String(body.text || '').trim();
  if (!text) return fail(c, 400, 'Type a message first.');
  if (text.length > 4096) return fail(c, 400, 'Messages can be at most 4096 characters.');
  const [tenant, lead] = await Promise.all([getTenant(c.env, tid), getLead(c.env, tid, phone)]);
  if (!tenant || !tenant.isActive) return fail(c, 404, 'Business not found or inactive');
  if (!lead) return fail(c, 404, 'Chat not found');
  if (lead.status === 'COLD') return fail(c, 409, 'This customer opted out. WhatsApp policy does not allow messaging them.');
  if (!lead.lastInboundAt || Date.now() - new Date(lead.lastInboundAt).getTime() > REPLY_WINDOW_MS) {
    return fail(c, 409, "More than 24 hours since this customer's last message. WhatsApp only allows a template now — re-engage them with a broadcast.", { code: 'WINDOW_CLOSED' });
  }
  let recorded = null;
  const record = outboundRecorder(c.env, tid, 'agent');
  const client = new WhatsAppClient(c.env, { accessToken: await tenantAccessToken(c.env, tenant), phoneNumberId: tenant.phoneNumberId }, { onSent: async (p, d) => { recorded = await record(p, d); } });
  try { await client.text(phone, text); } catch (err) { return fail(c, 502, `WhatsApp rejected the message: ${err.text || err.message}`); }
  let updated = recorded?.lead || lead;
  if (body.pauseBot !== false && !lead.botPaused) {
    updated = await upsertLead(c.env, tid, phone, { set: { botPaused: true } });
    await publish(c.env, tid, 'lead:update', { lead: updated });
  }
  return c.json({ success: true, data: recorded?.message || null, lead: updated }, 201);
});

app.post('/api/chats/:tid/:phone/read', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const [lead] = await updateLeads(c.env, tid, 'phone = ?', [phone], { unreadCount: 0 });
  if (!lead) return fail(c, 404, 'Chat not found');
  await publish(c.env, tid, 'lead:update', { lead });
  return c.json({ success: true, lead });
});

app.patch('/api/chats/:tid/:phone', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const body = await c.req.json().catch(() => ({}));
  const patch = {};
  if (typeof body.botPaused === 'boolean') patch.botPaused = body.botPaused;
  if (body.language !== undefined) {
    if (body.language !== null && !isLang(body.language)) return fail(c, 400, `language must be one of ${LANGS.join(', ')} or null.`);
    patch.language = body.language;
  }
  if (!Object.keys(patch).length) return fail(c, 400, 'Send { "botPaused": true | false } and/or { "language": "hi" | "ta" | … | null }.');
  const [lead] = await updateLeads(c.env, tid, 'phone = ?', [phone], patch);
  if (!lead) return fail(c, 404, 'Chat not found');
  await publish(c.env, tid, 'lead:update', { lead });
  return c.json({ success: true, lead });
});

// Customer photos, voice notes, videos and documents (copied from WhatsApp to R2 when they arrive).
// ---------------- team: one key per person, roles, 2-step sign-in, activity ----------------
/** :scope is a business id, or "admin" for staff with access to every business (admins only). */
const teamScope = async (c, next) => {
  const scope = c.req.param('scope'); const a = c.get('auth');
  if (scope === 'admin') return a.role === 'admin' ? next() : fail(c, 403, 'Admin access required.');
  if (!isId(scope)) return fail(c, 400, 'Invalid business id');
  if (a.role === 'admin' || a.tenantId === scope) return next();
  return fail(c, 403, 'You do not have access to this business.');
};
const scopeTenant = (c) => (c.req.param('scope') === 'admin' ? null : c.req.param('scope'));
/** Every open dashboard of the business hears about a team change at once (team page, "given to" pickers, filters). */
const teamChanged = (env, tenantId, action, member) => (tenantId
  ? publish(env, tenantId, 'team:update', { action, memberId: member.id, name: member.name, role: member.role, available: member.available }).catch(() => {})
  : null);
app.get('/api/team/:scope', teamScope, async (c) => {
  const tid = scopeTenant(c);
  const t = tid ? await getTenant(c.env, tid) : null;
  return c.json({ success: true, members: await listMembers(c.env, tid), activity: await recentActivity(c.env, tid), sharedKeyOn: tid ? !String(t?.apiKeyHash || '').startsWith('off:') : true, me: c.get('auth'),
    // sharing the work: how new leads are given out, and how many leads each person has
    assignment: tid ? assignSettings(t) : null, workload: tid ? await workload(c.env, tid) : {} });
});
/** Owner: an agent away (gets no new leads) or back ({ available }). */
app.patch('/api/team/:scope/:id', teamScope, async (c) => {
  const m = await getMember(c.env, c.req.param('id'));
  if (!m || (m.tenant_id || null) !== scopeTenant(c) || m.revoked_at) return fail(c, 404, 'Not found');
  const { available } = await c.req.json().catch(() => ({}));
  if (typeof available !== 'boolean') return fail(c, 400, 'Send { "available": true | false }.');
  await setAvailable(c.env, m.id, available);
  await teamChanged(c.env, m.tenant_id, 'available', { ...m, available });
  return c.json({ success: true });
});
/** Yourself away / back (agents use this from their own dashboard). */
app.post('/api/me/available', async (c) => {
  const id = c.get('auth').memberId;
  if (!id) return fail(c, 400, 'Sign in with your personal key first.');
  const { available } = await c.req.json().catch(() => ({}));
  if (typeof available !== 'boolean') return fail(c, 400, 'Send { "available": true | false }.');
  await setAvailable(c.env, id, available);
  const me = await getMember(c.env, id);
  if (me) await teamChanged(c.env, me.tenant_id, 'available', { ...me, available });
  return c.json({ success: true, available });
});
app.get('/api/me', async (c) => {
  const m = c.get('auth').memberId ? await getMember(c.env, c.get('auth').memberId) : null;
  return c.json({ success: true, auth: c.get('auth'), available: m ? m.available !== 0 : null });
});
const NO_KEY = 'This key was made before keys were kept. It can be shown after the next sign-in with it.';
/** Owner / admin: a person's key again. Agents and managers can't (agentMayDo / managerMayDo); every look is logged. */
app.post('/api/team/:scope/:id/key', teamScope, async (c) => {
  const m = await getMember(c.env, c.req.param('id'));
  if (!m || (m.tenant_id || null) !== scopeTenant(c) || m.revoked_at) return fail(c, 404, 'Not found');
  const key = await memberKey(c.env, m);
  if (!key) return fail(c, 404, NO_KEY);
  await audit(c.env, c.get('auth'), "Viewed a team member's key", m.name, m.tenant_id);
  c.header('Cache-Control', 'no-store');
  return c.json({ success: true, key, name: m.name });
});
/** Your own key again (any role). */
app.post('/api/me/key', async (c) => {
  const m = await meMember(c); if (!m) return fail(c, 400, 'You are signed in with a shared key, not a personal one.');
  const key = await memberKey(c.env, m);
  if (!key) return fail(c, 404, NO_KEY);
  await audit(c.env, c.get('auth'), 'Viewed own key');
  c.header('Cache-Control', 'no-store');
  return c.json({ success: true, key, name: m.name });
});
app.post('/api/team/:scope', teamScope, async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const name = String(b.name || '').trim(); const role = ROLES.includes(b.role) ? b.role : 'agent';
  if (!name || name.length > 60) return fail(c, 400, 'Name: 1–60 characters.');
  const { key, member } = await createMember(c.env, { tenantId: scopeTenant(c), name, role, createdBy: c.get('auth').memberName || null });
  await teamChanged(c.env, scopeTenant(c), 'added', { ...member, available: true });
  return c.json({ success: true, key, member });
});
app.delete('/api/team/:scope/:id', teamScope, async (c) => {
  const m = await getMember(c.env, c.req.param('id'));
  if (!m || (m.tenant_id || null) !== scopeTenant(c)) return fail(c, 404, 'Not found');
  if (m.id === c.get('auth').memberId) return fail(c, 400, "You can't remove yourself.");
  await revokeMember(c.env, m.id);
  // Their leads are never left with nobody: back to the owners, then shared out to the other agents if sharing is on.
  const tenant = m.tenant_id ? await getTenant(c.env, m.tenant_id) : null;
  const moved = tenant ? await releaseMember(c.env, tenant, m.id) : { released: 0, shared: 0 };
  // Everyone's dashboard updates; the removed person's own dashboard is signed out and its live connection closed.
  await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE member_id = ?').bind(m.id).run().catch(() => {}); // their phone stops getting notifications
  await teamChanged(c.env, m.tenant_id, 'removed', m);
  if (moved.released) await publish(c.env, tenant._id, 'leads:assigned', { count: moved.released });
  return c.json({ success: true, ...moved });
});
/** Turns off the business's shared key, so only personal keys work (turn it on again with "rotate key"). */
app.post('/api/tenants/:tid/shared-key/off', tenantAccess(), async (c) => {
  const members = (await listMembers(c.env, c.req.param('tid'))).filter((m) => !m.revokedAt && m.role === 'owner');
  if (!members.length) return fail(c, 400, 'Add at least one owner with a personal key first, so someone can still sign in.');
  await c.env.DB.prepare('UPDATE tenants SET api_key_hash = ? WHERE id = ?').bind(`off:${crypto.randomUUID()}`, c.req.param('tid')).run();
  return c.json({ success: true });
});
// Your own 2-step sign-in (personal keys only).
const meMember = async (c) => (c.get('auth').memberId ? getMember(c.env, c.get('auth').memberId) : null);
app.post('/api/me/2fa/start', async (c) => {
  const m = await meMember(c); if (!m) return fail(c, 400, 'Sign in with your personal key to turn on 2-step sign-in.');
  return c.json({ success: true, ...(await startTwoStep(c.env, m)) });
});
app.post('/api/me/2fa/confirm', async (c) => {
  const m = await meMember(c); if (!m) return fail(c, 400, 'Sign in with your personal key first.');
  const { code } = await c.req.json().catch(() => ({}));
  if (!(await confirmTwoStep(c.env, m, code))) return fail(c, 400, 'That code is not right. Type the 6-digit code your authenticator app shows now.');
  await audit(c.env, c.get('auth'), 'Turned on 2-step sign-in');
  return c.json({ success: true });
});
app.post('/api/me/2fa/disable', async (c) => {
  const m = await meMember(c); if (!m) return fail(c, 400, 'Sign in with your personal key first.');
  const { code } = await c.req.json().catch(() => ({}));
  if (!(await checkTwoStep(c.env, m, code))) return fail(c, 400, 'That code is not right.');
  await disableTwoStep(c.env, m);
  await audit(c.env, c.get('auth'), 'Turned off 2-step sign-in');
  return c.json({ success: true });
});

/** Deletes everything about one customer (their request under data-protection law). */
app.delete('/api/chats/:tid/:phone', tenantAccess(), phoneOk, mineOnly, async (c) => {
  const { tid, phone } = c.req.param();
  const removed = await forgetCustomer(c.env, tid, phone);
  await recordEvent(c.env, 'customer_deleted', `+${phone.slice(0, 4)}… (${removed.messages} messages, ${removed.files} files)`, tid);
  await publish(c.env, tid, 'lead:removed', { phone });
  return c.json({ success: true, removed });
});

app.get('/api/media/:tid/:file', tenantAccess(), async (c) => {
  const { tid, file } = c.req.param();
  if (!MEDIA_FILE.test(file)) return fail(c, 400, 'Invalid file name');
  if (onlyFor(c.get('auth'))) { // an agent: only files from the chats of their own leads
    const row = await c.env.DB.prepare('SELECT l.assigned_to FROM messages m JOIN leads l ON l.tenant_id = m.tenant_id AND l.phone = m.phone WHERE m.tenant_id = ? AND m.meta LIKE ? LIMIT 1').bind(tid, `%${file}%`).first()
      || await c.env.DB.prepare('SELECT l.assigned_to FROM archives a JOIN leads l ON l.tenant_id = a.tenant_id AND l.phone = a.phone WHERE a.tenant_id = ? AND a.media IS NOT NULL AND a.media LIKE ? LIMIT 1').bind(tid, `%${file}%`).first();
    if (!row || row.assigned_to !== onlyFor(c.get('auth'))) return fail(c, 404, 'File not found');
  }
  const key = `inbound/${tid}/${file}`;
  const obj = (c.env.PRIVATE_MEDIA && await c.env.PRIVATE_MEDIA.get(key)) || await c.env.MEDIA.get(key); // older files may not be moved yet
  if (!obj) return fail(c, 404, 'File not found');
  return new Response(obj.body, { headers: { 'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream', 'Content-Length': String(obj.size), 'Cache-Control': 'private, max-age=86400' } });
});

app.notFound((c) => (c.req.path.startsWith('/api/') ? fail(c, 404, 'Not found') : c.env.ASSETS.fetch(c.req.raw)));

/** Admin: what the monitor sees right now (the dashboard's "System health"). */
app.get('/api/monitor', async (c) => {
  if (c.get('auth').role !== 'admin') return fail(c, 403, 'Admins only.');
  return c.json({ success: true, problems: await findProblems(c.env), backup: await lastBackup(c.env) });
});

/** The quieter jobs, in their own run (a run may make at most 1,000 queries): backup, archive, deleting what is too old. */
async function maintenance(env, opts = {}) {
  const safe = (label, p) => p.catch((err) => { console.error(`[${label}] failed:`, err.message); return { error: err.message }; });
  return {
    backup: await safe('Backup', runBackup(env, opts)),
    archived: await safe('Archive', archiveOld(env, Number(env.ARCHIVE_DAYS) || 0)),
    // Chat messages and customers' files are kept for RETENTION_DAYS (default 365), then deleted.
    removed: await safe('Privacy', applyRetention(env, Number(env.RETENTION_DAYS) || 365)),
  };
}
/** Admin: run those jobs now (also how staging checks them: it has no timer). */
app.post('/api/monitor/run', requireAdmin, async (c) => c.json({ success: true, ...(await maintenance(c.env, { force: true })) }));

/** Every 10 minutes: Meta's live limit / quality (every 3 hours per business) and a nudge for running campaigns. */
async function campaignsTick(env) {
  const { results } = await env.DB.prepare("SELECT * FROM tenants WHERE is_active = 1 AND phone_number_id IS NOT NULL AND phone_number_id != ''").all();
  const tenants = results.map(rowToTenant);
  await refreshMetaLimits(env, { tenants, token: (t) => tenantAccessToken(env, t), notify: (t, p) => env.HUB.get(env.HUB.idFromName(t._id)).notify(t._id, 'broadcast', { ...p, url: '/#/broadcast', tag: 'quality' }) });
  const { results: busy } = await env.DB.prepare("SELECT DISTINCT tenant_id FROM campaigns WHERE status IN ('sending', 'scheduled', 'waiting_limit', 'waiting_hours')").all();
  for (const r of busy) await env.HUB.get(env.HUB.idFromName(r.tenant_id)).kick(r.tenant_id).catch(() => {});
}

export default {
  fetch: app.fetch,
  // Every 10 minutes: check the bot is answering and alert the admin's phone if not. Five minutes later: maintenance.
  scheduled: (event, env, ctx) => ctx.waitUntil(event.cron?.startsWith('5-55') ? maintenance(env) : Promise.all([
    runMonitor(env).catch((err) => console.error('[Monitor] failed:', err.message)),
    dailySummary(env, event.scheduledTime).catch((err) => console.error('[Monitor] daily summary failed:', err.message)),
    campaignsTick(env).catch((err) => console.error('[Campaigns] tick failed:', err.message)),
    moveInboundToPrivate(env).catch((err) => console.error('[Media] move failed:', err.message)),
    translateCatalogs(env).catch((err) => console.error('[Translate] failed:', err.message)),
    // Customers who wrote and still have nobody: given to someone (every lead always has one person).
    shareEverywhere(env).catch((err) => console.error('[Assign] failed:', err.message)),
    remindersTick(env).catch((err) => console.error('[Schedule] reminders failed:', err.message)),
  ])),
};
