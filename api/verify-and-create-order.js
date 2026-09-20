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
// Meta pixel and GA4 never see them. This endpoint is the right place to report them: it is the
// only server-side step that receives the browser's Meta/GA cookies, the customer's IP and their
// user agent, all of which Meta needs to match the sale to an ad click.
//
// FIRST-PARTY ATTRIBUTION (added 2026-09-18)
// Meta's Ads Manager only ever shows conversions it can credit to an ad inside its attribution
// window — measured 13 of 31 purchases. Shopify cannot help either: COD orders are created via
// the Admin API so `customerJourneySummary` is null on every one of them. So we record our own.
// The theme captures the landing touch site-wide (layout/theme.liquid) and sends it here inside
// `meta`; below we write it onto the order as note_attributes, giving a first-party attribution
// table that covers EVERY order regardless of Meta's window or match rate.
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
//   5. The attribution stamp MERGES note_attributes. Shopify's order update REPLACES the whole
//      array, so the existing entries written at creation must be read and re-sent or they are
//      silently destroyed.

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
// Returns the whole row (id + name + note_attributes) because the attribution stamp needs the
// id to address the order and the existing attributes to merge into.
async function findOrder(paymentId) {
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
  return match || null;
}

// ── first-party attribution ────────────────────────────────────────────────

// Build the note_attributes rows from the two touch records the theme sends.
// Empty values are dropped so the order page stays readable.
function buildAttributionAttributes(meta) {
  const first = (meta && meta.attr_first) || null;
  const last  = (meta && meta.attr_last)  || null;
  const touch = last || first;               // last non-direct wins, first is the fallback
  if (!touch) {
    return [{ name: 'attribution_source', value: 'direct / untagged' }];
  }

  const str = (v) => (v == null ? '' : String(v).slice(0, 240));
  const rows = [
    ['utm_source',   touch.src],
    ['utm_medium',   touch.med],
    ['utm_campaign', touch.cmp],
    ['utm_content',  touch.cnt],
    ['utm_term',     touch.trm],
    ['utm_id',       touch.uid],
    ['campaign_id',  touch.cid],
    ['ad_id',        touch.aid],
    ['landing_page', touch.lp],
    ['referrer',     touch.ref],
    ['click_id_type', touch.clk === 'fb' ? 'fbclid' : (touch.clk === 'g' ? 'gclid' : '')],
  ]
    .filter(([, v]) => str(v))
    .map(([name, v]) => ({ name, value: str(v) }));

  rows.push({
    name: 'attribution_model',
    value: last ? 'last non-direct (first-party)' : 'first touch (first-party)',
  });

  // Only record the first touch separately when it actually differs from the last one —
  // otherwise it is noise on every single-session order.
  if (first && last && (first.cmp !== last.cmp || first.src !== last.src)) {
    if (str(first.src)) rows.push({ name: 'first_touch_source',   value: str(first.src) });
    if (str(first.cmp)) rows.push({ name: 'first_touch_campaign', value: str(first.cmp) });
  }
  const seedTs = (first && first.ts) || (last && last.ts);
  if (seedTs) {
    try {
      rows.push({ name: 'first_touch_at', value: new Date(Number(seedTs)).toISOString() });
    } catch (e) { /* bad timestamp — skip it rather than fail the stamp */ }
  }

  return rows;
}

// Write the attribution onto the order. MERGE, never replace: Shopify's order update swaps the
// whole note_attributes array, so the rows written at creation (payment_type, balance_cod,
// razorpay_payment_id …) must be carried through or they vanish.
// Never throws — a failed stamp must leave the customer's confirmation untouched.
async function stampAttribution(orderRow, meta) {
  try {
    if (!orderRow || !orderRow.id) {
      console.warn('[attr] no order row — attribution NOT stamped');
      return false;
    }
    const additions = buildAttributionAttributes(meta);
    if (!additions.length) return false;

    const existing = Array.isArray(orderRow.note_attributes) ? orderRow.note_attributes : [];
    const taken = new Set(additions.map((a) => a.name));
    // Existing rows first so the order page reads creation-data then attribution;
    // drop any existing row we are about to rewrite, so re-runs stay idempotent.
    const merged = existing.filter((a) => a && !taken.has(a.name)).concat(additions);

    const r = await fetch(`https://${SHOP}/admin/api/${V}/orders/${orderRow.id}.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN },
      body: JSON.stringify({ order: { id: orderRow.id, note_attributes: merged } }),
    });
    if (!r.ok) {
      const t = await r.text();
      console.error(`[attr] stamp failed HTTP ${r.status}: ${t.slice(0, 300)}`);
      return false;
    }
    console.log('[attr] stamped', {
      order: orderRow.name,
      campaign: (additions.find((a) => a.name === 'utm_campaign') || {}).value || '(none)',
      source:   (additions.find((a) => a.name === 'utm_source')   || {}).value || '(none)',
    });
    return true;
  } catch (err) {
    console.error('[attr] stamp exception (order unaffected):', err && err.message);
    return false;
  }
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

  // Carry the campaign through to GA4 as well, so COD purchases stop landing under
  // (direct)/(none) in the Traffic acquisition report.
  const t = (meta && (meta.attr_last || meta.attr_first)) || null;
  if (t) {
    if (t.src) params.source   = String(t.src).slice(0, 100);
    if (t.med) params.medium   = String(t.med).slice(0, 100);
    if (t.cmp) params.campaign = String(t.cmp).slice(0, 100);
  }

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

  // Best-effort: give the webhook a few seconds to create the order, then read its row.
  // Wrapped so a lookup failure NEVER breaks the confirmation response.
  let orderRow = null;
  try {
    for (let i = 0; i < 4 && !orderRow; i++) {
      orderRow = await findOrder(razorpay_payment_id);
      if (!orderRow && i < 3) await sleep(1300);
    }
  } catch (e) {
    console.error('order lookup failed (non-fatal):', e && e.message);
    orderRow = null;
  }
  const order_name = (orderRow && orderRow.name) || null;

  console.log('VS PAYMENT VERIFIED', {
    payment_id: razorpay_payment_id,
    total: totalRs,
    order_name: order_name || '(not visible yet)',
  });

  // Write first-party attribution onto the order. Fully wrapped; a failure here is logged
  // and ignored. If the order was not visible yet the stamp is skipped and says so, which is
  // how the miss rate gets measured in the Vercel logs.
  try {
    await stampAttribution(orderRow, meta);
  } catch (e) {
    console.error('[attr] wrapper failed (non-fatal):', e && e.message);
  }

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
