// SMEPay (smepay.io) — UPI payment gateway, Wizard Checkout integration.
//
// Flow: createOrder() -> we hand the app SMEPay's hosted payment_url -> the
// customer pays -> SMEPay POSTs our callback_url -> we validate server-side
// and mark the Payment paid.
//
// WHY WIZARD AND NOT THE SDK
// SMEPay has two API surfaces. The `smepay-node` SDK and the /api/external/*
// endpoints it calls require the caller's public IP to be whitelisted, which
// Render cannot guarantee — its outbound IPs are shared ranges per region.
// The Wizard endpoints (/api/wiz/external/*) are documented as "No IP
// whitelisting required", so we speak them directly. Three endpoints, no
// dependency. Do not "simplify" this back onto the SDK.
//
// SECURITY NOTE: the callback carries no signature — SMEPay documents no
// header, algorithm or shared secret for it. The body is therefore an
// untrusted hint that something changed, never proof of payment. Every
// callback is confirmed with order/validate before anything is granted, as
// their docs instruct: "Call this from your backend after receiving webhook
// to verify payment before fulfilling order."

const env = require('../config/env');
const Payment = require('../models/Payment');

const BASE_URLS = {
  test: 'https://staging.smepay.in',
  live: 'https://extranet.smepay.in',
};

const AUTH_PATH = '/api/wiz/external/auth';
const CREATE_PATH = '/api/wiz/external/order/create';
const VALIDATE_PATH = '/api/wiz/external/order/validate';

const REQUEST_TIMEOUT_MS = 20_000;
// Tokens live 600s; renew a minute early so an in-flight request never
// crosses the expiry boundary.
const TOKEN_REFRESH_MARGIN_MS = 60_000;

// Only these mean the money arrived. Test-mode businesses get the TEST_ forms.
const PAID_STATUSES = new Set(['SUCCESS', 'SETTLED', 'TEST_SUCCESS']);
const FAILED_STATUSES = new Set(['FAILED', 'EXPIRED', 'TEST_FAILED']);

function baseUrl() {
  return BASE_URLS[env.SMEPAY_ENV] || BASE_URLS.test;
}

function assertConfigured() {
  if (!env.SMEPAY_CLIENT_ID || !env.SMEPAY_CLIENT_SECRET) {
    throw Object.assign(new Error('SMEPay credentials not configured'), {
      status: 500, code: 'smepay_not_configured', expose: true,
    });
  }
}

function gatewayError(message, { status = 502, code = 'smepay_error' } = {}) {
  return Object.assign(new Error(message), { status, code, expose: true });
}

async function post(path, body, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await fetch(baseUrl() + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) {
      throw gatewayError(`SMEPay timed out on ${path}`, { code: 'smepay_timeout', status: 504 });
    }
    throw gatewayError(`Could not reach SMEPay (${path})`, { code: 'smepay_unreachable' });
  } finally {
    clearTimeout(timer);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw gatewayError(`SMEPay returned a non-JSON reply (HTTP ${res.status}) for ${path}`, {
      code: 'smepay_invalid_response',
    });
  }

  if (!res.ok) {
    // 4xx is our mistake (bad credentials, duplicate order); 5xx is theirs.
    throw gatewayError(data.message || data.error || `SMEPay error (HTTP ${res.status})`, {
      status: res.status < 500 ? 400 : 502,
      code: `smepay_${data.error || 'api_error'}`,
    });
  }
  return data;
}

// ── Access token ────────────────────────────────────────────────────────────
let _token = null;
let _tokenExpiresAt = 0;
let _pendingAuth = null;

async function getToken() {
  assertConfigured();
  if (_token && Date.now() < _tokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) return _token;

  // Collapse concurrent callers onto one login rather than stampeding.
  if (!_pendingAuth) {
    const startedAt = Date.now();
    _pendingAuth = post(AUTH_PATH, {
      client_id: env.SMEPAY_CLIENT_ID,
      client_secret: env.SMEPAY_CLIENT_SECRET,
    })
      .then((res) => {
        if (!res?.access_token) {
          throw gatewayError('SMEPay auth reply had no access token', {
            code: 'smepay_invalid_response',
          });
        }
        _token = res.access_token;
        _tokenExpiresAt = startedAt + (Number(res.expires_in) || 600) * 1000;
        return _token;
      })
      .finally(() => { _pendingAuth = null; });
  }
  return _pendingAuth;
}

/** Runs a call, retrying once with a fresh token if the current one was rejected. */
async function authed(path, body) {
  const token = await getToken();
  try {
    return await post(path, body, token);
  } catch (err) {
    const stale = err.status === 400 && /token/i.test(err.code || '');
    if (!stale) throw err;
    _token = null;
    _tokenExpiresAt = 0;
    return post(path, body, await getToken());
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** paise -> the rupee string create expects, e.g. 24900 -> "249.00" */
function toRupeeString(amountMinor) {
  return (amountMinor / 100).toFixed(2);
}

/** SMEPay wants a bare 10-digit Indian mobile; we store E.164. */
function bareMobile(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Creates a Payment row and a matching SMEPay order.
 *
 * Returns the hosted checkout URL. The app opens it in the browser exactly as
 * it does for Razorpay, so no client change is needed.
 *
 * NOTE: SMEPay expires both the payment link and the order after 5 minutes.
 * A user who sits on the checkout page longer than that must start again.
 */
async function createOrder({
  userId, adId = null, amountMinor, purpose = 'ad', planId = null, customer = {},
}) {
  // Create the row first: its _id is the unique order_id SMEPay dedupes on.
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

  const mobile = bareMobile(customer.phone);

  try {
    const order = await authed(CREATE_PATH, {
      client_id: env.SMEPAY_CLIENT_ID,
      amount: toRupeeString(amountMinor),
      order_id: String(payment._id),
      callback_url: `${env.API_BASE_URL}/smepay/webhook`,
      customer_details: {
        name: customer.name || 'Ping user',
        ...(customer.email ? { email: customer.email } : {}),
        ...(mobile ? { mobile } : {}),
      },
    });

    if (!order.payment_url || !order.order_slug) {
      throw gatewayError('SMEPay did not return a checkout URL', {
        code: 'smepay_no_checkout_url',
      });
    }

    // order_slug is what validate() needs later — keep it, not their order_id.
    payment.gatewayOrderId = order.order_slug;
    payment.rawCreate = order;
    await payment.save();

    // Hand back OUR page, not SMEPay's link.smepay.in one. Theirs has no way to
    // return the customer to the app — the create API has no redirect field —
    // so the user would be stranded in the browser. Ours hosts the same widget
    // and deep-links back into the app from its onSuccess/onFailure callbacks.
    const checkoutUrl =
      `${env.API_BASE_URL}/smepay/pay?slug=${encodeURIComponent(order.order_slug)}` +
      `&purpose=${purpose === 'ad' ? 'ad' : 'subscription'}`;

    return { payment, checkoutUrl };
  } catch (err) {
    // Leave no orphan 'created' row pointing at an order that never existed.
    payment.status = 'failed';
    await payment.save().catch(() => {});
    throw err;
  }
}

/**
 * Authoritative check with SMEPay. This is what we trust — never the callback
 * body. Validates by slug and amount, as their docs require.
 */
async function validateOrder({ slug, amountMinor }) {
  return authed(VALIDATE_PATH, {
    client_id: env.SMEPAY_CLIENT_ID,
    amount: Number(toRupeeString(amountMinor)),
    slug,
  });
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
  if (!payment.gatewayOrderId) return { payment, paid: false, status: null };

  const result = await validateOrder({
    slug: payment.gatewayOrderId,
    amountMinor: payment.amountMinor,
  });
  const status = result?.payment_status ?? null;

  payment.rawWebhooks.push({ event: 'order_validate', data: result, at: new Date() });

  // payment_status from this authenticated call is the authoritative signal.
  // `valid` is an extra amount check SMEPay includes on some replies — it was
  // absent entirely from a live CREATED response — so honour it only when
  // present. Requiring valid===true would fail closed and strand people who
  // genuinely paid, which is far worse than the alternative here.
  if (PAID_STATUSES.has(status) && result?.valid !== false) {
    payment.status = 'paid';
    payment.method = 'upi';
    await payment.save();
    return { payment, paid: true, status };
  }

  if (FAILED_STATUSES.has(status)) {
    payment.status = 'failed';
    await payment.save();
    return { payment, paid: false, status };
  }

  // CREATED / INITIATED / PENDING — still in flight.
  await payment.save();
  return { payment, paid: false, status };
}

module.exports = {
  createOrder,
  validateOrder,
  confirmPayment,
  PAID_STATUSES,
  FAILED_STATUSES,
};
