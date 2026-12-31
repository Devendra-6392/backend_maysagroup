const crypto = require('node:crypto');
const { stripe } = require('../config/config');
const { sendJson, readJsonBody } = require('../config/http');
const { getAuthenticatedGuest } = require('./guestAuth');
const {
  validateAndPrepareBookingDraft,
  generateBookingCode,
  parseUtcDate,
  bookingInclude,
} = require('./bookings');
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

async function createBookingWithPaymentSafe(tx, bookingData, corePaymentData, extendedPaymentData = {}) {
  try {
    return await tx.booking.create({
      data: {
        ...bookingData,
        payments: {
          create: { ...corePaymentData, ...extendedPaymentData },
        },
      },
      include: bookingInclude,
    });
  } catch (err) {
    if (String(err?.message || '').includes('Unknown argument')) {
      return await tx.booking.create({
        data: {
          ...bookingData,
          payments: {
            create: corePaymentData,
          },
        },
        include: bookingInclude,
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
      await tx.promoCode.updateMany({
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

async function finalizeSucceededStripePayment(db, pi, fallbackBookingCode = '') {
  // 1. Check if Payment record already exists for this PaymentIntent (idempotent / legacy PENDING)
  const existingPayment = await db.payment.findUnique({
    where: { providerIntentId: pi.id },
  });
  if (existingPayment) {
    if (existingPayment.status === 'SUCCEEDED') {
      const existingBooking = await db.booking.findUnique({
        where: { id: existingPayment.bookingId },
        include: bookingInclude,
      });
      if (existingBooking) {
        return { updatedBooking: existingBooking, updatedPayment: existingPayment };
      }
    }
    return markBookingPaymentSucceeded(db, existingPayment, pi);
  }

  const piMeta = pi.metadata || {};
  const targetCode = String(piMeta.bookingCode || fallbackBookingCode || '').trim().toUpperCase();

  // 2. Fallback for legacy pre-created bookings (where booking row existed before payment)
  if (piMeta.bookingId || (targetCode && !piMeta.propertyId)) {
    const legacyBooking = piMeta.bookingId
      ? await db.booking.findUnique({
          where: { id: piMeta.bookingId },
          include: { payments: { orderBy: { createdAt: 'desc' }, take: 1 } },
        })
      : await db.booking.findUnique({
          where: { bookingCode: targetCode },
          include: { payments: { orderBy: { createdAt: 'desc' }, take: 1 } },
        });
    const legacyPayment = legacyBooking?.payments?.[0];
    if (legacyPayment) {
      return markBookingPaymentSucceeded(db, legacyPayment, pi);
    }
  }

  // 3. Pay-first flow: create CONFIRMED Booking + SUCCEEDED Payment only after Stripe succeeded
  const propertyId = String(piMeta.propertyId || '').trim();
  const checkIn = parseUtcDate(piMeta.checkIn);
  const checkOut = parseUtcDate(piMeta.checkOut);
  const guestName = String(piMeta.guestName || '').trim() || 'Guest';
  const guestEmail = String(piMeta.guestEmail || pi.receipt_email || '').trim().toLowerCase();
  if (!propertyId || !checkIn || !checkOut || !guestEmail) {
    const err = new Error('Booking metadata missing on Stripe payment');
    err.statusCode = 400;
    throw err;
  }

  const chargeMeta = extractChargeMetadata(pi);
  const nights = Math.max(1, Number(piMeta.nights) || Math.round((checkOut - checkIn) / (1000 * 60 * 60 * 24)));
  const totalPence = Math.max(0, Number(piMeta.totalPence) || Number(pi.amount_received || pi.amount || 0));
  const subtotalPence = Math.max(0, Number(piMeta.subtotalPence) || totalPence);
  const nightlyRatePence = Math.max(0, Number(piMeta.nightlyRatePence) || Math.round(subtotalPence / nights));
  const cleaningFeePence = Math.max(0, Number(piMeta.cleaningFeePence) || 0);
  const discountPence = Math.max(0, Number(piMeta.discountPence) || 0);
  const taxPence = Math.max(0, Number(piMeta.taxPence) || 0);
  const adults = Math.max(1, Number(piMeta.adults) || 1);
  const children = Math.max(0, Number(piMeta.children) || 0);
  const infants = Math.max(0, Number(piMeta.infants) || 0);
  const currency = String(piMeta.currency || pi.currency || 'GBP').toUpperCase().slice(0, 3);
  const guestPhone = String(piMeta.guestPhone || '').trim() || null;
  const specialRequests = String(piMeta.specialRequests || '').trim() || null;
  const promoCodeId = String(piMeta.promoCodeId || '').trim() || null;
  const metaGuestUserId = String(piMeta.guestUserId || '').trim() || null;

  const result = await db.$transaction(async tx => {
    const dupPayment = await tx.payment.findUnique({
      where: { providerIntentId: pi.id },
    });
    if (dupPayment) {
      const existingBooking = await tx.booking.findUnique({
        where: { id: dupPayment.bookingId },
        include: bookingInclude,
      });
      if (existingBooking) {
        return { updatedBooking: existingBooking, updatedPayment: dupPayment, alreadyCreated: true };
      }
    }

    const overlap = await tx.booking.findFirst({
      where: {
        propertyId,
        status: { in: ['CONFIRMED', 'CHECKED_IN'] },
        checkIn: { lt: checkOut },
        checkOut: { gt: checkIn },
      },
      select: { id: true, bookingCode: true },
    });
    if (overlap) {
      const err = new Error(`Property was just booked for these dates (${overlap.bookingCode}). Please contact support for refund.`);
      err.statusCode = 409;
      throw err;
    }

    let resolvedGuestUserId = null;
    if (metaGuestUserId) {
      const g = await tx.guestUser.findUnique({ where: { id: metaGuestUserId }, select: { id: true } });
      if (g) resolvedGuestUserId = g.id;
    } else if (guestEmail) {
      const g = await tx.guestUser.findUnique({ where: { email: guestEmail }, select: { id: true } });
      if (g) resolvedGuestUserId = g.id;
    }

    let resolvedPromoId = null;
    if (promoCodeId) {
      const updatedPromo = await tx.promoCode.updateMany({
        where: { id: promoCodeId },
        data: { usedCount: { increment: 1 } },
      });
      if (updatedPromo.count > 0) {
        resolvedPromoId = promoCodeId;
      }
    }

    let bookingCode = targetCode || generateBookingCode();
    const existingCode = await tx.booking.findUnique({
      where: { bookingCode },
      select: { id: true },
    });
    if (existingCode) {
      bookingCode = generateBookingCode();
    }

    const paidAt = pi.created ? new Date(pi.created * 1000) : new Date();
    const createdBooking = await createBookingWithPaymentSafe(
      tx,
      {
        bookingCode,
        propertyId,
        guestUserId: resolvedGuestUserId,
        promoCodeId: resolvedPromoId,
        guestName,
        guestEmail,
        guestPhone,
        checkIn,
        checkOut,
        nights,
        adults,
        children,
        infants,
        nightlyRatePence,
        subtotalPence,
        cleaningFeePence,
        discountPence,
        taxPence,
        totalPence,
        currency,
        status: 'CONFIRMED',
        specialRequests,
      },
      {
        provider: 'STRIPE',
        providerIntentId: pi.id,
        amountPence: totalPence,
        currency,
        status: 'SUCCEEDED',
        paidAt,
      },
      {
        paymentMethodType: chargeMeta.paymentMethodType,
        cardBrand: chargeMeta.cardBrand,
        cardLast4: chargeMeta.cardLast4,
        receiptUrl: chargeMeta.receiptUrl,
        failureReason: null,
      }
    );

    return {
      updatedBooking: createdBooking,
      updatedPayment: createdBooking.payments?.[0] || null,
      alreadyCreated: false,
    };
  });

  if (!result.alreadyCreated && result.updatedBooking) {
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

    const prepared = await validateAndPrepareBookingDraft(db, body, {
      isPublicGuest: true,
      authGuest,
    });
    if (prepared.error) {
      return sendJson(res, prepared.status, { error: prepared.error });
    }

    const { draft } = prepared;

    // Stripe requires at least 30 pence for GBP; if zero total, confirm directly
    if (draft.totalPence <= 0) {
      const confirmed = await db.$transaction(async tx => {
        if (draft.promoCodeId) {
          await tx.promoCode.updateMany({
            where: { id: draft.promoCodeId },
            data: { usedCount: { increment: 1 } },
          });
        }
        return createBookingWithPaymentSafe(
          tx,
          {
            bookingCode: draft.bookingCode,
            propertyId: draft.propertyId,
            guestUserId: draft.guestUserId,
            promoCodeId: draft.promoCodeId,
            guestName: draft.guestName,
            guestEmail: draft.guestEmail,
            guestPhone: draft.guestPhone,
            checkIn: draft.checkIn,
            checkOut: draft.checkOut,
            nights: draft.nights,
            adults: draft.adults,
            children: draft.children,
            infants: draft.infants,
            nightlyRatePence: draft.nightlyRatePence,
            subtotalPence: draft.subtotalPence,
            cleaningFeePence: draft.cleaningFeePence,
            discountPence: draft.discountPence,
            taxPence: draft.taxPence,
            totalPence: 0,
            currency: draft.currency,
            status: 'CONFIRMED',
            specialRequests: draft.specialRequests,
          },
          {
            provider: 'STRIPE',
            amountPence: 0,
            currency: draft.currency,
            status: 'SUCCEEDED',
            paidAt: new Date(),
          },
          { paymentMethodType: 'promo' }
        );
      });
      return sendJson(res, 201, {
        freeBooking: true,
        booking: confirmed,
      });
    }

    try {
      const pi = await stripeRequest('POST', '/payment_intents', {
        amount: draft.totalPence,
        currency: (draft.currency || 'GBP').toLowerCase(),
        'automatic_payment_methods[enabled]': 'true',
        receipt_email: draft.guestEmail,
        description: `Maysa Property stay ${draft.bookingCode} (${draft.property?.shortTitle || 'London Residence'})`,
        'metadata[bookingCode]': draft.bookingCode,
        'metadata[propertyId]': draft.propertyId,
        'metadata[propertySlug]': draft.property?.slug || '',
        'metadata[guestUserId]': draft.guestUserId || '',
        'metadata[promoCodeId]': draft.promoCodeId || '',
        'metadata[guestName]': draft.guestName.slice(0, 200),
        'metadata[guestEmail]': draft.guestEmail.slice(0, 200),
        'metadata[guestPhone]': (draft.guestPhone || '').slice(0, 60),
        'metadata[checkIn]': draft.checkInIso,
        'metadata[checkOut]': draft.checkOutIso,
        'metadata[nights]': String(draft.nights),
        'metadata[adults]': String(draft.adults),
        'metadata[children]': String(draft.children),
        'metadata[infants]': String(draft.infants),
        'metadata[nightlyRatePence]': String(draft.nightlyRatePence),
        'metadata[subtotalPence]': String(draft.subtotalPence),
        'metadata[cleaningFeePence]': String(draft.cleaningFeePence),
        'metadata[discountPence]': String(draft.discountPence),
        'metadata[taxPence]': String(draft.taxPence),
        'metadata[totalPence]': String(draft.totalPence),
        'metadata[currency]': draft.currency,
        'metadata[specialRequests]': (draft.specialRequests || '').slice(0, 450),
      });

      return sendJson(res, 201, {
        clientSecret: pi.client_secret,
        paymentIntentId: pi.id,
        bookingCode: draft.bookingCode,
        totalPence: draft.totalPence,
      });
    } catch (err) {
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

    let intentId = paymentIntentId;
    let legacyPaymentRecord = null;
    if (!intentId && bookingCode) {
      const bk = await db.booking.findUnique({
        where: { bookingCode },
        include: { payments: { orderBy: { createdAt: 'desc' }, take: 1 } },
      });
      legacyPaymentRecord = bk?.payments?.[0] || null;
      intentId = legacyPaymentRecord?.providerIntentId || '';
    }

    if (!intentId) {
      return sendJson(res, 400, { error: 'Stripe paymentIntentId is required to confirm booking' });
    }

    const pi = await stripeRequest(
      'GET',
      `/payment_intents/${encodeURIComponent(intentId)}?expand[]=latest_charge&expand[]=payment_method`
    );

    if (pi.status === 'succeeded') {
      const { updatedBooking, updatedPayment } = await finalizeSucceededStripePayment(
        db,
        pi,
        bookingCode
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
        booking: null,
      });
    }

    const reason = pi.last_payment_error?.message || `Payment not completed (Stripe status: ${pi.status})`;
    if (legacyPaymentRecord && legacyPaymentRecord.status !== 'SUCCEEDED') {
      await updatePaymentSafe(db, legacyPaymentRecord.id, { status: 'FAILED' }, { failureReason: reason });
    }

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
    const pi = await stripeRequest(
      'GET',
      `/payment_intents/${encodeURIComponent(obj.id)}?expand[]=latest_charge&expand[]=payment_method`
    ).catch(() => obj);
    await finalizeSucceededStripePayment(db, pi);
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
