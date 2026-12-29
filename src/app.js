const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const env = require('./config/env');
const v1Routes = require('./routes/v1');
const adminRoutes = require('./routes/admin');
const sanitize = require('./middleware/sanitize');
const errorHandler = require('./middleware/errorHandler');
const { notFoundHandler } = require('./middleware/errorHandler');
const paymentService = require('./services/paymentService');
const Payment = require('./models/Payment');
const Ad = require('./models/Ad');
const { AD_TIER_SPECS } = require('./utils/enums');
const subscriptionService = require('./services/subscriptionService');
const smepayService = require('./services/smepayService');
const couponService = require('./services/couponService');

/**
 * Gives the user what a paid Payment row entitles them to.
 *
 * Shared by every gateway's webhook so a plan bought through SMEPay and one
 * bought through Razorpay are granted identically. Idempotent: activating an
 * already-active plan extends it from its own expiry, and an ad already live
 * is left alone, so a webhook retry cannot double-grant.
 */
async function grantPaidEntitlement(payment) {
  // Claim the grant atomically. Both gateways retry webhooks, and a second
  // activateSubscription() would extend the expiry again from its own end date
  // — free subscription time for anyone who can make us 5xx. findOneAndUpdate
  // on grantedAt:null means exactly one caller ever wins, even concurrently.
  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, grantedAt: null },
    { $set: { grantedAt: new Date() } },
    { new: true },
  );
  if (!claimed) return; // already granted by an earlier delivery

  if (payment.purpose === 'subscription' && payment.planId) {
    await subscriptionService.activateSubscription(payment.userId, payment.planId);
    await couponService.redeemForPayment(payment);
    return;
  }

  const ad = await Ad.findOne({ paymentId: payment._id, status: { $ne: 'live' } });
  if (!ad) return;
  const now = new Date();
  ad.status = 'live';
  ad.startsAt = now;
  ad.expiresAt = new Date(now.getTime() + AD_TIER_SPECS[ad.tier].durationHours * 3_600_000);
  await ad.save();
}

function buildApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(
    cors({
      origin: true,
      credentials: true,
    }),
  );

  if (!env.isTest) app.use(morgan(env.isProd ? 'combined' : 'dev'));

  // ── Razorpay webhook (raw body — must come before express.json) ─────────────
  app.post(
    '/razorpay/webhook',
    express.raw({ type: 'application/json' }),
    async (req, res) => {
      try {
        const sig = req.headers['x-razorpay-signature'] || '';
        const payment = await paymentService.handleWebhookCapture(req.body, sig);
        if (payment) await grantPaidEntitlement(payment);
        res.json({ ok: true });
      } catch (err) {
        console.error('[webhook]', err.message);
        res.status(err.status || 400).json({ ok: false, error: err.message });
      }
    },
  );

  // ── SMEPay webhook ──────────────────────────────────────────────────────────
  // SMEPay signs nothing, so the body is only a hint that something changed.
  // confirmPayment() re-checks with their status API before anything is granted.
  // Needs express.json, so it is mounted after it — see further down.

  // ── Hosted SMEPay checkout page ─────────────────────────────────────────────
  // SMEPay's own link.smepay.in page has no way to send the customer back to
  // the app — their create API has no return/redirect field. Their checkout
  // widget does expose onSuccess/onFailure, so we host the widget ourselves and
  // deep-link back into the app from those callbacks. The app needs no change
  // for this: it already opens whatever checkoutUrl the order response carries.
  app.get('/smepay/pay', (req, res) => {
    const slug = String(req.query.slug || '');
    // Keep it strict — the slug is interpolated into a script, and this is the
    // only thing standing between a query string and script injection.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(slug)) {
      return res.status(400).type('text/plain').send('Invalid or missing slug');
    }

    // Matches android.package in the app's app.json. Used to build the
    // intent:// URL, which is the only reliable way back from Chrome.
    const ANDROID_PACKAGE = 'com.ping.now.app';

    // Never reflect caller-supplied text into the page; pick from a fixed map.
    // Paths only — the page builds the scheme/intent URL per platform.
    const RETURNS = { subscription: 'subscription', ad: 'ads' };
    const purpose = RETURNS[req.query.purpose] ? req.query.purpose : 'subscription';
    const returnPath = RETURNS[purpose];

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Complete your payment</title>
  <script src="https://typof.co/smepay/checkout-v2.js"></script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#080815;
      color:#F1F0FF;min-height:100vh;display:flex;flex-direction:column;align-items:center;
      justify-content:center;padding:24px;gap:18px;text-align:center}
    .logo{font-size:30px;font-weight:800;letter-spacing:-1px}
    .logo span{color:#A78BFA}
    .msg{font-size:15px;color:#9490C0;line-height:1.5;max-width:320px}
    button,.btn{margin-top:6px;height:50px;padding:0 28px;background:#7C3AED;color:#fff;border:none;
      border-radius:12px;font-size:16px;font-weight:700;cursor:pointer;display:inline-flex;
      align-items:center;justify-content:center;text-decoration:none}
    .err{color:#EF4444;font-size:14px}
  </style>
</head>
<body>
  <div class="logo">ping<span>.</span></div>
  <div class="msg" id="msg">Opening secure UPI checkout…</div>
  <a id="openApp" style="display:none" class="btn">Open Ping</a>
  <button id="retry" style="display:none" onclick="launch()">Try again</button>
  <script>
    var SLUG = ${JSON.stringify(slug)};
    var RETURN_PATH = ${JSON.stringify(returnPath)};
    var ANDROID_PKG = ${JSON.stringify(ANDROID_PACKAGE)};
    var msg = document.getElementById('msg');
    var retry = document.getElementById('retry');
    var openBtn = document.getElementById('openApp');

    // Android Chrome refuses to follow a custom scheme from script without a
    // user gesture, which is why the automatic return was being swallowed.
    // intent:// is the documented way in and carries the package explicitly.
    function appUrl(paid) {
      var q = paid ? '?paid=1' : '?paid=0';
      if (/Android/i.test(navigator.userAgent)) {
        return 'intent://' + RETURN_PATH + q +
               '#Intent;scheme=ping;package=' + ANDROID_PKG + ';end';
      }
      return 'ping://' + RETURN_PATH + q;
    }

    function back(paid, text) {
      var url = appUrl(paid);
      msg.textContent = text;
      retry.style.display = 'none';
      // Always surface the button: a tap is a real gesture, so it works even
      // where the automatic hop is blocked. This is the guaranteed path back.
      openBtn.href = url;
      openBtn.style.display = 'inline-block';
      // Best effort automatic return; harmless if the browser ignores it.
      setTimeout(function () { window.location.href = url; }, 400);
    }

    // Belt and braces. The widget's onSuccess can be missed: on mobile this tab
    // is backgrounded while the user is inside GPay/PhonePe, and a suspended
    // page may never receive that postMessage. Poll the server too, so the
    // return to the app happens whichever signal arrives first.
    var done = false;
    function finish(paid, text) { if (!done) { done = true; back(paid, text); } }

    var polls = 0;
    function poll() {
      if (done || polls++ > 150) return;            // ~10 min ceiling
      fetch('/smepay/status?slug=' + encodeURIComponent(SLUG))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.paid) finish(true, 'Payment successful!');
          else setTimeout(poll, 4000);
        })
        .catch(function () { setTimeout(poll, 4000); });
    }
    // Check immediately whenever the tab regains focus — that is the moment the
    // user comes back from their UPI app, and the usual point payment completed.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !done) poll();
    });

    function launch() {
      retry.style.display = 'none';
      if (!window.smepayCheckout) {
        msg.innerHTML = '<span class="err">Could not load the payment widget.</span>';
        retry.style.display = 'inline-block';
        return;
      }
      msg.textContent = 'Complete the payment in the window above.';
      window.smepayCheckout({
        slug: SLUG,
        onSuccess: function () { finish(true, 'Payment successful!'); },
        onFailure: function () {
          if (done) return;
          msg.innerHTML = '<span class="err">Payment was not completed.</span>';
          retry.style.display = 'inline-block';
          // Keep polling anyway — "closed" often just means they switched to a
          // UPI app, and the payment may still land.
          openBtn.href = appUrl(false);
          openBtn.style.display = 'inline-block';
          setTimeout(poll, 3000);
        },
      });
      setTimeout(poll, 5000);
    }
    window.addEventListener('load', function () { setTimeout(launch, 300); });
  </script>
</body>
</html>`);
  });

  // Lets the hosted checkout page above poll for completion itself, instead of
  // relying only on the widget's onSuccess message. On mobile the browser tab
  // is backgrounded while the user is inside their UPI app, and a suspended
  // page can miss that postMessage entirely — leaving someone who has paid
  // staring at a browser. Polling means the return fires either way.
  app.get('/smepay/status', async (req, res) => {
    const slug = String(req.query.slug || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(slug)) {
      return res.status(400).json({ ok: false, paid: false });
    }
    try {
      const payment = await Payment.findOne({ gateway: 'smepay', gatewayOrderId: slug })
        .select('_id')
        .lean();
      if (!payment) return res.json({ ok: true, paid: false });

      const { payment: fresh, paid } = await smepayService.confirmPayment(payment._id);
      if (paid && fresh) await grantPaidEntitlement(fresh);
      return res.json({ ok: true, paid });
    } catch {
      // Never surface gateway trouble here — the page just keeps polling.
      return res.json({ ok: true, paid: false });
    }
  });

  // ── Hosted Razorpay checkout page (opened via expo-web-browser) ─────────────
  app.get('/pay', (req, res) => {
    const { orderId, amount, keyId, adId, name, purpose } = req.query;
    if (!orderId || !amount || !keyId) {
      return res.status(400).send('Missing required params');
    }
    const amountRupees = (parseInt(amount, 10) / 100).toFixed(2);
    const isSub = purpose === 'subscription';
    const title = isSub
      ? (name ? decodeURIComponent(String(name)) : 'Ping Subscription')
      : `Micro Ad — ${name ? decodeURIComponent(String(name)) : 'Your Business'}`;
    const sub = isSub ? 'Unlock Pro or Premium on Ping' : 'Hyperlocal ad on the Ping map';
    const desc = isSub
      ? (name ? decodeURIComponent(String(name)) : 'Subscription')
      : `Micro Ad — ${name ? decodeURIComponent(String(name)) : 'Ad'}`;
    res.setHeader('Content-Type', 'text/html');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${isSub ? 'Ping Subscription' : 'Pay for Ping Ad'}</title>
  <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #080815;
      color: #F1F0FF;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
      gap: 24px;
    }
    .card {
      background: #11112A;
      border: 1px solid rgba(167,139,250,0.2);
      border-radius: 20px;
      padding: 32px 28px;
      width: 100%;
      max-width: 380px;
      text-align: center;
    }
    .logo { font-size: 28px; font-weight: 800; color: #A78BFA; margin-bottom: 8px; }
    .title { font-size: 18px; font-weight: 700; margin-bottom: 4px; }
    .sub { font-size: 14px; color: #9490C0; margin-bottom: 28px; }
    .amount { font-size: 36px; font-weight: 800; color: #F1F0FF; margin-bottom: 28px; }
    .amount span { font-size: 20px; vertical-align: super; }
    button {
      width: 100%;
      height: 52px;
      background: #7C3AED;
      color: #FFF;
      border: none;
      border-radius: 12px;
      font-size: 16px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 4px 20px rgba(124,58,237,0.5);
    }
    button:active { opacity: 0.85; }
    button:disabled { opacity: 0.5; cursor: default; }
    #msg { font-size: 15px; color: #9490C0; min-height: 24px; margin-top: 8px; }
    .success { color: #22C55E; font-size: 20px; font-weight: 700; }
    .err { color: #EF4444; font-size: 15px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">Ping</div>
    <div class="title">${title}</div>
    <div class="sub">${sub}</div>
    <div class="amount"><span>₹</span>${amountRupees}</div>
    <button id="payBtn" onclick="startPayment()">Pay ₹${amountRupees}</button>
    <div id="msg"></div>
  </div>
  <script>
    function startPayment() {
      var btn = document.getElementById('payBtn');
      var msg = document.getElementById('msg');
      btn.disabled = true;
      msg.textContent = 'Opening payment...';

      var options = {
        key: '${keyId}',
        amount: '${amount}',
        currency: 'INR',
        order_id: '${orderId}',
        name: 'Ping',
        description: '${desc.replace(/'/g, "\\'")}',
        theme: { color: '#7C3AED' },
        modal: { backdropclose: false },
        handler: function(response) {
          msg.innerHTML = '<span class="success">Payment successful!</span><br><small style="color:#9490C0">Taking you back to Ping…</small>';
          btn.style.display = 'none';
          // Hand control back to the app; it re-checks the subscription on return.
          setTimeout(function () { window.location.href = 'ping://subscription?paid=1'; }, 900);
        },
        prefill: {},
      };
      var rzp = new Razorpay(options);
      rzp.on('payment.failed', function(r) {
        msg.innerHTML = '<span class="err">Payment failed: ' + (r.error.description || 'Please try again.') + '</span>';
        btn.disabled = false;
      });
      rzp.open();
      msg.textContent = '';
    }
    window.onload = function() { setTimeout(startPayment, 500); };
  </script>
</body>
</html>`);
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(sanitize);

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'ping-api', env: env.NODE_ENV });
  });

  // ── SMEPay webhook ──────────────────────────────────────────────────────────
  // Fires on final statuses only (SUCCESS / FAILED / REFUNDED). The body is NOT
  // signed, so it is never trusted: we take only ref_id from it and confirm the
  // real status with SMEPay before granting anything.
  //
  // Always answers 200 once the callback is understood. SMEPay retries on 5xx
  // (1m, 5m, 25m, 2h, 12h) and gives up on 4xx, so a transient failure on our
  // side must return 5xx to earn a retry, while an unknown order must not.
  app.post('/smepay/webhook', async (req, res) => {
    const refId = req.body?.ref_id;
    if (!refId) return res.status(400).json({ ok: false, error: 'missing ref_id' });

    try {
      const { payment, paid } = await smepayService.confirmPayment(refId);
      if (!payment) {
        // Unknown order — retrying will never help.
        console.warn('[smepay] callback for unknown ref_id', refId);
        return res.json({ ok: true, ignored: true });
      }

      if (paid) await grantPaidEntitlement(payment);
      return res.json({ ok: true });
    } catch (err) {
      // Our problem (SMEPay unreachable, DB down) — ask for the retry.
      console.error('[smepay] callback failed', refId, err.message);
      return res.status(502).json({ ok: false, error: 'confirmation failed' });
    }
  });

  app.use('/api/v1', v1Routes);
  app.use('/api/admin/v1', adminRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = buildApp;
