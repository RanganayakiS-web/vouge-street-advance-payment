// Vouge Street — Verify Razorpay Payment (browser confirmation only)
//
// IMPORTANT: This endpoint does NOT create the Shopify order. Creation happens in exactly one
// place — razorpay-webhook.js, on the `payment.captured` event — so the browser and the webhook
// can never both create an order (that was the cause of duplicate orders). Here we verify the
// payment signature, then do a BEST-EFFORT lookup of the order the webhook just created so the
// confirmation screen can show the order number.
//
// The lookup uses a CONSISTENT read (list recent orders straight from the Admin API and match on
// the razorpay_payment_id note attribute) instead of Shopify's tag search, which is only
// eventually consistent. It is fully wrapped: if the order is not visible yet, we still return
// success with the amounts and simply omit order_name (the customer also receives it by email).
//
// CONVERSION TRACKING (added 2026-09-13)
// COD orders are created through Shopify's Admin API and never touch Shopify checkout, so the
// Meta pixel and GA4 never see them. Measured over 14 days: 12 of 16 orders and Rs 15,886 of
// Rs 20,883 revenue were invisible to Meta while ads were running against that blind spot.
// This endpoint is the right place to report them: it is the only server-side step that receives
// the browser's Meta/GA cookies, the customer's IP and their user agent, all of which Meta needs
// to match the sale to an ad click. The webhook cannot — it is a server-to-server call from
// Razorpay with no browser context.
//
// Rules if you edit this:
//   1. Tracking must NEVER break the confirmation response. Everything below is try/catch'd and
//      runs AFTER the response payload is decided.
//   2. event_id is the Razorpay payment id, matching the eventID the browser sends in its
//      fbq('track','Purchase', ..., {eventID}) call in sections/vs-cart.liquid. That pairing is
//      what makes Meta DEDUPLICATE the two. Change it here and you must change it there in the
//      same commit, or every order counts twice.
//   3. Fire from HERE ONLY. Do not also fire from razorpay-webhook.js — Meta would dedupe by
//      event_id but GA4 has no equivalent and would double-count revenue.
//   4. Value is the FULL order total in rupees, not the Rs 99 advance, so ROAS is comparable
//      with prepaid orders. Note this is gross demand: there is no RTO adjustment yet.

import crypto from 'crypto';

const SHOP  = process.env.SHOPIFY_STORE_DOMAIN;
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const V     = '2024-01';

const META_PIXEL_ID   = process.env.META_PIXEL_ID   || '1700325817782833';
const META_CAPI_TOKEN = process.env.META_CAPI_TOKEN || '';
// Set META_TEST_EVENT_CODE while testing so events land in Events Manager's "Test events" tab
// instead of production. REMOVE IT once verified.
const META_TEST_CODE  = process.env.META_TEST_EVENT_CODE || '';

const GA4_MEASUREMENT_ID = process.env.GA4_MEASUREMENT_ID || 'G-HC0EMY54E4';
const GA4_API_SECRET     = process.env.GA4_API_SECRET     || '';

const TRACK_TIMEOUT_MS = 3000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Consistent read: list recent orders and match on the razorpay_payment_id note attribute.
async function findOrderName(paymentId) {
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const url =
    `https://${SHOP}/admin/api/${V}/orders.json` +
    `?status=any&limit=50&created_at_min=${encodeURIComponent(since)}` +
    `&fields=id,name,note_attributes`;
  const r = await fetch(url, { headers: { 'X-Shopify-Access-Token': TOKEN } });
  if (!r.ok) return null;
  const data = await r.json();
  const match = (data.orders || []).find((o) =>
    (o.note_attributes || []).some(
      (a) => a.name === 'razorpay_payment_id' && a.value === paymentId
    )
  );
  return match ? match.name : null;
}

// ── conversion tracking helpers ────────────────────────────────────────────

// Meta requires SHA-256 of normalised values: trimmed and lowercased.
function sha256(value) {
  if (value == null) return undefined;
  const s = String(value).trim().toLowerCase();
  if (!s) return undefined;
  return crypto.createHash('sha256').update(s).digest('hex');
}

// Indian mobile, digits only, with country code and no leading +. The theme validates
// /^[6-9]\d{9}$/ and prefills Razorpay as '91' + phone, so normalise to the same 12-digit form.
function hashPhone(phone) {
  if (!phone) return undefined;
  let digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  if (digits.length < 11) return undefined;
  return sha256(digits);
}

async function postJSON(url, body, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRACK_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await r.text();
    if (!r.ok) {
      console.error(`[track] ${label} HTTP ${r.status}: ${text.slice(0, 400)}`);
      return false;
    }
    console.log(`[track] ${label} ok: ${text.slice(0, 250)}`);
    return true;
  } catch (err) {
    // AbortError included — a slow pixel must never hold up the customer's confirmation.
    console.error(`[track] ${label} failed: ${err && err.message}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sendMetaPurchase({ paymentId, valueRs, customer, meta, contents, clientIp, userAgent }) {
  if (!META_CAPI_TOKEN) {
    console.warn('[track] META_CAPI_TOKEN not set — skipping Meta CAPI');
    return false;
  }
  // fbp / fbc are what actually tie this conversion to an ad click. Hashed email and phone
  // alone give a much weaker match. fbc may be a synthesised fb.1.<ts>.<fbclid> from the theme,
  // which is valid — pass the timestamp through unchanged. It is legitimately empty for
  // visitors who did not arrive from an ad.
  const user_data = {
    em:  sha256(customer && customer.email),
    ph:  hashPhone(customer && customer.phone),
    fn:  sha256(customer && customer.first_name),
    ln:  sha256(customer && customer.last_name),
    ct:  sha256(customer && customer.city),
    zp:  sha256(customer && customer.zip),
    st:  sha256(customer && customer.province),
    country: sha256('in'),
    fbp: (meta && meta.fbp) || undefined,
    fbc: (meta && meta.fbc) || undefined,
    client_ip_address: clientIp || undefined,
    client_user_agent: userAgent || undefined,
  };
  Object.keys(user_data).forEach((k) => user_data[k] === undefined && delete user_data[k]);

  const payload = {
    data: [{
      event_name: 'Purchase',
      event_time: Math.floor(Date.now() / 1000),
      event_id: paymentId,              // must equal the browser's fbq eventID
      event_source_url: (meta && meta.event_source_url) || 'https://voguestreet.in/cart',
      action_source: 'website',
      user_data,
      custom_data: {
        currency: 'INR',
        value: valueRs,
        contents: contents && contents.length ? contents : undefined,
        content_type: contents && contents.length ? 'product' : undefined,
        order_id: paymentId,
        payment_method: 'cod_advance',  // lets you segment COD vs prepaid in Events Manager
      },
    }],
  };
  if (META_TEST_CODE) payload.test_event_code = META_TEST_CODE;

  const url = `https://graph.facebook.com/v21.0/${META_PIXEL_ID}/events` +
              `?access_token=${encodeURIComponent(META_CAPI_TOKEN)}`;
  return postJSON(url, payload, 'meta');
}

async function sendGa4Purchase({ paymentId, valueRs, meta, items, orderName }) {
  if (!GA4_API_SECRET) {
    console.warn('[track] GA4_API_SECRET not set — skipping GA4');
    return false;
  }
  // Without the real client_id GA4 logs this as a brand new user with no session and no traffic
  // source, which defeats the point. The theme reads it from the _ga cookie.
  const clientId  = (meta && meta.ga_client_id) || `cod.${paymentId}`;
  const sessionId = meta && meta.ga_session_id;

  const params = {
    currency: 'INR',
    value: valueRs,
    transaction_id: orderName || paymentId,
    items: (items || []).map((it) => ({
      item_id: String(it.variant_id || ''),
      item_name: it.title || '',
      item_variant: it.variant_title || '',
      quantity: it.quantity || 1,
      price: it.price != null ? Number(it.price) / 100 : undefined,
    })),
    engagement_time_msec: 1,
  };
  if (sessionId) params.session_id = sessionId;

  const url = `https://www.google-analytics.com/mp/collect` +
              `?measurement_id=${encodeURIComponent(GA4_MEASUREMENT_ID)}` +
              `&api_secret=${encodeURIComponent(GA4_API_SECRET)}`;
  return postJSON(url, {
    client_id: clientId,
    non_personalized_ads: false,
    events: [{ name: 'purchase', params }],
  }, 'ga4');
}

// Never throws. Awaited on purpose: Vercel freezes the sandbox the moment the handler returns,
// so an un-awaited fetch is silently dropped and no event is ever sent.
async function reportPurchase({ paymentId, valueRs, customer, meta, items, orderName, clientIp, userAgent }) {
  try {
    if (!paymentId || !valueRs || valueRs <= 0) {
      console.warn('[track] missing paymentId or value — skipping', { paymentId, valueRs });
      return;
    }
    const contents = (items || []).map((it) => ({
      id: String(it.variant_id || ''),
      quantity: it.quantity || 1,
      item_price: it.price != null ? Number(it.price) / 100 : undefined,
    }));
    const results = await Promise.allSettled([
      sendMetaPurchase({ paymentId, valueRs, customer, meta, contents, clientIp, userAgent }),
      sendGa4Purchase({ paymentId, valueRs, meta, items, orderName }),
    ]);
    console.log('[track] done', JSON.stringify(results.map((r) => r.status)));
  } catch (err) {
    // Deliberately swallowed — an analytics failure must never reach the customer.
    console.error('[track] unexpected failure (order unaffected):', err && err.message);
  }
}

// ── handler ────────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://voguestreet.in');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, cart, customer, meta } = req.body || {};

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Missing Razorpay payment details' });
  }

  // Verify the payment signature server-side.
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');
  if (expected !== razorpay_signature) {
    console.error('SIGNATURE MISMATCH', { expected, received: razorpay_signature });
    return res.status(400).json({ error: 'Payment verification failed — invalid signature' });
  }

  const totalRs    = Math.round((cart && cart.total_price ? cart.total_price : 0) / 100);
  const balanceCOD = totalRs - 99;

  // Best-effort: give the webhook a few seconds to create the order, then read its number.
  // Wrapped so a lookup failure NEVER breaks the confirmation response.
  let order_name = null;
  try {
    for (let i = 0; i < 4 && !order_name; i++) {
      order_name = await findOrderName(razorpay_payment_id);
      if (!order_name && i < 3) await sleep(1300);
    }
  } catch (e) {
    console.error('order lookup failed (non-fatal):', e && e.message);
    order_name = null;
  }

  console.log('VS PAYMENT VERIFIED', {
    payment_id: razorpay_payment_id,
    total: totalRs,
    order_name: order_name || '(not visible yet)',
  });

  // Report the conversion to Meta and GA4. The signature is verified and the payment captured,
  // so this is a real sale even if the order row is not visible to the lookup yet.
  // The customer's own IP and UA matter for Meta match quality — x-forwarded-for is a
  // comma-separated chain on Vercel and the client is the first entry.
  try {
    const fwd = req.headers['x-forwarded-for'] || '';
    const clientIp = String(fwd).split(',')[0].trim() || req.headers['x-real-ip'] || '';
    const userAgent = req.headers['user-agent'] || '';
    await reportPurchase({
      paymentId: razorpay_payment_id,
      valueRs:   totalRs,
      customer,
      meta,
      items:     (cart && cart.items) || [],
      orderName: order_name,
      clientIp,
      userAgent,
    });
  } catch (e) {
    console.error('[track] wrapper failed (non-fatal):', e && e.message);
  }

  return res.status(200).json({
    success:     true,
    verified:    true,
    total:       totalRs,
    balance_cod: balanceCOD,
    payment_id:  razorpay_payment_id,
    order_name:  order_name || undefined,
  });
}
