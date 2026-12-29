const required = ['MONGODB_URI', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'];

function readEnv() {
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length && process.env.NODE_ENV !== 'test') {
    console.warn(`[env] missing required vars: ${missing.join(', ')} — copy .env.example to .env`);
  }

  const env = {
    NODE_ENV: process.env.NODE_ENV || 'development',
    PORT: parseInt(process.env.PORT || '3000', 10),
    API_BASE_URL: process.env.API_BASE_URL || 'http://localhost:3000',

    MONGODB_URI: process.env.MONGODB_URI || '',
    MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'ping',

    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || '',
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || '',

    OTP_DEBUG: process.env.OTP_DEBUG === 'true',
    OTP_LENGTH: parseInt(process.env.OTP_LENGTH || '6', 10),
    OTP_TTL_SECONDS: parseInt(process.env.OTP_TTL_SECONDS || '300', 10),
    OTP_MAX_ATTEMPTS: parseInt(process.env.OTP_MAX_ATTEMPTS || '5', 10),
    OTP_REQUEST_COOLDOWN_SECONDS: parseInt(process.env.OTP_REQUEST_COOLDOWN_SECONDS || '30', 10),

    SMS_PROVIDER: process.env.SMS_PROVIDER || 'renflair',
    RENFLAIR_API_KEY: process.env.RENFLAIR_API_KEY || '',

    CORS_ALLOWED_ORIGINS: (process.env.CORS_ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),

    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID || '',
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET || '',
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET || '',

    ADMIN_PHONE: process.env.ADMIN_PHONE || '+919090909090',
    ADMIN_OTP: process.env.ADMIN_OTP || '123456',

    // Store-review demo account. Skips SMS with a fixed code, like the admin
    // bypass, but grants NO admin privileges — it is an ordinary user.
    // Intentionally no default: leaving DEMO_PHONE unset disables it entirely.
    DEMO_PHONE: process.env.DEMO_PHONE || '',
    DEMO_OTP: process.env.DEMO_OTP || '',

    // --- SMEPay (smepay.io) ---
    // PAYMENT_GATEWAY selects which gateway new orders use: 'smepay' | 'razorpay'.
    // SMEPay is the default because it is the only approved merchant account.
    // The Razorpay path is still wired up but its account is NOT approved and
    // the configured keys are test keys, so selecting it will not take money.
    PAYMENT_GATEWAY: process.env.PAYMENT_GATEWAY || 'smepay',
    SMEPAY_CLIENT_ID: process.env.SMEPAY_CLIENT_ID || '',
    SMEPAY_CLIENT_SECRET: process.env.SMEPAY_CLIENT_SECRET || '',
    SMEPAY_ENV: process.env.SMEPAY_ENV === 'live' ? 'live' : 'test',

    R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID || '',
    R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID || '',
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY || '',
    R2_BUCKET: process.env.R2_BUCKET || '',
    R2_PUBLIC_URL: (process.env.R2_PUBLIC_URL || '').replace(/\/$/, ''),
  };

  env.isProd = env.NODE_ENV === 'production';
  env.isDev = env.NODE_ENV === 'development';
  env.isTest = env.NODE_ENV === 'test';
  return env;
}

module.exports = readEnv();
