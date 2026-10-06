// Vogue Street — first-party attribution carried through Razorpay notes (added 2026-10-06)
//
// WHY: the attribution stamp in verify-and-create-order.js only runs when the shopper's
// browser comes back from Razorpay. If they close the app or lose signal right after paying,
// the webhook still creates the order but nothing writes the source (seen on VS-1128).
// So the theme now sends the landing touch with the create-razorpay-order request, we stash it
// in the Razorpay ORDER notes, and the webhook writes it onto the order AT CREATION.
// The browser stamp still runs afterwards; it rewrites the same keys, so the two agree.
//
// Razorpay limits: max 15 note keys, 256 chars per value. buildRazorpayNotes uses 12 keys;
// this adds at most 2 (vs_al = last touch, vs_af = first touch). Every value is packed to
// <= 240 chars and anything that cannot fit is dropped, never sent oversize, because an
// invalid note would make Razorpay reject the order and block the payment.
//
// Nothing in here may throw into the payment path: every export is try/catch'd.

const MAX_LEN = 240;
const KEYS = ['ts', 'src', 'med', 'cmp', 'cnt', 'trm', 'uid', 'cid', 'aid', 'lp', 'ref', 'clk'];
// Dropped first when the packed string is too long.
// trm / uid / med are usually Meta ids that campaign_id and ad_id already carry.
const DROP_ORDER = ['trm', 'uid', 'med', 'ref', 'lp', 'cnt'];

function cleanTouch(t) {
  if (!t || typeof t !== 'object') return null;
  const out = {};
  for (const k of KEYS) {
    const v = t[k];
    if (v == null || v === '') continue;
    out[k] = k === 'ts' ? Number(v) || undefined : String(v).slice(0, 200);
    if (out[k] === undefined) delete out[k];
  }
  return Object.keys(out).length ? out : null;
}

// Touch object -> compact JSON string <= MAX_LEN, or '' if it cannot be made to fit.
export function packTouch(t, onlyKeys) {
  try {
    const o = cleanTouch(t);
    if (o && onlyKeys) for (const k of Object.keys(o)) if (onlyKeys.indexOf(k) < 0) delete o[k];
    if (!o) return '';
    let s = JSON.stringify(o);
    for (const k of DROP_ORDER) {
      if (s.length <= MAX_LEN) break;
      delete o[k];
      s = JSON.stringify(o);
    }
    if (s.length > MAX_LEN && o.cmp) {
      o.cmp = o.cmp.slice(0, Math.max(20, o.cmp.length - (s.length - MAX_LEN) - 3));
      s = JSON.stringify(o);
    }
    return s.length <= MAX_LEN ? s : '';
  } catch (e) {
    return '';
  }
}

export function unpackTouch(s) {
  try {
    if (!s || s === 'none') return null;
    const o = JSON.parse(s);
    return o && typeof o === 'object' ? o : null;
  } catch (e) {
    return null;
  }
}

// { last, first } from the theme -> notes to merge into the Razorpay order notes.
// Returns {} when the theme sent nothing (old theme), so behaviour is unchanged.
// 'none' means the theme checked and the visitor had no tagged touch (direct).
export function attributionNotes(attr) {
  try {
    if (!attr || typeof attr !== 'object') return {};
    const al = packTouch(attr.last);
    // Only source, campaign and time of the first touch are ever written to the order.
    const af = packTouch(attr.first, ['ts', 'src', 'cmp']);
    if (!al && !af) return { vs_al: 'none' };
    const n = {};
    if (al) n.vs_al = al;
    if (af) n.vs_af = af;
    return n;
  } catch (e) {
    return {};
  }
}

// Same rows verify-and-create-order.js writes (buildAttributionAttributes), so the browser
// stamp later overwrites them with identical values. Keep the two in step if you edit either.
export function buildAttributionAttributes(meta) {
  const first = (meta && meta.attr_first) || null;
  const last  = (meta && meta.attr_last)  || null;
  const touch = last || first;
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
  if (first && last && (first.cmp !== last.cmp || first.src !== last.src)) {
    if (str(first.src)) rows.push({ name: 'first_touch_source',   value: str(first.src) });
    if (str(first.cmp)) rows.push({ name: 'first_touch_campaign', value: str(first.cmp) });
  }
  const seedTs = (first && first.ts) || (last && last.ts);
  if (seedTs) {
    try {
      rows.push({ name: 'first_touch_at', value: new Date(Number(seedTs)).toISOString() });
    } catch (e) { /* skip a bad timestamp */ }
  }
  return rows;
}

// Razorpay notes -> note_attributes rows for createShopifyOrder. [] when the notes carry no
// attribution keys at all (order placed from an older theme), so nothing changes for those.
export function attributesFromNotes(notes) {
  try {
    if (!notes || (notes.vs_al == null && notes.vs_af == null)) return [];
    const last  = unpackTouch(notes.vs_al);
    const first = unpackTouch(notes.vs_af);
    return buildAttributionAttributes({ attr_last: last, attr_first: first })
      .concat([{ name: 'attribution_written_by', value: 'webhook' }]);
  } catch (e) {
    return [];
  }
}
