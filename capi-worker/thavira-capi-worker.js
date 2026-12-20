/**
 * Thavira LP: Meta Conversions API Worker (Cloudflare Workers)
 * ------------------------------------------------------------
 * Receives the landing page's browser events and forwards them to the Meta
 * Conversions API with the SAME event ID as the browser Pixel, so Meta counts
 * each event once (deduplication) but with better matching (IP, user agent,
 * hashed email / phone, fbc / fbp).
 *
 * Optional: Purchase from the Razorpay webhook, with the real paid amount.
 * It is OFF by default because Thavira's existing backend already sends a
 * server Purchase. See INSTALL-GUIDE.md, step 5, before turning it on.
 *
 * Settings (Worker > Settings > Variables and Secrets). Secrets are marked [secret]:
 *   PIXEL_ID                 e.g. 1072765442043336
 *   ACCESS_TOKEN             [secret] Conversions API token for PIXEL_ID
 *   PIXEL_ID_2               optional second pixel
 *   ACCESS_TOKEN_2           [secret] token for PIXEL_ID_2
 *   ALLOWED_ORIGINS          e.g. https://fitumy.in,https://pay1-1.fitumy.in
 *   LP_SOURCE                comma list of page `source` values, e.g. thv-lp-white,thv-lp-pink
 *   TEST_EVENT_CODE          optional, e.g. TEST12345 while testing in Events Manager
 *   GRAPH_VERSION            optional, default v26.0
 *   SEND_PURCHASE            "true" to send Purchase from the Razorpay webhook (default off)
 *   RAZORPAY_WEBHOOK_SECRET  [secret] only needed when SEND_PURCHASE is "true"
 *
 * Routes:
 *   POST /event              browser events from the landing page
 *   POST /razorpay-webhook   Razorpay "payment.captured" webhook (optional)
 *   GET  /health             shows what is configured (never shows tokens)
 */

const BROWSER_EVENTS = new Set([
  'PageView', 'ViewContent', 'CTAClick', 'AddToCart', 'AddOnSelected', 'Lead',
  'InitiateCheckout', 'CheckoutClosed', 'PaymentFailed', 'VideoPlay', 'ScrollDepth', 'WhatsAppClick'
]);
const CUSTOM_KEYS = ['value', 'currency', 'content_name', 'content_ids', 'content_type', 'num_items',
  'order_id', 'position', 'video', 'percent', 'reason'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Works on its own domain (/event) or on a route such as fitumy.in/capi/* (/capi/event).
    const path = url.pathname.replace(/^\/capi(?=\/)/, '');
    const origin = request.headers.get('Origin') || '';
    const allowed = list(env.ALLOWED_ORIGINS);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : (allowed[0] || '*'),
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin'
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (path === '/health') {
        return json({
          ok: true,
          pixels: pixels(env).map(p => p.id),
          allowed_origins: allowed,
          purchase_from_webhook: env.SEND_PURCHASE === 'true',
          webhook_secret_set: !!env.RAZORPAY_WEBHOOK_SECRET,
          test_mode: !!env.TEST_EVENT_CODE
        }, 200, cors);
      }
      if (path === '/event' && request.method === 'POST') {
        if (allowed.length && !allowed.includes(origin)) return json({ ok: false, error: 'origin' }, 403, cors);
        return await browserEvent(request, env, ctx, cors);
      }
      if (path === '/razorpay-webhook' && request.method === 'POST') {
        return await razorpayWebhook(request, env);
      }
      return json({ ok: false, error: 'not_found' }, 404, cors);
    } catch (e) {
      console.log('error', e && e.stack || e);
      return json({ ok: false, error: 'server' }, 500, cors);
    }
  }
};

/* ---------------- browser events ---------------- */
async function browserEvent(request, env, ctx, cors) {
  const body = await request.json().catch(() => ({}));
  const name = String(body.event_name || '');
  if (!BROWSER_EVENTS.has(name)) return json({ ok: false, error: 'event' }, 400, cors);
  const eventId = clean(body.event_id, 100) || name + '.' + crypto.randomUUID();
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ua = request.headers.get('User-Agent') || '';

  const user = body.user && typeof body.user === 'object' ? body.user : {};
  const userData = await buildUser({
    ip, ua, fbp: body.fbp, fbc: body.fbc,
    em: user.em, ph: user.ph, fn: user.fn, ln: user.ln
  });

  const custom = {};
  const raw = body.custom_data && typeof body.custom_data === 'object' ? body.custom_data : {};
  for (const k of CUSTOM_KEYS) {
    if (raw[k] === undefined || raw[k] === null || raw[k] === '') continue;
    if (k === 'value' || k === 'num_items' || k === 'percent') { const n = Number(raw[k]); if (isFinite(n)) custom[k] = n; }
    else if (k === 'content_ids') { if (Array.isArray(raw[k])) custom[k] = raw[k].slice(0, 5).map(v => clean(v, 60)); }
    else custom[k] = clean(raw[k], 120);
  }

  const event = {
    event_name: name,
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: 'website',
    event_source_url: pageUrl(body.url, env),
    user_data: userData
  };
  if (Object.keys(custom).length) event.custom_data = custom;

  ctx.waitUntil(sendToMeta(env, [event]));
  return json({ ok: true, ip }, 200, cors);
}

/* ---------------- Razorpay webhook -> Purchase ---------------- */
async function razorpayWebhook(request, env) {
  const raw = await request.text();
  const secret = env.RAZORPAY_WEBHOOK_SECRET || '';
  const sig = request.headers.get('X-Razorpay-Signature') || '';
  if (!secret || !(await validHmac(secret, raw, sig))) return json({ ok: false, error: 'signature' }, 400);

  const ev = JSON.parse(raw || '{}');
  const payment = ev && ev.payload && ev.payload.payment && ev.payload.payment.entity;
  if (ev.event !== 'payment.captured' || !payment) return json({ ok: true, ignored: ev.event || 'unknown' });

  const notes = payment.notes && typeof payment.notes === 'object' ? payment.notes : {};
  // Only payments made on THIS landing page (the Razorpay account has other sales too).
  if (env.LP_SOURCE && !list(env.LP_SOURCE).includes(notes.lp)) return json({ ok: true, ignored: 'other_source' });
  if (env.SEND_PURCHASE !== 'true') return json({ ok: true, ignored: 'purchase_off' });

  const userData = await buildUser({
    ip: notes.ip, ua: notes.ua, fbp: notes.fbp, fbc: notes.fbc,
    em: payment.email, ph: payment.contact, fn: notes.fn, ln: notes.ln
  });
  const value = Math.round(Number(payment.amount || 0)) / 100;
  const event = {
    event_name: 'Purchase',
    event_time: Number(payment.created_at) || Math.floor(Date.now() / 1000),
    event_id: String(payment.id),             // same ID the page uses for the browser Purchase
    action_source: 'website',
    event_source_url: pageUrl(notes.page, env),
    user_data: userData,
    custom_data: {
      value, currency: String(payment.currency || 'INR'),
      content_name: 'Clarity Call', content_ids: ['clarity-call'], content_type: 'product',
      num_items: value > 199 ? 2 : 1, order_id: String(payment.order_id || '')
    }
  };
  const res = await sendToMeta(env, [event]);
  return json({ ok: true, sent: res });
}

/* ---------------- helpers ---------------- */
function pixels(env) {
  const out = [];
  if (env.PIXEL_ID && env.ACCESS_TOKEN) out.push({ id: String(env.PIXEL_ID).trim(), token: env.ACCESS_TOKEN });
  if (env.PIXEL_ID_2 && env.ACCESS_TOKEN_2) out.push({ id: String(env.PIXEL_ID_2).trim(), token: env.ACCESS_TOKEN_2 });
  return out;
}

async function sendToMeta(env, events) {
  const version = env.GRAPH_VERSION || 'v26.0';
  const results = [];
  for (const p of pixels(env)) {
    const payload = { data: events };
    if (env.TEST_EVENT_CODE) payload.test_event_code = env.TEST_EVENT_CODE;
    const r = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(p.id)}/events?access_token=${encodeURIComponent(p.token)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    }).catch(e => ({ ok: false, status: 0, text: () => Promise.resolve(String(e)) }));
    const ok = r.ok;
    if (!ok) console.log('meta_error', p.id, r.status, (await r.text()).slice(0, 400));
    results.push({ pixel: p.id, ok, status: r.status });
  }
  return results;
}

async function buildUser(u) {
  const d = {};
  if (u.ip) d.client_ip_address = String(u.ip).slice(0, 64);
  if (u.ua) d.client_user_agent = String(u.ua).slice(0, 400);
  if (u.fbp && /^fb\.\d\.\d+\.\d+$/.test(u.fbp)) d.fbp = u.fbp;
  if (u.fbc && /^fb\.\d\.\d+\.[A-Za-z0-9_\-]+$/.test(u.fbc)) d.fbc = u.fbc;
  const em = String(u.em || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) d.em = [await sha256(em)];
  let ph = String(u.ph || '').replace(/\D/g, '');
  if (ph.length === 10) ph = '91' + ph;            // Indian 10-digit number without country code
  if (ph.length >= 8) { d.ph = [await sha256(ph)]; d.external_id = [await sha256(ph)]; }
  const fn = String(u.fn || '').trim().toLowerCase();
  const ln = String(u.ln || '').trim().toLowerCase();
  if (fn) d.fn = [await sha256(fn)];
  if (ln) d.ln = [await sha256(ln)];
  return d;
}

function pageUrl(u, env) {
  const allowed = list(env.ALLOWED_ORIGINS);
  try {
    const x = new URL(String(u || ''));
    if (!allowed.length || allowed.includes(x.origin)) return x.origin + x.pathname; // no query string
  } catch (e) {}
  return allowed[0] || 'https://fitumy.in/';
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function validHmac(secret, body, sig) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  const hex = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hex.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

function list(v) { return String(v || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean); }
function clean(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001F]/g, '').slice(0, max); }
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers) });
}
