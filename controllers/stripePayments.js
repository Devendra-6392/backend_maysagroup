const crypto = require('node:crypto');
const { stripe } = require('../config/config');
const { sendJson, readJsonBody } = require('../config/http');
const { getAuthenticatedGuest } = require('./guestAuth');
const { prepareAndCreateBooking, bookingInclude } = require('./bookings');
const { createAdminNotification } = require('./notifications');

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

async function stripeRequest(method, endpoint, paramsObj = null) {
  if (!stripe.secretKey) {
    const err = new Error('Stripe secret key is not configured on the server');
    err.statusCode = 500;
    throw err;
  }

  const headers = {
    Authorization: `Bearer ${stripe.secretKey}`,
  };

  let body;
  if (paramsObj && (method === 'POST' || method === 'PUT')) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(paramsObj)) {
      if (v !== undefined && v !== null) {
        form.append(k, String(v));
      }
    }
    body = form.toString();
  }

  const res = await fetch(`${STRIPE_API_BASE}${endpoint}`, {
    method,
    headers,
    body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Stripe request failed (${res.status})`;
    const err = new Error(msg);
    err.statusCode = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw err;
  }
  return data;
}

function extractChargeMetadata(pi) {
  const latestCharge =
    pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const details = latestCharge?.payment_method_details || null;
  const pmObj =
    pi?.payment_method && typeof pi.payment_method === 'object' ? pi.payment_method : null;

  const paymentMethodType =
    details?.type || pmObj?.type || (Array.isArray(pi?.payment_method_types) ? pi.payment_method_types[0] : 'card') || 'card';
  const card = details?.card || pmObj?.card || null;
  const cardBrand = card?.brand || null;
  const cardLast4 = card?.last4 || null;
  const receiptUrl = latestCharge?.receipt_url || null;

  return { paymentMethodType, cardBrand, cardLast4, receiptUrl };
}

async function updatePaymentSafe(txOrDb, id, coreData, extendedData = {}) {
  try {
    return await txOrDb.payment.update({
      where: { id },
      data: { ...coreData, ...extendedData },
    });
  } catch (err) {
    if (String(err?.message || '').includes('Unknown argument')) {
      return await txOrDb.payment.update({
        where: { id },
        data: coreData,
      });
    }
    throw err;
  }
}

async function markBookingPaymentSucceeded(db, paymentRecord, pi) {
  const meta = extractChargeMetadata(pi);
  const wasAlreadySucceeded = paymentRecord.status === 'SUCCEEDED';

  const result = await db.$transaction(async tx => {
    const updatedPayment = await updatePaymentSafe(
      tx,
      paymentRecord.id,
      {
        providerIntentId: pi.id,
        status: 'SUCCEEDED',
        paidAt: paymentRecord.paidAt || new Date(),
      },
      {
        paymentMethodType: meta.paymentMethodType,
        cardBrand: meta.cardBrand,
        cardLast4: meta.cardLast4,
        receiptUrl: meta.receiptUrl,
        failureReason: null,
      }
    );

    const existingBooking = await tx.booking.findUnique({
      where: { id: paymentRecord.bookingId },
      select: { id: true, promoCodeId: true, status: true },
    });

    if (!wasAlreadySucceeded && existingBooking?.promoCodeId) {
      await tx.promoCode.update({
        where: { id: existingBooking.promoCodeId },
        data: { usedCount: { increment: 1 } },
      });
    }

    const updatedBooking = await tx.booking.update({
      where: { id: paymentRecord.bookingId },
      data: {
        status:
          existingBooking?.status === 'CHECKED_IN' || existingBooking?.status === 'COMPLETED'
            ? existingBooking.status
            : 'CONFIRMED',
      },
      include: bookingInclude,
    });

    return { updatedPayment, updatedBooking };
  });

  if (!wasAlreadySucceeded) {
    const b = result.updatedBooking;
    await createAdminNotification(db, {
      type: 'BOOKING_CREATED',
      title: `Paid booking ${b.bookingCode}`,
      body: `${b.guestName} paid £${(b.totalPence / 100).toFixed(2).replace(/\.00$/, '')} via Stripe for ${b.property?.shortTitle || 'residence'}`,
      link: '/admin/bookings',
    }).catch(() => {});
  }

  return result;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 262144) reject(new Error('Payload too large'));
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function verifyStripeWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const parts = String(signatureHeader).split(',');
  let timestamp = '';
  const signatures = [];
  for (const part of parts) {
    const [k, v] = part.trim().split('=');
    if (k === 't') timestamp = v;
    if (k === 'v1' && v) signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) return false;
  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
  return signatures.some(sig => {
    try {
      return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
      return false;
    }
  });
}

async function handleGuestStripePayments(req, res, db, action) {
  if (req.method === 'GET' && action === 'config') {
    const pub = stripe.publishableKey;
    return sendJson(res, 200, {
      enabled: Boolean(pub && stripe.secretKey),
      publishableKey: pub || null,
      mode: pub.startsWith('pk_live_') ? 'live' : 'test',
    });
  }

  if (req.method === 'POST' && action === 'create-intent') {
    if (!stripe.secretKey || !stripe.publishableKey) {
      return sendJson(res, 503, { error: 'Stripe test payment gateway is not configured' });
    }

    const authGuest = await getAuthenticatedGuest(req, db);
    const body = await readJsonBody(req);

    const prepared = await prepareAndCreateBooking(db, body, {
      isPublicGuest: true,
      authGuest,
      deferPaymentHold: true,
    });
    if (prepared.error) {
      return sendJson(res, prepared.status, { error: prepared.error });
    }

    const draftBooking = prepared.booking;
    const draftPayment = draftBooking.payments?.[0];
    if (!draftPayment) {
      return sendJson(res, 500, { error: 'Draft payment record missing' });
    }

    // Stripe requires at least 30 pence for GBP; if zero total, confirm directly
    if (draftBooking.totalPence <= 0) {
      const confirmed = await db.$transaction(async tx => {
        if (draftBooking.promoCodeId) {
          await tx.promoCode.update({
            where: { id: draftBooking.promoCodeId },
            data: { usedCount: { increment: 1 } },
          });
        }
        await updatePaymentSafe(
          tx,
          draftPayment.id,
          { status: 'SUCCEEDED', paidAt: new Date() },
          { paymentMethodType: 'promo' }
        );
        return tx.booking.update({
          where: { id: draftBooking.id },
          data: { status: 'CONFIRMED' },
          include: bookingInclude,
        });
      });
      return sendJson(res, 201, {
        freeBooking: true,
        booking: confirmed,
      });
    }

    try {
      const pi = await stripeRequest('POST', '/payment_intents', {
        amount: draftBooking.totalPence,
        currency: (draftBooking.currency || 'GBP').toLowerCase(),
        'automatic_payment_methods[enabled]': 'true',
        receipt_email: draftBooking.guestEmail,
        description: `Maysa Group stay ${draftBooking.bookingCode} (${draftBooking.property?.shortTitle || 'London Residence'})`,
        'metadata[bookingId]': draftBooking.id,
        'metadata[bookingCode]': draftBooking.bookingCode,
        'metadata[propertySlug]': draftBooking.property?.slug || '',
      });

      await db.payment.update({
        where: { id: draftPayment.id },
        data: { providerIntentId: pi.id },
      });

      const refreshed = await db.booking.findUnique({
        where: { id: draftBooking.id },
        include: bookingInclude,
      });

      return sendJson(res, 201, {
        clientSecret: pi.client_secret,
        paymentIntentId: pi.id,
        booking: refreshed,
      });
    } catch (err) {
      await Promise.all([
        updatePaymentSafe(db, draftPayment.id, { status: 'FAILED' }, { failureReason: err.message }),
        db.booking.update({
          where: { id: draftBooking.id },
          data: {
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancellationReason: `Stripe initialization failed: ${err.message}`,
          },
        }),
      ]).catch(() => {});

      return sendJson(res, err.statusCode || 502, {
        error: err.message || 'Could not initiate Stripe payment',
      });
    }
  }

  if (req.method === 'POST' && action === 'confirm') {
    const body = await readJsonBody(req);
    const paymentIntentId =
      typeof body.paymentIntentId === 'string' ? body.paymentIntentId.trim() : '';
    const bookingCode =
      typeof body.bookingCode === 'string' ? body.bookingCode.trim().toUpperCase() : '';

    if (!paymentIntentId && !bookingCode) {
      return sendJson(res, 400, { error: 'paymentIntentId or bookingCode is required' });
    }

    let paymentRecord = paymentIntentId
      ? await db.payment.findUnique({ where: { providerIntentId: paymentIntentId } })
      : null;

    if (!paymentRecord && bookingCode) {
      const bk = await db.booking.findUnique({
        where: { bookingCode },
        include: { payments: { orderBy: { createdAt: 'desc' }, take: 1 } },
      });
      paymentRecord = bk?.payments?.[0] || null;
    }

    if (!paymentRecord) {
      return sendJson(res, 404, { error: 'Payment record not found' });
    }

    const intentId = paymentIntentId || paymentRecord.providerIntentId;
    if (!intentId) {
      return sendJson(res, 400, { error: 'No Stripe PaymentIntent linked to this booking' });
    }

    const pi = await stripeRequest(
      'GET',
      `/payment_intents/${encodeURIComponent(intentId)}?expand[]=latest_charge&expand[]=payment_method`
    );

    if (pi.status === 'succeeded') {
      const { updatedBooking, updatedPayment } = await markBookingPaymentSucceeded(
        db,
        paymentRecord,
        pi
      );
      return sendJson(res, 200, {
        status: 'succeeded',
        booking: updatedBooking,
        payment: updatedPayment,
      });
    }

    if (pi.status === 'processing') {
      return sendJson(res, 200, {
        status: 'processing',
        booking: await db.booking.findUnique({
          where: { id: paymentRecord.bookingId },
          include: bookingInclude,
        }),
      });
    }

    const reason = pi.last_payment_error?.message || `Stripe status: ${pi.status}`;
    await updatePaymentSafe(db, paymentRecord.id, { status: 'FAILED' }, { failureReason: reason });

    return sendJson(res, 402, { error: reason, status: pi.status });
  }

  if (req.method === 'POST' && action === 'fail') {
    const body = await readJsonBody(req);
    const paymentIntentId =
      typeof body.paymentIntentId === 'string' ? body.paymentIntentId.trim() : '';
    const bookingId = typeof body.bookingId === 'string' ? body.bookingId.trim() : '';
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 300)
        : 'Payment declined or cancelled by guest';

    let paymentRecord = paymentIntentId
      ? await db.payment.findUnique({ where: { providerIntentId: paymentIntentId } })
      : null;

    if (!paymentRecord && bookingId) {
      paymentRecord = await db.payment.findFirst({
        where: { bookingId },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!paymentRecord) {
      return sendJson(res, 200, { ok: true });
    }

    const existingBooking = await db.booking.findUnique({
      where: { id: paymentRecord.bookingId },
      select: { id: true, status: true },
    });

    if (paymentRecord.status !== 'SUCCEEDED') {
      await updatePaymentSafe(db, paymentRecord.id, { status: 'FAILED' }, { failureReason: reason });
    }

    if (existingBooking && existingBooking.status === 'PENDING') {
      await db.booking.update({
        where: { id: existingBooking.id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: reason,
        },
      });
    }

    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

async function handleStripeWebhook(req, res, db) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const rawBody = await readRawBody(req);
  if (stripe.webhookSecret) {
    const sig = req.headers['stripe-signature'];
    if (!verifyStripeWebhookSignature(rawBody, sig, stripe.webhookSecret)) {
      return sendJson(res, 400, { error: 'Invalid Stripe webhook signature' });
    }
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return sendJson(res, 400, { error: 'Invalid webhook payload' });
  }

  const obj = event?.data?.object;
  if (event?.type === 'payment_intent.succeeded' && obj?.id) {
    const paymentRecord = await db.payment.findUnique({
      where: { providerIntentId: obj.id },
    });
    if (paymentRecord) {
      const pi = await stripeRequest(
        'GET',
        `/payment_intents/${encodeURIComponent(obj.id)}?expand[]=latest_charge&expand[]=payment_method`
      ).catch(() => obj);
      await markBookingPaymentSucceeded(db, paymentRecord, pi);
    }
  } else if (event?.type === 'payment_intent.payment_failed' && obj?.id) {
    const paymentRecord = await db.payment.findUnique({
      where: { providerIntentId: obj.id },
    });
    if (paymentRecord && paymentRecord.status !== 'SUCCEEDED') {
      const reason = obj.last_payment_error?.message || 'Stripe payment failed';
      await updatePaymentSafe(db, paymentRecord.id, { status: 'FAILED' }, { failureReason: reason });
      await db.booking.updateMany({
        where: { id: paymentRecord.bookingId, status: 'PENDING' },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: reason },
      });
    }
  } else if (event?.type === 'charge.refunded' && obj?.payment_intent) {
    const paymentRecord = await db.payment.findUnique({
      where: { providerIntentId: obj.payment_intent },
    });
    if (paymentRecord) {
      const refunded = Number(obj.amount_refunded || 0);
      const isFull = refunded >= paymentRecord.amountPence;
      await db.payment.update({
        where: { id: paymentRecord.id },
        data: {
          refundedAmountPence: refunded,
          status: isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        },
      });
      if (isFull) {
        await db.booking.update({
          where: { id: paymentRecord.bookingId },
          data: { status: 'REFUNDED', cancelledAt: new Date() },
        });
      }
    }
  }

  return sendJson(res, 200, { received: true });
}

module.exports = {
  handleGuestStripePayments,
  handleStripeWebhook,
};
