// Vouge Street — Razorpay Webhook Handler (SINGLE SOURCE OF TRUTH for order creation)
//
// The Shopify order is created here and ONLY here, on the `payment.captured` event. The browser
// (verify-and-create-order.js) no longer creates orders, so there is exactly one creator per
// payment — no duplicate orders. `order.paid` is intentionally ignored for creation (it would
// fire a second time for the same payment).
//
// Reads the cart + customer from the Razorpay ORDER notes (stashed by create-razorpay-order.js)
// and creates the order via the shared helper (which also applies the discount and de-dupes on
// the rzp-<payment_id> tag as a best-effort backstop against a rare double delivery).
//
// Razorpay Dashboard → Webhooks:  URL .../api/razorpay-webhook
//   Events: payment.captured (required), payment.failed. order.paid may be left on — it's ignored.
//   Secret must equal process.env.RAZORPAY_WEBHOOK_SECRET.
//
// ─────────────────────────────────────────────────────────────────────────────
// SIGNATURE VERIFICATION (fixed 2026-09-13)
//
// This endpoint is a PUBLIC URL that creates real Shopify orders. Until now it logged
// "signature not verified (proceeding)" on every single order and created them anyway, which
// meant anyone who knew the URL could POST a forged payment.captured and get a real order.
//
// The cause was NOT a wrong secret. `@vercel/node` parses the JSON body before the handler
// runs, so `raw` was always empty and the code fell back to hashing `JSON.stringify(body)`.
// Razorpay escapes non-ASCII on the wire as \uXXXX; JSON.parse decodes it and JSON.stringify
// re-emits it literally, so the bytes differ and the HMAC can never match. Our Razorpay notes
// always contain a ₹ sign, which is why it failed on 100% of orders rather than occasionally.
//
// The fix is to disable the body parser and hash the raw bytes. NOTE: an earlier commit
// ("Fix webhook body parsing on Vercel (@vercel/node parses req.body; drop bodyParser:false)")
// removed exactly this because it broke order creation. So this version is deliberately
// belt-and-braces:
//
//   * it reads the raw stream, and falls back to req.body if the stream is empty
//   * it VERIFIES and logs the result loudly, but by default still PROCEEDS on a mismatch
//   * it only REJECTS when RAZORPAY_WEBHOOK_STRICT is set to "1"
//
// Rollout: deploy this, place one COD order, confirm the log reads
// "razorpay-webhook: signature VERIFIED". Only then set RAZORPAY_WEBHOOK_STRICT=1 in Vercel
// and redeploy. Do not set it before you have seen that line — if the raw-body read is wrong
// on this runtime, strict mode would reject every real order and silently stop the store.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'crypto';
import { createShopifyOrder, parseRazorpayNotes } from './_shopify-order.js';
import { attributesFromNotes } from './_attribution.js';

// Required so the raw bytes reach us unparsed. Without this, req.body is already an object
// and the signature can never be reproduced.
export const config = { api: { bodyParser: false } };

// Collect Buffers rather than concatenating strings — string concat re-decodes each chunk and
// can corrupt a multi-byte UTF-8 character that straddles a chunk boundary, which would break
// the hash for any order containing non-ASCII (₹, accented names, etc.).
function readRaw(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

// Constant-time compare. Lengths must match first — timingSafeEqual throws on a length mismatch.
function safeEqual(a, b) {
  try {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch (e) {
    return false;
  }
}

async function fetchRazorpayOrderNotes(orderId) {
  if (!orderId) return {};
  const auth = Buffer.from(
    `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
  ).toString('base64');
  const r = await fetch(`https://api.razorpay.com/v1/orders/${orderId}`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  if (!r.ok) return {};
  const o = await r.json();
  return o.notes || {};
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  // bodyParser is off, so read the raw bytes ourselves. Keep a fallback to req.body in case a
  // future runtime change parses it anyway — order creation must not depend on this.
  const raw = await readRaw(req);
  let body = {};
  if (raw) {
    try { body = JSON.parse(raw); } catch { body = {}; }
  }
  if (!body || !Object.keys(body).length) {
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) body = req.body;
  }

  // Verify the signature over the RAW bytes — the only thing that can reproduce what Razorpay
  // signed. `strict` decides whether a failure rejects or merely shouts.
  const secret    = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.headers['x-razorpay-signature'];
  const strict    = process.env.RAZORPAY_WEBHOOK_STRICT === '1';
  let verified = false;

  if (!secret) {
    console.error('razorpay-webhook: RAZORPAY_WEBHOOK_SECRET is not set — cannot verify');
  } else if (!signature) {
    console.error('razorpay-webhook: no x-razorpay-signature header on request');
  } else if (!raw) {
    console.error('razorpay-webhook: raw body unavailable — cannot verify (check bodyParser config)');
  } else {
    const expected = crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
    verified = safeEqual(expected, signature);
    if (verified) {
      console.log('razorpay-webhook: signature VERIFIED');
    } else {
      console.error('razorpay-webhook: SIGNATURE MISMATCH', {
        raw_length: raw.length,
        got_prefix: String(signature).slice(0, 12),
        exp_prefix: expected.slice(0, 12),
      });
    }
  }

  if (!verified && strict) {
    // Fail closed. Only reachable once RAZORPAY_WEBHOOK_STRICT=1 has been set deliberately,
    // after the log above has been seen to say VERIFIED on a real order.
    console.error('razorpay-webhook: REJECTED (strict mode, unverified request)');
    return res.status(401).json({ error: 'invalid signature' });
  }
  if (!verified) {
    console.warn('razorpay-webhook: proceeding UNVERIFIED — set RAZORPAY_WEBHOOK_STRICT=1 once verification is confirmed');
  }

  const event    = body && body.event;
  const payload  = body && body.payload;
  const payment  = payload && payload.payment && payload.payment.entity;
  const orderEnt = payload && payload.order && payload.order.entity;
  console.log('VS WEBHOOK', {
    event,
    payment_id: payment && payment.id,
    order_id: (payment && payment.order_id) || (orderEnt && orderEnt.id),
    verified,
  });

  try {
    // Order.paid would double-create — ignore it. payment.captured is the sole creator.
    if (event === 'order.paid') {
      return res.status(200).json({ received: true, ignored: 'order.paid' });
    }

    if (event === 'payment.captured') {
      const razorpay_payment_id = payment && payment.id;
      const razorpay_order_id   = (payment && payment.order_id) || (orderEnt && orderEnt.id);
      if (!razorpay_payment_id || !razorpay_order_id) {
        return res.status(200).json({ received: true, skipped: 'missing ids' });
      }

      let notes = orderEnt && orderEnt.notes;
      if (!notes || !notes.items) notes = await fetchRazorpayOrderNotes(razorpay_order_id);

      const { cart, customer } = parseRazorpayNotes(notes);
      if (!cart.items.length || !customer.phone || !customer.address1) {
        console.error('razorpay-webhook: insufficient notes', { razorpay_payment_id, notes });
        return res.status(200).json({ received: true, skipped: 'insufficient notes' });
      }

      // Where the shopper came from travels in the Razorpay notes (see _attribution.js), so it is
      // written at creation even when they never return from Razorpay. [] for older-theme orders.
      let extraAttributes = [];
      try { extraAttributes = attributesFromNotes(notes); } catch (e) { extraAttributes = []; }

      const result = await createShopifyOrder({ razorpay_order_id, razorpay_payment_id, cart, customer, extraAttributes });
      console.log('VS ORDER (webhook path)', { order_name: result.order.name, duplicate: result.duplicate });
      return res.status(200).json({ received: true, order: result.order.name, duplicate: result.duplicate });
    }

    if (event === 'payment.failed') {
      console.log('PAYMENT FAILED', { payment_id: payment && payment.id });
      return res.status(200).json({ received: true });
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('razorpay-webhook exception:', err);
    return res.status(200).json({ received: true, error: err.message });
  }
}
