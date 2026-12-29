// SMEPay (smepay.io) — UPI payment gateway.
//
// Flow: createOrder() -> we hand the app SMEPay's hosted payment_url -> the
// customer pays -> SMEPay POSTs the per-order callback_url -> we confirm with
// their status API and mark the Payment paid.
//
// SECURITY NOTE: SMEPay's webhook carries NO signature — their docs specify no
// header, algorithm or shared secret. The callback body is therefore treated as
// an untrusted hint that *something* changed, never as proof of payment. Every
// callback is confirmed by calling fetchStatus() server-side before any money
// state moves. Do not "optimise" that round trip away: without it, anyone who
// learns the callback URL can grant themselves a paid plan.

const { SMEPay, SMEPayError } = require('smepay-node');

const env = require('../config/env');
const Payment = require('../models/Payment');

// Statuses SMEPay reports. Only these two mean the money arrived; test-mode
// businesses get the TEST_ variants instead of the real ones.
const PAID_STATUSES = new Set(['SUCCESS', 'SETTLED', 'TEST_SUCCESS']);
const FAILED_STATUSES = new Set(['FAILED', 'EXPIRED', 'TEST_FAILED']);

let _client = null;
function getClient() {
  if (!_client) {
    if (!env.SMEPAY_CLIENT_ID || !env.SMEPAY_CLIENT_SECRET) {
      throw Object.assign(new Error('SMEPay credentials not configured'), {
        status: 500, expose: true, code: 'smepay_not_configured',
      });
    }
    _client = new SMEPay({
      clientId: env.SMEPAY_CLIENT_ID,
      clientSecret: env.SMEPAY_CLIENT_SECRET,
      environment: env.SMEPAY_ENV, // 'test' | 'live'
    });
  }
  return _client;
}

/** paise -> the rupee string SMEPay expects, e.g. 24900 -> "249.00" */
function toRupeeString(amountMinor) {
  return (amountMinor / 100).toFixed(2);
}

/** SMEPay wants a bare 10-digit Indian mobile; we store E.164. */
function bareMobile(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function wrap(err, fallback) {
  if (err instanceof SMEPayError) {
    // err.raw is already redacted of client_secret / access_token by the SDK.
    return Object.assign(new Error(err.message || fallback), {
      status: err.statusCode && err.statusCode < 500 ? 400 : 502,
      code: `smepay_${err.code}`,
      expose: true,
    });
  }
  return err;
}

/**
 * Creates a Payment row and a matching SMEPay order.
 * Returns the hosted checkout URL — the app opens it in the browser, exactly
 * as it does today for Razorpay, so no app change is needed.
 */
async function createOrder({
  userId, adId = null, amountMinor, purpose = 'ad', planId = null, customer = {},
}) {
  // Our Payment _id is the idempotency key SMEPay dedupes on (duplicate_order_id),
  // so it is created first and its id becomes their order_id.
  const payment = await Payment.create({
    userId,
    adId: adId || null,
    purpose,
    planId: planId || null,
    gateway: 'smepay',
    amountMinor,
    currency: 'INR',
    status: 'created',
  });

  const refId = String(payment._id);
  const mobile = bareMobile(customer.phone);

  try {
    const order = await getClient().payment.create({
      amount: toRupeeString(amountMinor),
      order_id: refId,
      callback_url: `${env.API_BASE_URL}/smepay/webhook`,
      customer_details: {
        name: customer.name || 'Ping user',
        ...(customer.email ? { email: customer.email } : {}),
        ...(mobile ? { mobile } : {}),
      },
    });

    payment.gatewayOrderId = order.order_slug || order.order_id || refId;
    payment.rawCreate = order;
    await payment.save();

    if (!order.payment_url) {
      throw Object.assign(new Error('SMEPay did not return a checkout URL'), {
        status: 502, code: 'smepay_no_checkout_url', expose: true,
      });
    }

    return { payment, checkoutUrl: order.payment_url };
  } catch (err) {
    // Leave no orphan 'created' row pointing at an order that never existed.
    payment.status = 'failed';
    await payment.save().catch(() => {});
    throw wrap(err, 'Could not start the payment');
  }
}

/** Authoritative check against SMEPay. This is what we trust, not the webhook body. */
async function fetchStatus(refId) {
  try {
    return await getClient().payment.getStatus({ external_reference_id: String(refId) });
  } catch (err) {
    throw wrap(err, 'Could not check payment status');
  }
}

/**
 * Confirms a payment with SMEPay and, if it really is paid, marks the Payment
 * row accordingly. Idempotent: an already-paid row is returned untouched.
 *
 * @returns {Promise<{payment: object|null, paid: boolean, status: string|null}>}
 */
async function confirmPayment(refId) {
  const payment = await Payment.findById(refId).catch(() => null);
  if (!payment) return { payment: null, paid: false, status: null };
  if (payment.status === 'paid') return { payment, paid: true, status: 'SUCCESS' };
  if (payment.status === 'refunded') return { payment, paid: false, status: 'REFUNDED' };

  const result = await fetchStatus(refId);
  const status = result?.payment_status ?? null;

  payment.rawWebhooks.push({ event: 'status_check', data: result, at: new Date() });

  if (PAID_STATUSES.has(status)) {
    payment.status = 'paid';
    payment.method = 'upi';
    if (result.utr) payment.gatewayPaymentId = String(result.utr);
    await payment.save();
    return { payment, paid: true, status };
  }

  if (FAILED_STATUSES.has(status)) {
    payment.status = 'failed';
    await payment.save();
    return { payment, paid: false, status };
  }

  // CREATED / INITIATED / PENDING / REFUND_PENDING — still in flight.
  await payment.save();
  return { payment, paid: false, status };
}

module.exports = {
  createOrder,
  fetchStatus,
  confirmPayment,
  PAID_STATUSES,
  FAILED_STATUSES,
};
