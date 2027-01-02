import dotenv from 'dotenv';
dotenv.config();

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function bool(name: string, fallback = false): boolean {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return value === 'true';
}

function int(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function strongSecret(value: string | undefined, name: string): string {
  const secret = value ?? required(name);
  if (secret.length < 32 || /change-me|dev-only/i.test(secret)) {
    throw new Error(`${name} must be a strong secret of at least 32 characters`);
  }
  return secret;
}

const productionEnv = process.env.NODE_ENV === 'production';
const paymentProvider = optional('PAYMENT_PROVIDER', 'mock').toLowerCase();
const storageProvider = optional('STORAGE_PROVIDER', 'postgres').toLowerCase();
const captchaProvider = optional('CAPTCHA_PROVIDER', 'none').toLowerCase();
const notificationProvider = optional('NOTIFICATION_PROVIDER', 'log').toLowerCase();
const smsProvider = optional('SMS_PROVIDER', 'log').toLowerCase();

if (productionEnv) {
  if (process.env.DEMO_MODE !== 'false') throw new Error('Production requires DEMO_MODE=false');
  required('DATABASE_URL');
  required('REDIS_URL');
  strongSecret(process.env.JWT_ACCESS_SECRET, 'JWT_ACCESS_SECRET');
  const mfaKey = required('MFA_ENCRYPTION_KEY');
  if (mfaKey.length < 32 || /change-me|dev-only/i.test(mfaKey)) {
    throw new Error('MFA_ENCRYPTION_KEY must be a strong secret of at least 32 characters (or a base64 32-byte key)');
  }
  const web = required('WEB_BASE_URL');
  if (!web.startsWith('https://')) throw new Error('WEB_BASE_URL must use https:// in production');

  if (paymentProvider === 'mock') {
    throw new Error('Production payments require PAYMENT_PROVIDER=razorpay');
  }
  if (paymentProvider !== 'razorpay') {
    throw new Error('PAYMENT_PROVIDER must be razorpay in production');
  }
  required('RAZORPAY_KEY_ID');
  required('RAZORPAY_KEY_SECRET');
  required('RAZORPAY_WEBHOOK_SECRET');

  if (storageProvider !== 's3') {
    throw new Error('Production market media storage requires STORAGE_PROVIDER=s3');
  }
  required('STORAGE_BUCKET');
  required('AWS_REGION');
  required('AWS_ACCESS_KEY_ID');
  required('AWS_SECRET_ACCESS_KEY');

  if (captchaProvider !== 'cloudflare' && captchaProvider !== 'recaptcha') {
    throw new Error('Production requires CAPTCHA_PROVIDER=cloudflare or recaptcha for OTP and registration');
  }
  if (captchaProvider === 'cloudflare') required('TURNSTILE_SECRET_KEY');
  if (captchaProvider === 'recaptcha') required('RECAPTCHA_SECRET_KEY');

  if (smsProvider !== 'twilio') {
    throw new Error('Production phone OTP requires SMS_PROVIDER=twilio');
  }
  required('TWILIO_ACCOUNT_SID');
  required('TWILIO_AUTH_TOKEN');
  required('TWILIO_FROM');

  if (notificationProvider !== 'smtp' && notificationProvider !== 'twilio') {
    throw new Error('Production notifications require NOTIFICATION_PROVIDER=smtp or twilio');
  }
  if (notificationProvider === 'smtp') {
    required('SMTP_HOST');
    required('SMTP_USER');
    required('SMTP_PASS');
    required('EMAIL_FROM');
  }
  if (notificationProvider === 'twilio') {
    required('WHATSAPP_FROM');
  }
}

export const config = {
  nodeEnv: optional('NODE_ENV', 'development'),
  port: parseInt(optional('PORT', '4000'), 10),
  apiBaseUrl: optional('API_BASE_URL', 'http://localhost:4000'),
  webBaseUrl: optional('WEB_BASE_URL', 'http://localhost:3000'),

  jwtAccessSecret: optional('JWT_ACCESS_SECRET', 'dev-only-access-secret-change-me'),
  jwtRefreshSecret: optional('JWT_REFRESH_SECRET', 'dev-only-refresh-secret-change-me'),
  jwtAccessTtl: optional('JWT_ACCESS_TTL', '15m'),
  jwtRefreshTtl: optional('JWT_REFRESH_TTL', '7d'),

  mfaEncryptionKey: optional('MFA_ENCRYPTION_KEY', ''),
  mfaIssuer: optional('MFA_ISSUER', 'ShoporA'),
  requireAdminMfa: bool('REQUIRE_ADMIN_MFA', productionEnv),

  databaseUrl: optional('DATABASE_URL', 'postgresql://everyday:everyday@localhost:5432/everyday_ai'),
  redisUrl: optional('REDIS_URL', 'redis://localhost:6379'),

  aiProvider: optional('AI_PROVIDER', 'stub'),
  aiApiKey: optional('AI_API_KEY', ''),
  aiModel: optional('AI_MODEL', 'gpt-4o-mini'),
  aiTemperature: parseFloat(optional('AI_TEMPERATURE', '0.2')),
  aiTimeoutMs: parseInt(optional('AI_TIMEOUT_MS', '10000'), 10),
  aiEnabled: optional('AI_ENABLED', 'false') === 'true',

  notificationProvider,
  smtpHost: optional('SMTP_HOST', ''),
  smtpPort: optional('SMTP_PORT', ''),
  smtpUser: optional('SMTP_USER', ''),
  smtpPass: optional('SMTP_PASS', ''),
  emailFrom: optional('EMAIL_FROM', 'ShoporA <no-reply@localhost>'),
  whatsappFrom: optional('WHATSAPP_FROM', ''),
  expoPushAccessToken: optional('EXPO_PUSH_ACCESS_TOKEN', ''),

  storageProvider,
  storageBucket: optional('STORAGE_BUCKET', ''),
  storagePrefix: optional('STORAGE_PREFIX', 'market-media'),
  awsRegion: optional('AWS_REGION', ''),
  awsAccessKeyId: optional('AWS_ACCESS_KEY_ID', ''),
  awsSecretAccessKey: optional('AWS_SECRET_ACCESS_KEY', ''),
  awsEndpoint: optional('AWS_ENDPOINT', ''),
  storageSignedUrlTtlSeconds: int('STORAGE_SIGNED_URL_TTL_SECONDS', 900),

  captchaProvider,
  turnstileSecretKey: optional('TURNSTILE_SECRET_KEY', ''),
  recaptchaSecretKey: optional('RECAPTCHA_SECRET_KEY', ''),
  captchaSiteKey: optional('NEXT_PUBLIC_CAPTCHA_SITE_KEY', ''),

  paymentProvider,
  razorpayKeyId: optional('RAZORPAY_KEY_ID', ''),
  razorpayKeySecret: optional('RAZORPAY_KEY_SECRET', ''),
  razorpayWebhookSecret: optional('RAZORPAY_WEBHOOK_SECRET', ''),
  paymentFeeBps: int('PAYMENT_FEE_BPS', 1000),
  paymentCurrency: optional('PAYMENT_CURRENCY', 'INR').toUpperCase(),
  payoutMinPaise: int('PAYOUT_MIN_PAISE', 50000),

  pilotCity: optional('PILOT_CITY', 'Bengaluru'),
  pilotAreas: optional('PILOT_AREAS', 'Indiranagar,Koramangala,HSR Layout,Whitefield').split(','),
  currency: optional('CURRENCY', 'INR'),
  timezone: optional('TIMEZONE', 'Asia/Kolkata'),

  featureCleaning: optional('FEATURE_CLEANING', 'true') === 'true',
  featureDriving: optional('FEATURE_DRIVING', 'true') === 'true',
  featureGardening: optional('FEATURE_GARDENING', 'true') === 'true',
  featurePayments: optional('FEATURE_PAYMENTS', process.env.NODE_ENV === 'test' ? 'true' : 'false') === 'true',
  featureMarket: optional('FEATURE_MARKET', 'true') === 'true',
  featureVoice: optional('FEATURE_VOICE', 'false') === 'true',
  featureTravel: optional('FEATURE_TRAVEL', 'true') === 'true',
  featureRealtime: optional('FEATURE_REALTIME', 'true') === 'true',
  featureNotifications: optional('FEATURE_NOTIFICATIONS', 'true') === 'true',

  smsProvider,
  twilioAccountSid: optional('TWILIO_ACCOUNT_SID', ''),
  twilioAuthToken: optional('TWILIO_AUTH_TOKEN', ''),
  twilioFrom: optional('TWILIO_FROM', ''),

  isDemo: optional('DEMO_MODE', 'true') === 'true' || !process.env.DATABASE_URL,
} as const;

export function isProduction(): boolean {
  return config.nodeEnv === 'production';
}

export function isProductionEnv(): boolean {
  return isProduction();
}

export function isDemoMode(): boolean {
  return config.isDemo;
}
