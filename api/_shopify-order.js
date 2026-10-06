// Vogue Street — Shared Shopify order creation
// Used by BOTH verify-and-create-order.js (browser path) and razorpay-webhook.js (server path).
// Files in /api prefixed with "_" are NOT exposed as routes by Vercel — safe as a shared helper.
//
// Guarantees:
//  1. Idempotent — never creates a second order for the same razorpay_payment_id
//     (each order is tagged "rzp-<payment_id>", which we search before creating).
//  2. Applies the cart's automatic discount (API-created orders do NOT inherit Shopify
//     automatic discounts) as a fixed-amount order discount = gross subtotal − discounted total.
//     IMPORTANT: gross is computed from line-item prices, NOT items_subtotal_price —
//     Shopify allocates automatic discounts into items_subtotal_price, so using it
//     makes the discount collapse to zero (bug seen on VS-1032: ₹1,498 vs ₹1,299).
//  3. Shipping is FREE on every order, with no minimum. COD orders collect a ₹99
//     ADVANCE online, which is DEDUCTED from the order total rather than added to it.
//     The customer pays the same price either way — only the timing differs.
//     (1 tee → ₹799 total, ₹99 now, ₹700 on delivery.)
//     The advance is refundable if the customer cancels before dispatch. It exists to
//     verify a real payment method and filter out fake COD orders, not to earn revenue.

const SHOP  = process.env.SHOPIFY_STORE_DOMAIN;
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const V     = '2024-01';

// COD advance collected online, in rupees. It is NOT added to the order total —
// it is taken off the balance the courier collects. Nothing is added to any order:
// shipping is free and there is no handling fee.
// Keep in sync with the theme (vs-cart-shipfix.liquid COD_ADVANCE).
const COD_ADVANCE_RS = 99;

async function shopifyREST(path, method, body) {
  return fetch(`https://${SHOP}/admin/api/${V}/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function shopifyGraphQL(query, variables) {
  const r = await fetch(`https://${SHOP}/admin/api/${V}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN },
    body: JSON.stringify({ query, variables }),
  });
  return r.json();
}

// Look up an existing order by the payment tag (dedup).
export async function findOrderByPayment(paymentId) {
  const tag = `rzp-${paymentId}`;
  const data = await shopifyGraphQL(
    `query($q:String!){ orders(first:1, query:$q){ edges{ node{ id name } } } }`,
    { q: `tag:${tag}` }
  );
  const edges = (data && data.data && data.data.orders && data.data.orders.edges) || [];
  return edges.length ? edges[0].node : null;
}

// Optional extra note_attributes (first-party attribution passed in by the webhook path).
// Anything malformed is dropped, so it can never block order creation.
function safeExtraAttributes(rows) {
  try {
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((r) => r && typeof r.name === 'string' && r.name && r.value != null && String(r.value) !== '')
      .slice(0, 20)
      .map((r) => ({ name: r.name.slice(0, 60), value: String(r.value).slice(0, 240) }));
  } catch (e) {
    return [];
  }
}

// cart = { total_price(paise), items_subtotal_price(paise), items:[{variant_id, quantity, price?(paise)}] }
// customer = { first_name, last_name, email, phone, address1, city, zip, province }
export async function createShopifyOrder({ razorpay_order_id, razorpay_payment_id, cart, customer, extraAttributes }) {
  if (!cart || !cart.items || !cart.items.length) throw new Error('createShopifyOrder: empty cart');
  if (!customer || !customer.phone || !customer.address1) throw new Error('createShopifyOrder: missing customer');

  // 1. Idempotency guard — skip if this payment already produced an order.
  const existing = await findOrderByPayment(razorpay_payment_id);
  if (existing) {
    return { created: false, duplicate: true, order: { id: existing.id, name: existing.name } };
  }

  // 2. Money math (all storefront values are in paise).
  const totalPaise  = Number(cart.total_price) || 0;
  const cartTotalRs = Math.round(totalPaise / 100);

  // Gross = sum of pre-discount line-item prices (cart.js item.price is pre-discount).
  // Do NOT use items_subtotal_price here — Shopify folds automatic discounts into it,
  // which zeroes the computed discount while line items still carry full price.
  let grossPaise = 0;
  let haveItemPrices = cart.items.length > 0;
  for (const it of cart.items) {
    if (it.price == null) { haveItemPrices = false; break; }
    grossPaise += Number(it.price) * (Number(it.quantity) || 1);
  }
  if (!haveItemPrices) {
    grossPaise = Math.max(Number(cart.items_subtotal_price) || 0, totalPaise);
  }
  const grossRs    = Math.round(grossPaise / 100);
  const discountRs = Math.max(0, grossRs - cartTotalRs);

  // Shipping is free and nothing is added to the order. The ₹99 collected online is
  // an ADVANCE against the order total, so the order is worth exactly the cart total
  // and the courier collects the remainder.
  //   1 tee: orderTotal 799, advance 99, balanceCOD 700.
  // Guard against a cart smaller than the advance (nothing today costs under ₹99,
  // but a future discount could) so we never create a negative balance.
  const advanceRs  = Math.min(COD_ADVANCE_RS, cartTotalRs);
  const orderTotal = cartTotalRs;
  const balanceCOD = orderTotal - advanceRs;

  const lineItems = cart.items.map((it) => {
    const li = { variant_id: it.variant_id, quantity: it.quantity };
    if (it.price != null) li.price = (Number(it.price) / 100).toFixed(2);
    return li;
  });

  const discountCodes = discountRs > 0
    ? [{ code: 'LAUNCH OFFER', amount: discountRs.toFixed(2), type: 'fixed_amount' }]
    : [];

  // No shipping line at all. Shipping is free, and the ₹99 is an advance rather than
  // a charge — adding it here would inflate the order total, which is exactly the
  // behaviour we removed. The advance appears only as the captured transaction below,
  // which is what makes Shopify mark the order partially paid.
  const shippingLines = [
    { title: 'Free Shipping', price: '0.00' },
  ];

  const address = {
    first_name: customer.first_name,
    last_name:  customer.last_name,
    phone:      customer.phone,
    address1:   customer.address1,
    city:       customer.city,
    province:   customer.province || '',
    zip:        customer.zip,
    country:    'India',
    country_code: 'IN',
  };

  const payload = {
    order: {
      line_items:     lineItems,
      discount_codes: discountCodes,
      shipping_lines: shippingLines,
      customer: {
        first_name: customer.first_name,
        last_name:  customer.last_name,
        email:      customer.email || '',
        phone:      customer.phone,
      },
      billing_address:  address,
      shipping_address: address,
      financial_status: 'partially_paid',
      transactions: [
        { kind: 'capture', status: 'success', amount: advanceRs.toFixed(2), currency: 'INR', gateway: 'Razorpay', authorization: razorpay_payment_id },
      ],
      // The rzp-<payment_id> tag is what makes creation idempotent.
      tags: `COD, Advance Paid, rzp-${razorpay_payment_id}`,
      note: `COD Order — ₹${advanceRs} advance paid via Razorpay (refundable before dispatch)\nPayment ID: ${razorpay_payment_id}\nOrder total: ₹${orderTotal}\nCOLLECT ON DELIVERY: ₹${balanceCOD}\nShipping: FREE · No handling fee`,
      note_attributes: [
        { name: 'payment_type',        value: 'cod_advance' },
        { name: 'advance_paid',        value: `₹${advanceRs}` },
        { name: 'advance_refundable',  value: 'Yes — before dispatch' },
        { name: 'balance_cod',         value: `₹${balanceCOD}` },
        { name: 'order_total',         value: `₹${orderTotal}` },
        { name: 'bundle_discount',     value: `₹${discountRs}` },
        { name: 'shipping_charge',     value: '₹0 (free shipping)' },
        { name: 'handling_fee',        value: '₹0 (no handling fee)' },
        { name: 'razorpay_payment_id', value: razorpay_payment_id },
        { name: 'razorpay_order_id',   value: razorpay_order_id || '' },
        { name: 'prepaid_amount',      value: String(advanceRs) },
        { name: 'cod_amount',          value: String(balanceCOD) },
        ...safeExtraAttributes(extraAttributes),
      ],
      send_receipt: true,
      send_fulfillment_receipt: true,
    },
  };

  const r = await shopifyREST('orders.json', 'POST', payload);
  if (!r.ok) {
    const t = await r.text();
    throw new Error('Shopify order creation failed: ' + t);
  }
  const { order } = await r.json();
  return { created: true, duplicate: false, order: { id: order.id, name: order.name, total: orderTotal, balance_cod: balanceCOD } };
}

// ── Razorpay-notes stash / parse (so the webhook can rebuild the order) ──────
// Razorpay order notes allow up to 15 string keys, 256 chars each.
// items format: "variant:qty:pricePaise" (price included so the webhook path can
// compute the bundle discount too; older "variant:qty" pairs still parse).
export function buildRazorpayNotes({ cart, customer }) {
  const items = (cart.items || [])
    .map((i) => `${i.variant_id}:${i.quantity}:${i.price != null ? i.price : ''}`)
    .join(',');
  return {
    // DELIBERATELY still 'cod_fee'. This is an internal Razorpay notes key that the
    // webhook path (razorpay-webhook.js) may match on to decide whether to create an
    // order. Renaming it to 'cod_advance' here without changing the webhook in the
    // same commit would silently stop orders being created whenever the customer's
    // browser closes before returning from Razorpay. Customers never see this value.
    type:       'cod_fee',
    n_first:    (customer.first_name || '').slice(0, 120),
    n_last:     (customer.last_name  || '').slice(0, 120),
    phone:      (customer.phone      || '').slice(0, 20),
    email:      (customer.email      || '').slice(0, 200),
    addr:       (customer.address1   || '').slice(0, 255),
    city:       (customer.city       || '').slice(0, 120),
    zip:        (customer.zip        || '').slice(0, 12),
    prov:       (customer.province   || '').slice(0, 120),
    items:      items.slice(0, 255),
    total_paise: String(cart.total_price || ''),
    sub_paise:   String(cart.items_subtotal_price || ''),
  };
}

export function parseRazorpayNotes(notes) {
  notes = notes || {};
  const items = (notes.items || '')
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const parts = pair.split(':');
      const item = { variant_id: Number(parts[0]), quantity: Number(parts[1]) || 1 };
      if (parts[2] !== undefined && parts[2] !== '') item.price = Number(parts[2]);
      return item;
    });
  return {
    cart: {
      total_price:          Number(notes.total_paise) || 0,
      items_subtotal_price: Number(notes.sub_paise) || Number(notes.total_paise) || 0,
      items,
    },
    customer: {
      first_name: notes.n_first || '',
      last_name:  notes.n_last || '',
      phone:      notes.phone || '',
      email:      notes.email || '',
      address1:   notes.addr || '',
      city:       notes.city || '',
      zip:        notes.zip || '',
      province:   notes.prov || '',
    },
  };
}
