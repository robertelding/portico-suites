/**
 * Portico Suites — Direct Booking Engine
 * CMS frontend ⇄ Hospitable PMS ⇄ Stripe, with verified webhook listeners.
 *
 * Security rules implemented per developer brief:
 *  - All credentials via .env (never in code or client)
 *  - Cryptographic signature validation on every webhook listener
 *  - Server-side price recomputation (client totals are never trusted)
 *  - Yale PIN failure → fallback + admin alert
 */
require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const Stripe = require('stripe');
const { getProperty, getCalendar, createReservation, setReservationNote } = require('./lib/hospitable');
const { verifyVoucher, findNamedVoucher } = require('./lib/vouchers');

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const app = express();
const PROPERTY_ID = process.env.HOSPITABLE_PROPERTY_ID;
const CURRENCY = process.env.CURRENCY || 'gbp';
const DIRECT_SAVINGS_PCT = Number(process.env.DIRECT_SAVINGS_PCT || 12);

/* ── CORS — site origins (apex + www + configured + Pages previews) ── */
const CORS_ALLOWED = new Set([
  (process.env.SITE_ORIGIN || '').replace(/\/$/, ''),
  'https://porticosuites.com',
  'https://www.porticosuites.com'
].filter(Boolean));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (CORS_ALLOWED.has(origin) || /https:\/\/[a-z0-9-]+\.portico-suites(-[a-z0-9]+)?\.pages\.dev$/.test(origin) || origin.endsWith('.pages.dev')))
    res.set('Access-Control-Allow-Origin', origin);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* Stripe webhooks need the RAW body for signature verification —
   register that route BEFORE express.json(). */
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), handleStripeWebhook);
app.use(express.json());

/* ── Admin alerting (Yale fallback, disputes, failures) ─────────────── */
async function adminAlert(text) {
  console.error('[ALERT]', text);
  if (!process.env.ALERT_WEBHOOK_URL) return;
  try {
    await fetch(process.env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `🏛 Portico Booking Engine: ${text}` })
    });
  } catch (e) { console.error('Alert delivery failed', e.message); }
}

/* ── Quote store: server-computed prices, 15-min validity ───────────── */
const quotes = new Map();
function storeQuote(q) {
  const id = crypto.randomUUID();
  quotes.set(id, { ...q, expires: Date.now() + 15 * 60 * 1000 });
  setTimeout(() => quotes.delete(id), 16 * 60 * 1000).unref?.();
  return id;
}
function getQuote(id) {
  const q = quotes.get(id);
  return q && q.expires > Date.now() ? q : null;
}

/* ── 1. Property details (cached 10 min) ────────────────────────────── */
let propertyCache = { data: null, at: 0 };
app.get('/api/property', async (req, res) => {
  try {
    if (!propertyCache.data || Date.now() - propertyCache.at > 600000) {
      propertyCache = { data: await getProperty(PROPERTY_ID), at: Date.now() };
    }
    const p = propertyCache.data;
    res.json({
      name: p.name || p.public_name,
      maxOccupancy: p.capacity?.max ?? p.max_occupancy,
      amenities: p.amenities,
      checkIn: p.checkin || p.check_in || '16:00',
      checkOut: p.checkout || p.check_out || '10:00'
    });
  } catch (e) { res.status(502).json({ error: 'Property lookup failed' }); console.error(e); }
});

/* ── 2. Live availability calendar ──────────────────────────────────── */
app.get('/api/calendar', async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end))
      return res.status(400).json({ error: 'start/end must be YYYY-MM-DD' });
    res.json({ days: await getCalendar(PROPERTY_ID, start, end) });
  } catch (e) { res.status(502).json({ error: 'Calendar unavailable' }); console.error(e); }
});

/* ── 3. Quote: server-side pricing with live breakdown ──────────────── */
const ADDONS = { parking: { label: 'Private parking', amount: 0 },
                 early_checkin: { label: 'Early check-in (1:00 PM)', amount: 25 } };
const MAX_GUESTS = 10;
const CLEANING_FEE = 150;     // move to env/Hospitable fees once confirmed
const TAX_PCT = 0;            // UK: set if registered / local taxes apply

/* Vouchers: signed codes (CMS Vouchers panel) or named, use-limited codes
   (NAMED_VOUCHERS env). A named code's uses are the paid bookings that carry
   it in Stripe; payments seen by this process are added on top because
   Stripe's search index can lag a minute behind. */
const namedPaid = new Map();                      // code → Set of paid PaymentIntent ids
function noteNamedUse(code, intentId) {
  if (!namedPaid.has(code)) namedPaid.set(code, new Set());
  namedPaid.get(code).add(intentId);
}
async function namedUses(code) {                  // code is [A-Z0-9] only (validated by findNamedVoucher)
  const ids = new Set(namedPaid.get(code) || []);
  let page;
  do {
    const r = await stripe.paymentIntents.search({
      query: `metadata['voucher']:'${code}' AND status:'succeeded'`, limit: 100, ...(page ? { page } : {}) });
    r.data.filter(p => p.metadata?.source === BOOKING_SOURCE).forEach(p => ids.add(p.id));
    page = r.has_more ? r.next_page : null;
  } while (page);
  return ids.size;
}
async function resolveVoucher(code) {
  const named = findNamedVoucher(code, process.env.NAMED_VOUCHERS);
  if (named) {
    if (await namedUses(named.label) >= named.maxUses) return { error: 'That voucher code has already been used' };
    return { voucher: { label: named.label, pct: named.pct } };
  }
  const voucher = verifyVoucher(code, process.env.VOUCHER_SECRET);
  return voucher ? { voucher } : { error: 'That voucher code is not valid or has expired' };
}

app.post('/api/quote', async (req, res) => {
  try {
    const { checkIn, checkOut, addons = [], voucherCode } = req.body;
    const guests = Math.min(MAX_GUESTS, Math.max(1, parseInt(req.body.guests, 10) || 2));
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    if (!isDate(checkIn) || !isDate(checkOut) || checkOut <= checkIn)
      return res.status(400).json({ error: 'Invalid date range' });
    const days = await getCalendar(PROPERTY_ID, checkIn, checkOut);
    const nights = days.filter(d => d.date >= checkIn && d.date < checkOut);
    if (!nights.length) return res.status(400).json({ error: 'Invalid date range' });
    if (nights.some(d => !d.available))
      return res.status(409).json({ error: 'One or more selected nights are no longer available' });
    // Stay rules set in Hospitable: minimum stay and arrival/departure-day restrictions.
    const minStay = nights[0].minStay || 1;
    if (nights.length < minStay)
      return res.status(400).json({ error: `Minimum stay for those dates is ${minStay} nights` });
    if (nights[0].closedForCheckin)
      return res.status(400).json({ error: 'Arrivals are not available on that date — please choose another arrival day' });
    if (days.find(d => d.date === checkOut)?.closedForCheckout)
      return res.status(400).json({ error: 'Departures are not available on that date — please choose another departure day' });

    const subtotal = nights.reduce((s, d) => s + d.price, 0);
    const addonItems = addons.filter(a => ADDONS[a]).map(a => ({ code: a, ...ADDONS[a] }));
    const addonTotal = addonItems.reduce((s, a) => s + a.amount, 0);
    const tax = Math.round(subtotal * TAX_PCT) / 100;
    const resolved = voucherCode ? await resolveVoucher(voucherCode) : {};
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    const voucher = resolved.voucher || null;
    const preTotal = Math.round((subtotal + CLEANING_FEE + addonTotal + tax) * 100) / 100;
    const discount = voucher ? Math.round(preTotal * voucher.pct) / 100 : 0;
    const total = Math.round((preTotal - discount) * 100) / 100;
    const otaComparison = Math.round(total / (1 - DIRECT_SAVINGS_PCT / 100) * 100) / 100;

    const quote = { checkIn, checkOut, guests, addons, nights: nights.length,
                    subtotal, cleaningFee: CLEANING_FEE, addonItems, tax, total, otaComparison,
                    voucher: voucher ? { code: voucherCode.trim().toUpperCase(), label: voucher.label, pct: voucher.pct, discount } : null };
    res.json({ quoteId: storeQuote(quote), ...quote,
               savingsLine: `Direct Savings: ${DIRECT_SAVINGS_PCT}% vs Airbnb (£${(otaComparison - total).toFixed(2)})` });
  } catch (e) { res.status(502).json({ error: 'Could not price those dates' }); console.error(e); }
});

/* ── 4. Payment intent (3D Secure via Stripe Elements client-side) ────
   Everything needed to create the reservation is written into the
   PaymentIntent's metadata, so the booking can be completed from the Stripe
   webhook even if the guest's browser never calls back, the 15-minute quote
   has expired, or this server restarted in between. */
const BOOKING_SOURCE = 'portico-direct';
const clip = (v, n) => String(v || '').trim().slice(0, n);
function cleanGuest(g) {
  const guest = { firstName: clip(g?.firstName, 100), lastName: clip(g?.lastName, 100),
                  email: clip(g?.email, 200), phone: clip(g?.phone, 40) };
  return guest.firstName && guest.lastName && guest.email && guest.phone ? guest : null;
}

app.post('/api/payments/intent', async (req, res) => {
  try {
    const { quoteId } = req.body;
    const q = getQuote(quoteId);
    if (!q) return res.status(410).json({ error: 'Quote expired — please reprice' });
    if (q.total <= 0) return res.json({ free: true });   // 100% voucher — no payment needed
    const guest = cleanGuest(req.body.guest);
    if (!guest) return res.status(400).json({ error: 'Guest first name, last name, email and phone are required' });

    // Re-check live availability immediately before taking payment.
    const days = await getCalendar(PROPERTY_ID, q.checkIn, q.checkOut);
    const nights = days.filter(d => d.date >= q.checkIn && d.date < q.checkOut);
    if (nights.length !== q.nights || nights.some(d => !d.available))
      return res.status(409).json({ error: 'Those dates have just been booked — please choose different dates' });

    // Use-limited voucher: re-check the count right before taking payment.
    const named = q.voucher && findNamedVoucher(q.voucher.code, process.env.NAMED_VOUCHERS);
    if (named && await namedUses(named.label) >= named.maxUses)
      return res.status(409).json({ error: 'That voucher code has already been used — please reprice without it' });

    // Same quote + same guest details → same Customer and PaymentIntent (no duplicates on double-click).
    const idem = crypto.createHash('sha256').update(`${quoteId}|${JSON.stringify(guest)}`).digest('hex');
    const customer = await stripe.customers.create({
      name: `${guest.firstName} ${guest.lastName}`.trim(), email: guest.email, phone: guest.phone,
      metadata: { source: BOOKING_SOURCE }
    }, { idempotencyKey: `cus-${idem}` });
    const intent = await stripe.paymentIntents.create({
      amount: Math.round(q.total * 100),
      currency: CURRENCY,
      customer: customer.id,                       // required for the saved card to be reusable
      automatic_payment_methods: { enabled: true },
      setup_future_usage: 'off_session',           // tokenize for post-stay incidental holds
      receipt_email: guest.email,
      description: `Portico Suites stay ${q.checkIn} → ${q.checkOut}`,
      metadata: {
        source: BOOKING_SOURCE, quoteId,
        checkIn: q.checkIn, checkOut: q.checkOut, guests: String(q.guests),
        addons: (q.addons || []).join(','), total: String(q.total),
        cleaningFee: String(q.cleaningFee), addonItems: JSON.stringify(q.addonItems || []).slice(0, 500),
        voucher: q.voucher ? q.voucher.code : '',
        guestFirstName: guest.firstName, guestLastName: guest.lastName,
        guestEmail: guest.email, guestPhone: guest.phone
      }
    }, { idempotencyKey: `pi-${idem}` });
    res.json({ clientSecret: intent.client_secret });
  } catch (e) { res.status(502).json({ error: 'Payment initialisation failed' }); console.error(e); }
});

/* ── Fulfilment: paid PaymentIntent → Hospitable reservation (exactly once) ──
   Called by both the Stripe webhook and the browser's /api/reservations call;
   whichever arrives first creates the reservation, the other gets the same id.
   The reservation id is written back to the PaymentIntent, so repeats after a
   restart are also no-ops. */
const fulfilling = new Map();
function fulfilPaymentIntent(intentId) {
  if (!fulfilling.has(intentId))
    fulfilling.set(intentId, doFulfil(intentId).finally(() => fulfilling.delete(intentId)));
  return fulfilling.get(intentId);
}
const parseJSON = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
async function doFulfil(intentId) {
  const intent = await stripe.paymentIntents.retrieve(intentId);
  const m = intent.metadata || {};
  if (m.source !== BOOKING_SOURCE) return { skipped: true };        // not a booking payment
  if (intent.status !== 'succeeded') return { unpaid: true };
  if (findNamedVoucher(m.voucher, process.env.NAMED_VOUCHERS)) noteNamedUse(m.voucher, intentId);
  if (m.reservation_id) return { reservationId: m.reservation_id };

  const reservation = await createReservation({
    propertyId: PROPERTY_ID,
    guest: { firstName: m.guestFirstName, lastName: m.guestLastName, email: m.guestEmail, phone: m.guestPhone },
    checkIn: m.checkIn, checkOut: m.checkOut, guests: Number(m.guests) || 1,
    addons: m.addons ? m.addons.split(',') : [],
    paymentIntentId: intentId, currency: intent.currency,
    totals: { total: Number(m.total), cleaningFee: Number(m.cleaningFee) || 0,
              addonItems: parseJSON(m.addonItems, []), voucher: m.voucher || '' }
  });
  const id = reservation.data?.id || reservation.id;
  if (!id) throw new Error('Hospitable returned no reservation id');
  try {
    await stripe.paymentIntents.update(intentId, { metadata: { reservation_id: String(id) } });
  } catch (e) {
    await adminAlert(`Reservation ${id} created but could not be recorded on payment ${intentId} — check for a duplicate reservation.`);
  }
  if (m.quoteId) quotes.delete(m.quoteId);
  return { reservationId: String(id), created: true };
}

/* ── 5. Reservation confirmation (browser calls this after paying) ──── */
app.post('/api/reservations', async (req, res) => {
  const { quoteId, paymentIntentId } = req.body;
  try {
    if (paymentIntentId) {
      const r = await fulfilPaymentIntent(String(paymentIntentId));
      if (!r.reservationId) return res.status(402).json({ error: 'Payment not verified' });
      return res.json({ reservationId: r.reservationId,
                        redirect: `/booking-confirmation/?reservation_id=${encodeURIComponent(r.reservationId)}` });
    }

    // No payment: only a signed 100% voucher may book.
    const q = getQuote(quoteId);
    if (!q) return res.status(410).json({ error: 'Quote expired' });
    const guest = cleanGuest(req.body.guest);
    if (!guest) return res.status(400).json({ error: 'Guest first name, last name, email and phone are required' });
    if (!(q.total <= 0 && q.voucher && q.voucher.pct === 100))
      return res.status(402).json({ error: 'Payment is required for this booking' });
    // Server re-checks the signature so a tampered stored quote cannot slip through.
    if (!verifyVoucher(q.voucher.code, process.env.VOUCHER_SECRET))
      return res.status(402).json({ error: 'Voucher could not be re-verified' });
    quotes.delete(quoteId);                       // one booking per quote
    const freeRes = await createReservation({
      propertyId: PROPERTY_ID, guest,
      checkIn: q.checkIn, checkOut: q.checkOut, guests: q.guests,
      addons: q.addons, paymentIntentId: null, currency: CURRENCY,
      totals: { total: 0, voucher: q.voucher.code }
    });
    const id = freeRes.data?.id || freeRes.id;
    await adminAlert(`Comp booking via voucher ${q.voucher.code}: ${guest.firstName} ${guest.lastName}, ${q.checkIn} → ${q.checkOut}`);
    res.json({ reservationId: id, comp: true });
  } catch (e) {
    console.error(e);
    if (paymentIntentId) {
      await adminAlert(`Reservation creation FAILED after successful payment ${paymentIntentId} — manual action needed.`);
      return res.status(502).json({ error: 'Booking record failed — payment taken; our team has been alerted and will confirm shortly.' });
    }
    await adminAlert(`Comp (voucher) reservation creation FAILED for quote ${quoteId}: ${e.message}`);
    res.status(502).json({ error: 'Could not complete the booking — please contact us.' });
  }
});

/* ── Webhook: Stripe (signature-verified, raw body) ─────────────────── */
async function handleStripeWebhook(req, res) {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'],
                                           process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) { return res.status(400).send(`Signature verification failed`); }

  switch (event.type) {
    case 'payment_intent.succeeded': {
      const piId = event.data.object.id;
      try {
        const r = await fulfilPaymentIntent(piId);
        console.log('✓ payment_intent.succeeded', piId, r.skipped ? '(not a booking payment)' : `→ reservation ${r.reservationId}`);
      } catch (e) {
        console.error(e);
        await adminAlert(`Reservation creation FAILED after successful payment ${piId} — Stripe will retry; manual action may be needed.`);
        return res.status(500).json({ error: 'Fulfilment failed' });   // non-2xx → Stripe retries
      }
      break;
    }
    case 'charge.dispute.created': {
      const d = event.data.object;                 // a Dispute, not a Charge
      const piId = typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id;
      let resId = null;
      if (piId) {
        // Goes through fulfilment so a dispute that lands while the booking is still
        // being created waits for it and gets the right reservation id.
        try { resId = (await fulfilPaymentIntent(piId)).reservationId || null; }
        catch (e) { console.error(e); }
      }
      await adminAlert(`⚠ Stripe DISPUTE ${d.id} on charge ${d.charge} (£${(d.amount / 100).toFixed(2)}, reason: ${d.reason || 'n/a'}) — reservation ${resId || 'unknown'}.`);
      if (resId) await setReservationNote(resId,
        `⚠ PAYMENT DISPUTED — Stripe dispute ${d.id} (reason: ${d.reason || 'n/a'}) on payment ${piId}. Direct booking via porticosuites.com.`
      ).catch(console.error);
      break;
    }
  }
  res.json({ received: true });
}

/* ── Webhook: Hospitable (HMAC-verified) — reservation lifecycle ────── */
app.post('/webhooks/hospitable', (req, res) => {
  const sig = req.headers['x-hospitable-signature'] || req.headers['signature'] || '';
  const expected = crypto.createHmac('sha256', process.env.HOSPITABLE_WEBHOOK_SECRET || '')
                         .update(JSON.stringify(req.body)).digest('hex');
  const a = Buffer.from(String(sig)), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ error: 'Invalid signature' });

  const { event, data } = req.body;
  if (event === 'reservation.updated' && data?.status === 'accepted') {
    /* Yale fallback: if no smart-lock code within 10 min of confirmation,
       Hospitable's default PIN applies — but a human should verify. */
    setTimeout(async () => {
      if (!data.smart_lock_code) {
        await adminAlert(`Yale PIN missing for reservation ${data.id} (${data.guest?.first_name || 'guest'}, arriving ${data.arrival_date}). Hospitable fallback PIN in effect — verify lock sync.`);
      }
    }, 10 * 60 * 1000);
  }
  res.json({ received: true });
});

/* ── Webhook: Minut (audit log; guest SMS fires natively in Hospitable) */
app.post('/webhooks/minut', async (req, res) => {
  if ((req.headers['x-portico-minut-key'] || '') !== (process.env.HOSPITABLE_WEBHOOK_SECRET || '')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (req.body?.event === 'noise_threshold_exceeded') {
    await adminAlert(`🔊 Minut noise breach at ${req.body.property || 'property'} — automated guest SMS sent by Hospitable.`);
  }
  res.json({ received: true });
});

/* ── Meta Ads: campaign creation from the CMS (admin-key protected) ──── */
const { createFullCampaign } = require('./lib/meta-ads');            // raw Graph API (fallback)
const { createFullCampaignCLI, cliAvailable } = require('./lib/meta-ads-cli'); // official Meta Ads CLI (preferred)
app.post('/api/meta/campaign', async (req, res) => {
  const a = Buffer.from(String(req.headers['x-admin-key'] || ''));
  const b = Buffer.from(String(process.env.CMS_ADMIN_KEY || ''));
  if (!process.env.CMS_ADMIN_KEY || a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ error: 'Invalid admin key' });
  if (!process.env.META_ACCESS_TOKEN)
    return res.status(501).json({ error: 'META_ACCESS_TOKEN not configured on the server' });
  try {
    const driver = (process.env.META_DRIVER || 'cli').toLowerCase();
    let created;
    if (driver === 'cli' && await cliAvailable()) {
      // CLI takes local file paths for images (META_AD_IMAGE_PATHS),
      // falling back to the URL list if paths are not provided.
      const imagePaths = (process.env.META_AD_IMAGE_PATHS || process.env.META_AD_IMAGE_URLS || '')
        .split(',').map(s => s.trim()).filter(Boolean);
      if (!imagePaths.length) return res.status(400).json({ error: 'No ad images configured (META_AD_IMAGE_PATHS or META_AD_IMAGE_URLS)' });
      created = await createFullCampaignCLI(req.body, imagePaths);
    } else {
      if (driver === 'cli') console.warn('meta CLI not found on PATH — falling back to raw Graph API driver');
      const imageUrls = (process.env.META_AD_IMAGE_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
      if (!imageUrls.length) return res.status(400).json({ error: 'No ad image URLs configured (META_AD_IMAGE_URLS)' });
      created = await createFullCampaign(req.body, imageUrls);
      created.driver = 'api';
    }
    await adminAlert(`Meta campaign created via ${created.driver} (PAUSED): ${created.campaignId} with ${created.adsets.length} ad sets.`);
    res.json(created);
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: e.meta?.message || e.message || 'Meta campaign creation failed' });
  }
});

app.get('/health', (_, res) => res.json({ ok: true }));
app.listen(process.env.PORT || 3000, () =>
  console.log(`Portico booking engine listening on :${process.env.PORT || 3000}`));
