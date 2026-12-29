const mongoose = require('mongoose');
const { PAYMENT_STATUS, PAYMENT_GATEWAY } = require('../utils/enums');

const RefundSchema = new mongoose.Schema(
  {
    refundId: { type: String, default: null },
    reason: { type: String, default: null },
    amountMinor: { type: Number, default: 0 },
    processedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminUser', default: null },
    processedAt: { type: Date, default: null },
    notes: { type: String, default: null },
  },
  { _id: false },
);

const PaymentSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    adId: { type: mongoose.Schema.Types.ObjectId, ref: 'Ad', default: null, index: true },
    purpose: { type: String, enum: ['ad', 'subscription'], default: 'ad', index: true },
    planId: { type: String, default: null, index: true },

    gateway: { type: String, enum: PAYMENT_GATEWAY, default: 'razorpay' },
    gatewayOrderId: { type: String, default: null, index: true },
    gatewayPaymentId: { type: String, default: null, index: true },
    gatewaySignature: { type: String, default: null },

    amountMinor: { type: Number, required: true, min: 0 }, // INR paise (after discount)
    currency: { type: String, default: 'INR' },
    method: { type: String, default: null }, // upi, card, netbanking, coupon, mock ...
    couponCode: { type: String, default: null, index: true },
    discountMinor: { type: Number, default: 0 },

    status: { type: String, enum: PAYMENT_STATUS, default: 'created', index: true },
    // Set the moment this payment's entitlement (plan activation / ad go-live)
    // is granted. Gateways retry webhooks — Razorpay on failure, SMEPay for up
    // to 12 hours — and without this a retry activates the plan a second time
    // and extends the expiry for free. Claimed atomically, never by hand.
    grantedAt: { type: Date, default: null },
    refund: { type: RefundSchema, default: null },

    rawCreate: { type: mongoose.Schema.Types.Mixed, default: null },
    rawWebhooks: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: true },
);

PaymentSchema.index({ status: 1, createdAt: -1 });
PaymentSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('Payment', PaymentSchema);
