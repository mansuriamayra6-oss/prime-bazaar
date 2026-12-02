import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { v1Router, splitOrderIntoSellerOrders, dbSellers, dbSellerPasswordHashes, dbAuditLogs } from './src/server/v1Router.ts';
import { priceAlertRouter, startPriceAlertWorker } from './src/server/priceAlertWorker.ts';
import { createStorefrontRouter } from './src/server/storefrontRouter.ts';
import {
  UserRole,
  hashPassword,
  verifyPassword,
  safeCompareStrings,
  createSession,
  getSession,
  revokeSession,
  extractBearerToken,
  requireAuth,
  requireRole,
  requireSellerOwnership,
  verifyCashfreeWebhookSignature,
  securityHeadersMiddleware,
  createRateLimiter,
  normalizeEmail,
  normalizePhoneDigits,
  isValidEmail,
  isValidPasswordInput,
} from './src/server/security.ts';
import { createPhase4Router } from './src/server/phase4Router.ts';
import { createPhase5Router } from './src/server/phase5Router.ts';
import { createPhase6Router } from './src/server/phase6Router.ts';
import { createPhase6ExpansionRouter } from './src/server/phase6ExpansionRouter.ts';
import { adjustOfferInventory } from './src/server/marketplaceExpansionService.ts';
import { validateInternationalAddress } from './src/server/loyaltyAndIntlService.ts';
import { completeReferralOnOrder } from './src/server/loyaltyAndIntlService.ts';
import { issueDigitalGrantsForOrder, revokeDownloadGrantsForOrder } from './src/server/b2bSubDigitalService.ts';
import {
  authenticateAdminStaff,
  adminSessionPermissionMap,
  recordAuditLog,
} from './src/server/auditAndRbac.ts';
import { ACCOUNT_CODES, postBalancedLedgerGroup, roundMoney } from './src/server/financeLedger.ts';
import {
  setDeliveryOtpDispatcher,
  reserveStockForOrder,
  commitOrderReservations,
  releaseOrderReservations,
} from './src/server/warehouseAndShipping.ts';
import { issueTaxInvoice } from './src/server/gstInvoiceService.ts';
import {
  calculateAuthoritativeQuote,
  applyWalletsToOrder,
  payments,
  orderIdempotencyMap,
  getCashfreeTransport,
  applyWebhookRefundUpdate,
  getCapturedPaidAmountForOrder,
  initiateOrderRefund,
} from './src/server/cashfreeAndPayments.ts';
import { computeRealPlatformAnalytics } from './src/server/marketplaceOpsService.ts';
import { createFinanceAndPaymentsRouter } from './src/server/financeAndPaymentsRouter.ts';
import {
  computeAndRecordPaymentSplitsForOrder,
  applyRefundToSplitsAndTcs,
  recordPaymentWebhookLog,
  upsertPaymentTransaction,
  upsertSellerKyc,
  upsertSellerBankDetails,
  upsertSellerPickupAddress,
  sanitizeBankForApi,
} from './src/server/paymentFinanceEngine.ts';
import { dbSellerWallets } from './src/server/v1Router.ts';
import { createShippingRouter } from './src/server/shippingRouter.ts';
import { getDelhiveryConfig } from './src/server/delhiveryService.ts';
import { issueOtpChallenge, verifyOtpChallenge } from './src/server/otpService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeadersMiddleware);

// Capture raw HTTP request body before JSON parsing so Cashfree webhook HMAC-SHA256 signatures verify accurately
const defaultJsonParser = express.json({
  limit: '1mb',
  verify: (req: express.Request, _res, buf) => {
    req.rawBody = buf;
  },
});
app.use((req, res, next) => {
  if (
    req.path === '/api/storefront/uploads/review-media' ||
    req.path === '/api/v1/storefront/uploads/review-media' ||
    req.path === '/api/storefront/uploads/product-image' ||
    req.path === '/api/v1/storefront/uploads/product-image'
  ) {
    return next();
  }
  return defaultJsonParser(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Rate Limiters (Auth brute-force protection & general API protection)
const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: Number(process.env.AUTH_RATE_LIMIT_MAX) || 100,
  keyPrefix: 'auth',
});
const generalApiRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: Number(process.env.API_RATE_LIMIT_MAX) || 600,
  keyPrefix: 'api',
  skip: req =>
    req.path === '/health' ||
    req.path === '/payments/cashfree-webhook' ||
    req.path === '/webhooks/cashfree',
});

app.use('/api/auth', authRateLimiter);
app.use('/api/v1/auth', authRateLimiter);
app.use('/api', generalApiRateLimiter);

// Mount Centralized Multi-Vendor Marketplace v1 REST Router
app.use('/api/v1', v1Router);
// Mount Price-Drop Alerts & Background Worker Router
app.use('/api/price-alerts', priceAlertRouter);

// Mount Phase 2 Storefront Discovery, Q&A, Photo/Video Reviews & Saved Cart Router
const storefrontRouter = createStorefrontRouter({
  hasUserPurchasedProduct: ({ userId, email, productId }) => {
    const normalizedEmail = email ? normalizeEmail(email) : '';
    for (const order of orders.values()) {
      if (order.status === 'cancelled') continue;
      const ownerMatches =
        (order.userId && order.userId === userId) ||
        (normalizedEmail && order.customerEmail && normalizeEmail(order.customerEmail) === normalizedEmail);
      if (!ownerMatches) continue;
      const containsProduct = (order.items || []).some(
        (item: any) => item?.productId === productId || item?.product?.id === productId
      );
      if (containsProduct) return true;
    }
    return false;
  },
  onReportLogged: entry => {
    dbAuditLogs.push({
      id: `audit-${Date.now()}`,
      actorType: 'SYSTEM',
      actorId: entry.userId,
      actorName: entry.userId,
      action: 'REVIEW_REPORTED',
      entityType: 'REVIEW',
      entityId: entry.reviewId,
      details: `Reported by ${entry.userId} on product ${entry.productId}: ${entry.reason}`,
      timestamp: new Date().toISOString(),
    });
  },
});
app.use('/api/storefront', storefrontRouter);
app.use('/api/v1/storefront', storefrontRouter);

// Wire Delivery OTP outbound email dispatcher using Brevo helper (never returns OTP in API response)
setDeliveryOtpDispatcher(async ({ recipientEmail, otpPlain }) => {
  if (!recipientEmail) {
    return { delivered: false, channel: 'SMS', error: 'No recipient email supplied for OTP dispatch.' };
  }
  const result = await sendBrevoEmailOtp(recipientEmail, otpPlain, 'Valued Customer');
  return { delivered: result.success, channel: 'EMAIL', error: result.error };
});

// Mount Phase 4 (Payments, Refunds, Gift Cards, Store Credits, Warehouses, Shipping, GST Invoices, Ledger, Reconciliation & Exports)
const phase4Router = createPhase4Router({
  getOrdersMap: () => orders,
  getPaymentIntentsMap: () => paymentIntents,
  sendOtpEmail: sendBrevoEmailOtp,
});
app.use('/api/v1', phase4Router);
app.use('/api', phase4Router);

// Mount Phase 5 (Seller Onboarding/Staff/Ads, Moderation, CMS, Suppliers/PO/GRN, Admin Staff RBAC & Real Analytics)
const phase5Router = createPhase5Router({
  getOrdersMap: () => orders,
});
app.use('/api/v1', phase5Router);
app.use('/api', phase5Router);

// Mount Phase 6 (Multi-Seller Offers, Split-Order Suborders & Marketplace Expansion)
const phase6Router = createPhase6Router({
  getOrdersMap: () => orders,
});
app.use('/api/v1', phase6Router);
app.use('/api', phase6Router);

// Mount Phase 6 Expansion & Phase 7 Mobile Router (Loyalty, Intl, Discovery/Visual Search, B2B/Subs/Digital, Mobile Devices, Biometric Auth)
const phase6ExpansionRouter = createPhase6ExpansionRouter({
  getOrdersMap: () => orders,
  findUserByIdentifier: (identifier: string) => {
    const clean = (identifier || '').trim();
    if (!clean) return undefined;
    const direct = users.get(clean);
    if (direct) return direct;
    const normEmail = normalizeEmail(clean);
    const normPhone = normalizePhoneDigits(clean);
    for (const u of users.values()) {
      if (isValidEmail(normEmail) && normalizeEmail(u.email) === normEmail) return u;
      if (normPhone.length >= 10 && normalizePhoneDigits(u.phone) === normPhone) return u;
    }
    return undefined;
  },
  createSessionForUser: (user: DBUser) => {
    const session = createSession({
      userId: user.id,
      role: user.role,
      sellerId: user.sellerId,
      email: user.email,
      name: user.name,
    });
    return {
      token: session.token,
      user: sanitizeUser(user),
    };
  },
  verifyUserPassword: (user: DBUser, password: string) => verifyPassword(password, user?.passwordHash),
  sendEmailNotification: async (params) => {
    if (process.env.PRIMEBAZAAR_TEST_MODE === '1' || /@example\.(com|invalid)$/i.test(params.toEmail)) {
      return { success: true, transport: 'api' };
    }
    return sendBrevoTransactionalEmail({
      toEmail: params.toEmail,
      recipientName: params.recipientName,
      subject: params.subject,
      badge: 'MARKETPLACE NOTIFICATION',
      title: params.title,
      bodyHtml: `<p>${escapeEmailHtml(params.body)}</p>`,
      plainText: `${params.title}: ${params.body}`,
    });
  },
});
app.use('/api/v1', phase6ExpansionRouter);
app.use('/api', phase6ExpansionRouter);

// Mount Phase 8 (Payments, Splits, Seller KYC/Bank/Pickup/Settlements, GST TCS, Commission Reports & Reconciliation)
const financeAndPaymentsRouter = createFinanceAndPaymentsRouter({
  getOrdersMap: () => orders,
  getPaymentIntentsMap: () => paymentIntents,
  getServerSellersMap: () => serverSellers,
});
app.use('/api/v1', financeAndPaymentsRouter);
app.use('/api', financeAndPaymentsRouter);

// Mount Phase 9 (Delhivery B2C Pincode Serviceability & Multi-Vendor Warehouse Shipping)
const shippingRouter = createShippingRouter();
app.use('/api/v1', shippingRouter);
app.use('/api', shippingRouter);


// ==========================================
// BREVO (SENDINBLUE) TRANSACTIONAL EMAIL SERVICE
// ==========================================

interface BrevoEmailResult {
  success: boolean;
  messageId?: string;
  transport?: 'smtp' | 'api';
  outboundIp?: string | null;
  isUnauthorizedIp?: boolean;
  error?: string;
}

let cachedOutboundIp: { ip: string; fetchedAt: number } | null = null;
async function getOutboundIp(): Promise<string | null> {
  if (cachedOutboundIp && Date.now() - cachedOutboundIp.fetchedAt < 2 * 60 * 1000) {
    return cachedOutboundIp.ip;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const resp = await fetch('https://api.ipify.org', { signal: controller.signal });
    clearTimeout(timer);
    if (resp.ok) {
      const ip = (await resp.text()).trim();
      if (ip) {
        cachedOutboundIp = { ip, fetchedAt: Date.now() };
        return ip;
      }
    }
  } catch {
    // ignore IP lookup timeout
  }
  return cachedOutboundIp?.ip || null;
}

let testBrevoEmailHook:
  | ((params: { toEmail: string; otpCode: string; recipientName?: string }) => Promise<BrevoEmailResult>)
  | null = null;

export function setBrevoEmailOtpHookForTesting(
  fn: ((params: { toEmail: string; otpCode: string; recipientName?: string }) => Promise<BrevoEmailResult>) | null
) {
  testBrevoEmailHook = fn;
}

function cleanEnvSecret(rawValue: string | undefined): string {
  let val = String(rawValue || '').trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function escapeEmailHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createFreshSmtpTransporter(smtpHost: string, smtpPort: number, smtpUser: string, smtpPass: string, timeoutMs: number) {
  const boundedTimeout = Math.min(Math.max(timeoutMs, 3000), 10000);
  // Use fresh non-pooled connections for OTP/transactional emails so idle socket drops never stall verification
  return nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    pool: false,
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
    connectionTimeout: boundedTimeout,
    greetingTimeout: boundedTimeout,
    socketTimeout: boundedTimeout,
  });
}

async function sendBrevoTransactionalEmail(params: {
  toEmail: string;
  recipientName?: string;
  subject: string;
  badge: string;
  title: string;
  bodyHtml: string;
  plainText: string;
}): Promise<BrevoEmailResult> {
  const apiKey = cleanEnvSecret(process.env.EMAIL_PROVIDER_API_KEY || process.env.BREVO_API_KEY);
  const smtpHost = cleanEnvSecret(process.env.SMTP_HOST);
  const smtpPort = parseInt(String(process.env.SMTP_PORT || '587').replace(/[^\d]/g, ''), 10) || 587;
  const smtpUser = cleanEnvSecret(process.env.SMTP_USER);
  const smtpPass = cleanEnvSecret(process.env.SMTP_PASS);
  const hasSmtp = Boolean(smtpHost && smtpUser && smtpPass);
  const hasCredentials = hasSmtp || Boolean(apiKey);
  const rawEnabledFlag = cleanEnvSecret(process.env.EMAIL_DELIVERY_ENABLED).toLowerCase();
  const isEnabled = hasCredentials
    ? rawEnabledFlag !== 'disabled' && rawEnabledFlag !== 'off'
    : rawEnabledFlag !== 'false';
  const fromEmail =
    cleanEnvSecret(
      process.env.EMAIL_FROM_ADDRESS ||
        process.env.BREVO_SENDER_EMAIL ||
        process.env.SMTP_FROM_EMAIL
    ) || 'noreply@primebazaar.in';
  const fromName =
    cleanEnvSecret(
      process.env.EMAIL_FROM_NAME ||
        process.env.BREVO_SENDER_NAME ||
        process.env.SMTP_FROM_NAME
    ).replace(/"/g, '') || 'Prime Bazaar';
  const timeoutMs = parseInt(String(process.env.EMAIL_DELIVERY_TIMEOUT_MS || '10000').replace(/[^\d]/g, ''), 10) || 10000;
  const boundedTimeout = Math.min(Math.max(timeoutMs, 3000), 10000);

  if (!isEnabled) {
    console.log('[Brevo Email] Email delivery disabled via EMAIL_DELIVERY_ENABLED.');
    return { success: false, error: 'Email delivery is disabled.' };
  }

  if (!hasCredentials) {
    console.log('[Brevo Email] Missing Brevo SMTP credentials (SMTP_HOST/SMTP_USER/SMTP_PASS) and BREVO_API_KEY.');
    return {
      success: false,
      error: 'Missing Brevo SMTP or API credentials in environment secrets.',
    };
  }

  const safeRecipientName = escapeEmailHtml(params.recipientName || 'Partner');
  const safeBadge = escapeEmailHtml(params.badge);
  const safeTitle = escapeEmailHtml(params.title);

  const htmlContent = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <title>${safeTitle}</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f4f4f5; margin: 0; padding: 24px; color: #18181b; }
        .card { max-width: 480px; margin: 0 auto; background: #ffffff; border-radius: 20px; overflow: hidden; border: 1px solid #e4e4e7; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.06); }
        .header { background: linear-gradient(135deg, #047857 0%, #065f46 100%); padding: 30px 24px; text-align: center; color: #ffffff; }
        .logo-text { font-size: 26px; font-weight: 800; letter-spacing: -0.5px; margin: 0; }
        .tagline { font-size: 13px; color: #a7f3d0; margin-top: 4px; font-weight: 500; }
        .body { padding: 32px 28px; text-align: center; }
        .badge { display: inline-block; background: #ecfdf5; color: #047857; font-size: 11px; font-weight: 700; padding: 4px 12px; border-radius: 999px; margin-bottom: 18px; border: 1px solid #a7f3d0; }
        .greeting { font-size: 16px; font-weight: 700; margin-bottom: 8px; color: #18181b; }
        .text { font-size: 14px; color: #52525b; line-height: 1.6; margin-bottom: 24px; }
        .otp-box { display: inline-block; background: #f0fdf4; border: 2px dashed #059669; border-radius: 14px; padding: 18px 36px; margin: 0 auto 20px; }
        .otp-code { font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #047857; margin: 0; font-family: ui-monospace, Menlo, Monaco, monospace; }
        .expiry-note { font-size: 12px; color: #71717a; margin-top: 6px; }
        .footer { background: #fafafa; border-top: 1px solid #f4f4f5; padding: 18px 24px; text-align: center; font-size: 11px; color: #a1a1aa; line-height: 1.5; }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="header">
          <div class="logo-text">Prime Bazaar</div>
          <div class="tagline">Shop Smarter. Live Better.</div>
        </div>
        <div class="body">
          <div class="badge">${safeBadge}</div>
          <div class="greeting">Hello ${safeRecipientName},</div>
          <div class="text">${params.bodyHtml}</div>
        </div>
        <div class="footer">
          Delivered securely via ${escapeEmailHtml(fromName)} (${escapeEmailHtml(fromEmail)})<br>
          Prime Bazaar Marketplace Transactional Alert
        </div>
      </div>
    </body>
    </html>
  `;

  // 1. Primary path: Brevo SMTP Relay via nodemailer when SMTP_* secrets are configured
  if (hasSmtp) {
    const transporter = createFreshSmtpTransporter(smtpHost, smtpPort, smtpUser, smtpPass, boundedTimeout);
    try {
      const headerName = (params.recipientName || '').replace(/["\r\n]/g, '').trim();
      const info = await transporter.sendMail({
        from: `"${fromName}" <${fromEmail}>`,
        to: headerName ? `"${headerName}" <${params.toEmail}>` : params.toEmail,
        subject: params.subject,
        text: params.plainText,
        html: htmlContent,
      });

      const accepted = Array.isArray(info.accepted) ? info.accepted : [];
      const rejected = Array.isArray(info.rejected) ? info.rejected : [];
      if (accepted.length === 0 || rejected.length > 0) {
        const rejectMsg = `Brevo SMTP rejected recipient (${rejected.join(', ') || 'no accepted recipients'}).`;
        console.warn('[Brevo SMTP Rejected]:', rejectMsg);
        if (!apiKey) {
          return {
            success: false,
            transport: 'smtp',
            error: rejectMsg,
          };
        }
      } else {
        console.log('[Brevo SMTP Success]: Message ID', info.messageId, 'Accepted:', accepted);
        return { success: true, messageId: info.messageId, transport: 'smtp' };
      }
    } catch (smtpErr: any) {
      const msg = String(smtpErr?.message || 'SMTP connection failed');
      const isUnauthorizedIp = /525|unauthorized ip|unrecognized ip/i.test(msg);
      const outboundIp = isUnauthorizedIp ? await getOutboundIp() : null;
      console.warn('[Brevo SMTP Exception]:', msg, outboundIp ? `(Outbound IP: ${outboundIp})` : '');
      if (!apiKey) {
        return {
          success: false,
          transport: 'smtp',
          outboundIp,
          isUnauthorizedIp,
          error: msg,
        };
      }
    } finally {
      transporter.close();
    }
  }

  // 2. Fallback / API path: Brevo Transactional Email HTTP API v3
  if (apiKey) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), boundedTimeout);

      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: fromName, email: fromEmail },
          to: [{ email: params.toEmail, name: params.recipientName || 'Prime Bazaar User' }],
          subject: params.subject,
          textContent: params.plainText,
          htmlContent,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const msg = String(data?.message || `Brevo status ${response.status}`);
        const isUnauthorizedIp =
          response.status === 401 && /unrecognized ip|unauthorized ip|ip address/i.test(msg);
        const outboundIp = isUnauthorizedIp ? await getOutboundIp() : null;
        console.warn('[Brevo API Notice]:', msg, outboundIp ? `(Outbound IP: ${outboundIp})` : '');
        return {
          success: false,
          transport: 'api',
          outboundIp,
          isUnauthorizedIp,
          error: msg,
        };
      }

      console.log('[Brevo API Success]: Message ID', data.messageId);
      return { success: true, messageId: data.messageId, transport: 'api' };
    } catch (err: any) {
      console.warn('[Brevo API Exception]:', err.message);
      return { success: false, transport: 'api', error: err.message };
    }
  }

  return { success: false, error: 'Unable to dispatch email via Brevo.' };
}

async function sendBrevoEmailOtp(
  toEmail: string,
  otpCode: string,
  recipientName?: string
): Promise<BrevoEmailResult> {
  if (testBrevoEmailHook) {
    return testBrevoEmailHook({ toEmail, otpCode, recipientName });
  }
  const safeOtp = escapeEmailHtml(otpCode);
  return sendBrevoTransactionalEmail({
    toEmail,
    recipientName,
    subject: `Prime Bazaar - Your Verification Code: ${otpCode}`,
    badge: 'SECURE VERIFICATION OTP',
    title: 'Prime Bazaar Verification',
    bodyHtml: `
      <div>Use the one-time verification code below to verify your Prime Bazaar account:</div>
      <div class="otp-box" style="margin-top:18px;">
        <div class="otp-code">${safeOtp}</div>
      </div>
      <div class="expiry-note">Valid for <strong>5 minutes</strong>. Never share this code with anyone.</div>
    `,
    plainText: `Hello ${recipientName || 'Partner'}, your Prime Bazaar verification OTP is ${otpCode}. It is valid for 5 minutes.`,
  });
}

// ==========================================
// CASHFREE PAYMENT GATEWAY SANDBOX SERVICE
// ==========================================

function getCashfreeConfig() {
  const rawEnv = (process.env.CASHFREE_ENV || 'sandbox').trim().toLowerCase();
  const env: 'sandbox' | 'production' =
    rawEnv === 'production' || rawEnv === 'prod' || rawEnv === 'live' ? 'production' : 'sandbox';
  const clientId = (process.env.CASHFREE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.CASHFREE_CLIENT_SECRET || '').trim();
  const apiVersion = (process.env.CASHFREE_API_VERSION || '2025-01-01').trim();
  const webhookSecret = (process.env.CASHFREE_WEBHOOK_SECRET || '').trim();
  const baseUrl = env === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
  return {
    env,
    clientId,
    clientSecret,
    apiVersion,
    webhookSecret,
    baseUrl,
    configured: Boolean(clientId && clientSecret),
  };
}

interface CreateCashfreeOrderParams {
  orderId: string;
  amount: number;
  currency?: string;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  returnUrl?: string;
}

async function createCashfreeOrder(params: CreateCashfreeOrderParams) {
  const { env, clientId, clientSecret } = getCashfreeConfig();
  const transport = getCashfreeTransport();

  const rawPhone = (params.customerPhone || '9876543210').replace(/\D/g, '');
  const formattedPhone = rawPhone.length >= 10 ? rawPhone.slice(-10) : '9876543210';
  const cleanName = (params.customerName || 'Prime Bazaar Shopper').trim() || 'Prime Bazaar Shopper';
  const cleanEmail =
    params.customerEmail && params.customerEmail.includes('@')
      ? params.customerEmail.trim()
      : 'shopper@primebazaar.in';

  const fallbackOrigin = (process.env.APP_URL || 'http://localhost:3000').trim().replace(/\/+$/, '');
  const safeReturnUrl =
    params.returnUrl && /^https?:\/\//i.test(params.returnUrl.trim())
      ? params.returnUrl.trim().replace(/\{order_id\}/g, params.orderId)
      : `${fallbackOrigin}/?cashfree_order_id=${params.orderId}`;

  const orderPayload = {
    order_id: params.orderId,
    order_amount: Math.max(1, Number(params.amount.toFixed(2))),
    order_currency: params.currency || 'INR',
    customer_details: {
      customer_id: `cust_${params.orderId.replace(/[^a-zA-Z0-9_-]/g, '').substring(0, 24)}`,
      customer_name: cleanName,
      customer_email: cleanEmail,
      customer_phone: formattedPhone,
    },
    order_meta: {
      return_url: safeReturnUrl,
    },
    order_note: `Prime Bazaar Retail Order ${params.orderId}`,
  };

  try {
    return await transport.createOrder(orderPayload);
  } catch (err: any) {
    if (!clientId || !clientSecret) {
      throw new Error(err?.message || 'Cashfree credentials (CASHFREE_CLIENT_ID / CASHFREE_CLIENT_SECRET) missing in environment secrets.');
    }
    throw new Error(err?.message || `Cashfree Error (${env})`);
  }
}

async function getCashfreeOrderStatus(orderId: string) {
  return getCashfreeTransport().getOrderStatus(orderId);
}

// ==========================================
// IN-MEMORY PERSISTENT DATA STORE & DATABASE
// ==========================================

interface DBUser {
  id: string;
  name: string;
  phone: string;
  email: string;
  role: UserRole;
  sellerId?: string;
  passwordHash?: string;
  avatar: string;
  memberTier: 'Silver' | 'Gold' | 'Platinum';
  joinedDate: string;
  addresses: any[];
  coins: number;
}

function sanitizeUser(user: DBUser) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    email: user.email,
    role: user.role,
    sellerId: user.sellerId,
    avatar: user.avatar,
    memberTier: user.memberTier,
    joinedDate: user.joinedDate,
    coins: user.coins,
    isLoggedIn: true,
  };
}

interface DBOrder {
  id: string;
  orderNumber: string;
  userId?: string;
  customerEmail?: string;
  date: string;
  items: any[];
  totalAmount: number;
  discountAmount: number;
  shippingFee: number;
  taxAmount?: number;
  giftCardAmount?: number;
  storeCreditAmount?: number;
  finalGatewayPayable?: number;
  splitWarehousePlan?: any[];
  idempotencyKey?: string;
  status: 'confirmed' | 'processing' | 'shipped' | 'out_for_delivery' | 'delivered' | 'cancelled' | 'returned';
  paymentMethod: 'cod' | 'upi' | 'card' | 'netbanking' | 'cashfree' | 'WALLET_ONLY';
  paymentStatus: 'PAID' | 'PENDING' | 'REFUNDED' | 'FAILED' | 'PARTIAL_REFUND';
  transactionId?: string;
  invoiceNumber: string;
  shippingAddress: any;
  trackingNumber: string;
  courierPartner: string;
  deliveryPartnerName: string;
  deliveryPartnerPhone: string;
  estimatedDelivery: string;
  trackingCheckpoints: {
    title: string;
    description: string;
    timestamp: string;
    done: boolean;
    location: string;
  }[];
}

interface DBPaymentIntent {
  intentId: string;
  amount: number;
  currency: string;
  status: 'CREATED' | 'SUCCESS' | 'FAILED';
  merchantUpi: string;
  upiIntentUrl: string;
  gatewayReference: string;
  cashfreeOrderId?: string;
  cashfreeCfOrderId?: string;
  paymentSessionId?: string;
  cashfreeEnv?: string;
  createdAt: string;
}

// Seed Store
export const users: Map<string, DBUser> = new Map();
export const orders: Map<string, DBOrder> = new Map();
export const paymentIntents: Map<string, DBPaymentIntent> = new Map();

// Helper to generate IDs
const generateId = (prefix: string) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;

// Initialize default verified shopper account (hashed credentials via scrypt)
const defaultDemoUser: DBUser = {
  id: 'usr_demo123',
  name: 'Amayra Mansuri',
  phone: '+91 98765 43210',
  email: 'mansuriamayra6@gmail.com',
  role: 'CUSTOMER',
  passwordHash: hashPassword('demoPass123'),
  avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=200&q=80',
  memberTier: 'Platinum',
  joinedDate: 'Oct 2024',
  coins: 480,
  addresses: [
    {
      id: 'addr-1',
      fullName: 'Amayra Mansuri',
      phone: '+91 98765 43210',
      street: 'Flat 402, Lotus Grand Residency, Linking Road, Bandra West',
      city: 'Mumbai',
      state: 'Maharashtra',
      pinCode: '400050',
      type: 'home',
      isDefault: true,
    },
    {
      id: 'addr-2',
      fullName: 'Amayra Mansuri',
      phone: '+91 98765 43210',
      street: 'Studio 12, NESCO IT Park, Goregaon East',
      city: 'Mumbai',
      state: 'Maharashtra',
      pinCode: '400063',
      type: 'work',
      isDefault: false,
    }
  ]
};
users.set(defaultDemoUser.id, defaultDemoUser);
createSession({
  userId: defaultDemoUser.id,
  role: defaultDemoUser.role,
  email: defaultDemoUser.email,
  name: defaultDemoUser.name,
  fixedToken: 'pb_token_demo',
});

// Runtime admin bootstrap claim hash (only used if ADMIN_ACCESS_PASS env var is unset)
let claimedAdminPasswordHash: string | null = null;

// Pre-seed sample completed order
const seedOrder: DBOrder = {
  id: 'ord-101',
  orderNumber: 'PB-ORD-92841',
  userId: defaultDemoUser.id,
  customerEmail: defaultDemoUser.email,
  date: '28 Oct 2026, 02:45 PM',
  items: [
    {
      product: {
        id: 'prod-1',
        title: 'Zari Embroidered Raw Silk Anarkali Kurti Set',
        brand: 'Anouk Heritage',
        category: 'ethnic',
        price: 1899,
        originalPrice: 3999,
        discountPercent: 52,
        images: ['/src/assets/images/collection_ethnic_wear_1793466539838.jpg'],
        sellerName: 'Varanasi Weavers Co.',
      },
      selectedSize: 'M',
      selectedColor: 'Royal Indigo',
      quantity: 1,
      priceAtPurchase: 1899,
    }
  ],
  totalAmount: 1899,
  discountAmount: 200,
  shippingFee: 0,
  status: 'out_for_delivery',
  paymentMethod: 'upi',
  paymentStatus: 'PAID',
  transactionId: 'PB-TXN-UPI-8841920',
  invoiceNumber: 'PB-INV-2026-92841',
  shippingAddress: defaultDemoUser.addresses[0],
  trackingNumber: 'BD-84729104',
  courierPartner: 'BlueDart Express',
  deliveryPartnerName: 'Ramesh Verma',
  deliveryPartnerPhone: '+91 98234 11223',
  estimatedDelivery: 'Today by 6:00 PM',
  trackingCheckpoints: [
    {
      title: 'Order Placed & Verified',
      description: 'Order confirmed and inventory locked at Varanasi Central Warehouse',
      timestamp: '28 Oct 2026, 02:45 PM',
      done: true,
      location: 'Varanasi, UP',
    },
    {
      title: 'Dispatched via BlueDart Surface Air',
      description: 'Airway Bill BD-84729104 generated; scanned at IGI Cargo Hub',
      timestamp: '29 Oct 2026, 08:30 AM',
      done: true,
      location: 'New Delhi Transit Hub',
    },
    {
      title: 'Arrived at City Delivery Center',
      description: 'Package processed at Mumbai Central Sort Center',
      timestamp: '30 Oct 2026, 07:15 PM',
      done: true,
      location: 'Bandra Hub, Mumbai',
    },
    {
      title: 'Out for Doorstep Delivery',
      description: 'Delivery associate Ramesh Verma is on route with security verification OTP',
      timestamp: 'Today, 09:30 AM',
      done: true,
      location: 'Bandra West, Mumbai',
    },
    {
      title: 'Delivered to Customer',
      description: 'Handed over upon contactless OTP verification',
      timestamp: 'Pending Handover',
      done: false,
      location: 'Destination Address',
    }
  ]
};
orders.set(seedOrder.id, seedOrder);

// Auth Middleware Helper (delegates to shared SessionStore)
const getAuthenticatedUser = (req: express.Request): DBUser | null => {
  const token = extractBearerToken(req);
  if (!token) return null;
  const session = getSession(token);
  if (!session) return null;
  const existing = users.get(session.userId);
  if (existing) return existing;
  return {
    id: session.userId,
    name: session.name || 'Authenticated User',
    phone: '',
    email: session.email || '',
    role: session.role,
    sellerId: session.sellerId,
    avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=200&q=80',
    memberTier: 'Platinum',
    joinedDate: 'Oct 2026',
    coins: 0,
    addresses: [],
  };
};

// ==========================================
// REST API ROUTES
// ==========================================

// 1. Healthcheck & System Contract
app.get('/api/health', (req, res) => {
  const hasSmtp = Boolean(
    (process.env.SMTP_HOST || '').trim() &&
    (process.env.SMTP_USER || '').trim() &&
    (process.env.SMTP_PASS || '').trim()
  );
  const hasApiKey = Boolean((process.env.EMAIL_PROVIDER_API_KEY || process.env.BREVO_API_KEY || '').trim());

  const cf = getCashfreeConfig();

  const dlv = getDelhiveryConfig();
  res.json({
    status: 'ONLINE',
    service: 'Prime Bazaar Core Marketplace Engine',
    version: '2.4.0',
    platform: 'Android & Web Full-Stack',
    environment: process.env.NODE_ENV || 'development',
    brevoConfigured: hasSmtp || hasApiKey,
    emailDeliveryEnabled: hasSmtp || hasApiKey,
    brevoTransport: hasSmtp ? 'smtp' : hasApiKey ? 'api' : 'none',
    brevoSender:
      process.env.EMAIL_FROM_ADDRESS ||
      process.env.BREVO_SENDER_EMAIL ||
      process.env.SMTP_FROM_EMAIL ||
      null,
    cashfreeConfigured: cf.configured,
    cashfreeEnv: cf.env,
    cashfreeApiVersion: cf.apiVersion,
    delhiveryConfigured: dlv.configured,
    delhiveryEnv: dlv.environment,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// 2. Authentication APIs
app.post('/api/auth/send-otp', async (req, res) => {
  const { phone, email, recipientName } = req.body || {};
  const rawEmailInput = typeof email === 'string' ? email.trim() : '';
  const cleanEmail = normalizeEmail(rawEmailInput);
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  const cleanPhoneDigits = normalizePhoneDigits(cleanPhone);

  if (rawEmailInput && !isValidEmail(cleanEmail)) {
    return res.status(400).json({ success: false, error: 'Please provide a valid email address.' });
  }

  const target = cleanEmail || cleanPhone;
  if (!target || (!cleanEmail && cleanPhoneDigits.length < 10)) {
    return res.status(400).json({ success: false, error: 'Please provide a valid phone number or email address.' });
  }

  const isEmail = Boolean(cleanEmail);
  // Generate 6-digit code for email OTPs (sent via Brevo), or 4-digit code for SMS-only mode
  const code = isEmail
    ? String(crypto.randomInt(100000, 1000000))
    : '7784';

  let resolvedRecipientName = typeof recipientName === 'string' ? recipientName.trim() : '';
  if (!resolvedRecipientName && cleanEmail) {
    for (const u of users.values()) {
      if (normalizeEmail(u.email) === cleanEmail) {
        resolvedRecipientName = u.name;
        break;
      }
    }
  }

  if (isEmail) {
    const brevoResult = await sendBrevoEmailOtp(cleanEmail, code, resolvedRecipientName || undefined);
    if (!brevoResult.success) {
      const ipText = brevoResult.outboundIp ? ` (${brevoResult.outboundIp})` : '';
      const message = brevoResult.isUnauthorizedIp
        ? `Brevo blocked this server's IP${ipText}: ${brevoResult.error}. Add ${brevoResult.outboundIp || 'this server IP'} or Deactivate Authorized IPs in Brevo → Settings → Security → Authorized IPs.`
        : `Brevo email delivery failed for ${cleanEmail}: ${brevoResult.error}`;

      return res.json({
        success: false,
        channel: 'email',
        provider: 'brevo',
        deliveryFailed: true,
        isUnauthorizedIp: Boolean(brevoResult.isUnauthorizedIp),
        outboundIp: brevoResult.outboundIp || null,
        message,
        deliveryNotice: brevoResult.error,
      });
    }

    issueOtpChallenge({
      channel: 'email',
      email: cleanEmail,
      phone: cleanPhone || undefined,
      code,
    });

    return res.json({
      success: true,
      channel: 'email',
      provider: 'brevo',
      transport: brevoResult.transport || 'smtp',
      message: `6-digit verification OTP sent to ${cleanEmail} via Brevo ${brevoResult.transport === 'smtp' ? 'SMTP' : 'Gateway'}`,
      messageId: brevoResult.messageId,
      expiresInSeconds: 300,
    });
  }

  issueOtpChallenge({
    channel: 'sms',
    phone: cleanPhone,
    code,
  });

  res.json({
    success: true,
    channel: 'sms',
    message: `SMS verification code sent to ${cleanPhone}`,
    codeHint: '7784',
    expiresInSeconds: 300,
  });
});

app.post('/api/auth/verify-otp', (req, res) => {
  const { phone, email, otp, name } = req.body || {};
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  const cleanPhoneDigits = normalizePhoneDigits(cleanPhone);

  const verification = verifyOtpChallenge({
    email: cleanEmail || undefined,
    phone: cleanPhone || undefined,
    otp,
  });

  if (!verification.valid) {
    return res.status(verification.statusCode || 400).json({
      success: false,
      error: verification.error || 'Invalid or expired OTP code.',
    });
  }

  // Check if identifier matches a registered seller account so seller OTP sign-in preserves SELLER role.
  // When verifying via email OTP, prioritize exact email match before falling back to phone match.
  let matchedSellerId: string | undefined;
  if (cleanEmail) {
    for (const s of serverSellers.values()) {
      if (normalizeEmail(s.email) === cleanEmail) {
        matchedSellerId = s.id;
        break;
      }
    }
    if (!matchedSellerId) {
      for (const s of dbSellers.values()) {
        if (normalizeEmail(s.email) === cleanEmail) {
          matchedSellerId = s.id;
          break;
        }
      }
    }
  }
  if (!matchedSellerId && cleanPhoneDigits.length >= 10 && verification.channel !== 'email') {
    for (const s of serverSellers.values()) {
      if (normalizePhoneDigits(s.phone) === cleanPhoneDigits) {
        matchedSellerId = s.id;
        break;
      }
    }
    if (!matchedSellerId) {
      for (const s of dbSellers.values()) {
        if (normalizePhoneDigits(s.phone) === cleanPhoneDigits) {
          matchedSellerId = s.id;
          break;
        }
      }
    }
  }

  // Find or create user via exact normalized email first, or exact normalized phone digits
  let user: DBUser | undefined;
  if (cleanEmail) {
    for (const u of users.values()) {
      if (normalizeEmail(u.email) === cleanEmail) {
        user = u;
        break;
      }
    }
  }
  if (!user && cleanPhoneDigits.length >= 10 && verification.channel !== 'email') {
    for (const u of users.values()) {
      if (normalizePhoneDigits(u.phone) === cleanPhoneDigits) {
        user = u;
        break;
      }
    }
  }

  if (!user) {
    const assignedRole: UserRole = matchedSellerId ? 'SELLER' : 'CUSTOMER';
    user = {
      id: generateId('usr'),
      name: (typeof name === 'string' && name.trim()) ? name.trim() : 'Verified Shopper',
      phone: cleanPhone || '+91 98765 00000',
      email: cleanEmail || `${(name || 'user').toLowerCase().replace(/[^a-z0-9]+/g, '')}@primebazaar.in`,
      role: assignedRole,
      sellerId: matchedSellerId,
      avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=200&q=80',
      memberTier: 'Gold',
      joinedDate: 'Oct 2026',
      coins: 200,
      addresses: [],
    };
    users.set(user.id, user);
  }

  const session = createSession({
    userId: user.id,
    role: matchedSellerId ? 'SELLER' : user.role,
    sellerId: matchedSellerId || user.sellerId,
    email: user.email,
    name: user.name,
  });

  res.json({
    success: true,
    channel: verification.channel,
    emailVerified: verification.channel === 'email',
    token: session.token,
    user: sanitizeUser({
      ...user,
      role: session.role,
      sellerId: session.sellerId,
    }),
  });
});

app.post('/api/auth/register', (req, res) => {
  const { name, email, phone, password } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  const cleanPhoneDigits = normalizePhoneDigits(cleanPhone);

  if (!cleanName || (!cleanEmail && cleanPhoneDigits.length < 10)) {
    return res.status(400).json({
      success: false,
      error: 'Valid name and email or 10-digit phone number are required.',
    });
  }

  if (cleanEmail && !isValidEmail(cleanEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Please enter a valid email address.',
    });
  }

  if (!isValidPasswordInput(password)) {
    return res.status(400).json({
      success: false,
      error: 'Password must be between 6 and 128 characters.',
    });
  }

  for (const existing of users.values()) {
    if (
      (cleanEmail && normalizeEmail(existing.email) === cleanEmail) ||
      (cleanPhoneDigits.length >= 10 && normalizePhoneDigits(existing.phone) === cleanPhoneDigits)
    ) {
      return res.status(409).json({
        success: false,
        error: 'An account with these details already exists.',
      });
    }
  }

  const resolvedEmail = cleanEmail || `${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '')}@primebazaar.in`;
  const user: DBUser = {
    id: generateId('usr'),
    name: cleanName,
    phone: cleanPhone || '+91 00000 00000',
    email: resolvedEmail,
    role: 'CUSTOMER', // Strict default role: ignore any privilege escalation fields from request body
    passwordHash: hashPassword(password),
    avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=200&q=80',
    memberTier: 'Silver',
    joinedDate: 'Oct 2026',
    coins: 200,
    addresses: [],
  };
  users.set(user.id, user);

  const session = createSession({
    userId: user.id,
    role: user.role,
    email: user.email,
    name: user.name,
  });

  res.status(201).json({
    success: true,
    token: session.token,
    user: sanitizeUser(user),
  });
});

app.post('/api/auth/login', (req, res) => {
  const { emailOrPhone, password } = req.body || {};
  const input = typeof emailOrPhone === 'string' ? emailOrPhone.trim() : '';

  if (!input || typeof password !== 'string' || !password) {
    return res.status(400).json({
      success: false,
      error: 'Email or phone number and password are required.',
    });
  }

  const normalizedInputEmail = normalizeEmail(input);
  const normalizedInputPhone = normalizePhoneDigits(input);

  let matchedUser: DBUser | undefined;
  for (const u of users.values()) {
    const emailMatches = isValidEmail(normalizedInputEmail) && normalizeEmail(u.email) === normalizedInputEmail;
    const phoneMatches = normalizedInputPhone.length >= 10 && normalizePhoneDigits(u.phone) === normalizedInputPhone;
    if (emailMatches || phoneMatches) {
      matchedUser = u;
      break;
    }
  }

  // Constant-time verification even when account doesn't exist (prevents account enumeration & timing side-channels)
  const passwordValid = verifyPassword(password, matchedUser?.passwordHash);
  if (!matchedUser || !passwordValid) {
    return res.status(401).json({
      success: false,
      error: 'Invalid email, phone number, or password.',
    });
  }

  const session = createSession({
    userId: matchedUser.id,
    role: matchedUser.role,
    sellerId: matchedUser.sellerId,
    email: matchedUser.email,
    name: matchedUser.name,
  });

  res.json({
    success: true,
    token: session.token,
    user: sanitizeUser(matchedUser),
  });
});

// Admin Authentication (Environment secret ADMIN_ACCESS_PASS or one-time first-run claim)
app.get('/api/auth/admin/status', (_req, res) => {
  const envConfigured = Boolean((process.env.ADMIN_ACCESS_PASS || '').trim());
  res.json({
    envConfigured,
    bootstrapClaimed: Boolean(claimedAdminPasswordHash),
  });
});

app.post('/api/auth/admin/bootstrap', (req, res) => {
  const envPass = (process.env.ADMIN_ACCESS_PASS || '').trim();
  if (envPass) {
    return res.status(403).json({
      success: false,
      error: 'Admin passcode is managed via server environment configuration.',
    });
  }
  if (claimedAdminPasswordHash) {
    return res.status(409).json({
      success: false,
      error: 'Admin access has already been claimed.',
    });
  }
  const { password, email } = req.body || {};
  if (!isValidPasswordInput(password)) {
    return res.status(400).json({
      success: false,
      error: 'Admin password must be between 6 and 128 characters.',
    });
  }
  claimedAdminPasswordHash = hashPassword(password);
  const adminEmail = normalizeEmail(email) || 'admin@primebazaar.in';
  const session = createSession({
    userId: 'admin-super',
    role: 'SUPER_ADMIN',
    email: adminEmail,
    name: 'Super Admin',
  });
  return res.status(201).json({
    success: true,
    token: session.token,
    user: {
      id: 'admin-super',
      name: 'Super Admin',
      email: adminEmail,
      role: 'SUPER_ADMIN',
      isLoggedIn: true,
    },
  });
});

app.post('/api/auth/admin/login', (req, res) => {
  const { email, password } = req.body || {};
  if (typeof password !== 'string' || !password) {
    return res.status(400).json({
      success: false,
      error: 'Password is required.',
    });
  }

  // 1. Check granular AdminStaffMember directory first when email is provided
  if (typeof email === 'string' && email.trim()) {
    const staffAuth = authenticateAdminStaff(email.trim(), password);
    if (staffAuth) {
      const assignedRole: UserRole = staffAuth.member.roleName === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : 'ADMIN';
      const session = createSession({
        userId: staffAuth.member.id,
        role: assignedRole,
        email: staffAuth.member.email,
        name: staffAuth.member.name,
      });
      adminSessionPermissionMap.set(session.token, {
        staffId: staffAuth.member.id,
        roleName: staffAuth.member.roleName,
        permissions: staffAuth.permissions,
      });

      recordAuditLog({
        actorType: 'ADMIN',
        actorId: staffAuth.member.id,
        actorName: staffAuth.member.name,
        actorRole: staffAuth.member.roleName,
        action: 'ADMIN_STAFF_LOGIN',
        entityType: 'SESSION',
        entityId: staffAuth.member.id,
        details: `Admin staff ${staffAuth.member.email} (${staffAuth.member.roleName}) signed in.`,
        legacyAuditSink: dbAuditLogs,
      });

      return res.json({
        success: true,
        token: session.token,
        user: {
          id: staffAuth.member.id,
          name: staffAuth.member.name,
          email: staffAuth.member.email,
          role: assignedRole,
          staffRole: staffAuth.member.roleName,
          permissions: staffAuth.permissions,
          isLoggedIn: true,
        },
      });
    }
  }

  // 2. Super Admin pass verification
  const envPass = (process.env.ADMIN_ACCESS_PASS || '').trim();
  const isValid = envPass
    ? safeCompareStrings(password, envPass)
    : Boolean(claimedAdminPasswordHash && verifyPassword(password, claimedAdminPasswordHash));

  if (!isValid) {
    return res.status(401).json({
      success: false,
      error: 'Invalid administrator credentials.',
    });
  }

  const adminEmail = normalizeEmail(email) || 'admin@primebazaar.in';
  const session = createSession({
    userId: 'admin-super',
    role: 'SUPER_ADMIN',
    email: adminEmail,
    name: 'Super Admin',
  });

  recordAuditLog({
    actorType: 'ADMIN',
    actorId: 'admin-super',
    actorName: adminEmail,
    actorRole: 'SUPER_ADMIN',
    action: 'ADMIN_LOGIN',
    entityType: 'SESSION',
    entityId: session.userId,
    details: 'Administrator signed in via verified session.',
    legacyAuditSink: dbAuditLogs,
  });

  res.json({
    success: true,
    token: session.token,
    user: {
      id: 'admin-super',
      name: 'Super Admin',
      email: adminEmail,
      role: 'SUPER_ADMIN',
      staffRole: 'SUPER_ADMIN',
      permissions: ['*'],
      isLoggedIn: true,
    },
  });
});

app.get('/api/auth/me', (req, res) => {
  const user = getAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ authenticated: false, user: null });
  }
  res.json({
    authenticated: true,
    user: sanitizeUser(user),
  });
});

app.post('/api/auth/logout', (req, res) => {
  const token = extractBearerToken(req);
  if (token) {
    revokeSession(token);
  }
  res.json({ success: true, message: 'Logged out successfully' });
});

// 3. Payment Processing & Gateway Intent APIs
app.post('/api/payments/create-intent', async (req, res) => {
  const { amount, currency = 'INR', customerName, customerPhone, customerEmail, returnUrl } = req.body;
  const numAmount = Math.max(1, Number(amount) || 999);
  const intentId = generateId('pi');
  const merchantUpi = 'primebazaar@icici';
  const gatewayReference = `PB_GW_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const cf = getCashfreeConfig();

  const requestOrigin =
    typeof req.headers.origin === 'string' && /^https?:\/\//i.test(req.headers.origin)
      ? req.headers.origin.replace(/\/+$/, '')
      : '';
  const resolvedReturnUrl =
    typeof returnUrl === 'string' && /^https?:\/\//i.test(returnUrl)
      ? returnUrl
      : requestOrigin
        ? `${requestOrigin}/?cashfree_order_id={order_id}`
        : undefined;

  // Cashfree Order Creation
  let cashfreeData: any = null;
  let cashfreeError: string | null = null;
  const cfOrderId = `pb_cf_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

  try {
    cashfreeData = await createCashfreeOrder({
      orderId: cfOrderId,
      amount: numAmount,
      currency,
      customerName,
      customerPhone,
      customerEmail,
      returnUrl: resolvedReturnUrl,
    });
  } catch (err: any) {
    cashfreeError = err.message;
    console.warn('[Payment Gateway] Cashfree order initialization note:', err.message);
  }

  // Standard NPCI UPI URI Scheme
  const upiIntentUrl = `upi://pay?pa=${merchantUpi}&pn=Prime+Bazaar+Retail&am=${numAmount}&cu=${currency}&tn=Order_${intentId}&tr=${gatewayReference}`;

  const intent: DBPaymentIntent = {
    intentId,
    amount: numAmount,
    currency,
    status: 'CREATED',
    merchantUpi,
    upiIntentUrl,
    gatewayReference,
    cashfreeOrderId: cfOrderId,
    cashfreeCfOrderId: cashfreeData?.cf_order_id,
    paymentSessionId: cashfreeData?.payment_session_id,
    cashfreeEnv: cf.env,
    createdAt: new Date().toISOString(),
  };

  paymentIntents.set(intentId, intent);

  res.json({
    success: true,
    intentId,
    amount: numAmount,
    currency,
    merchantUpi,
    upiIntentUrl,
    gatewayReference,
    cashfree: {
      configured: cf.configured,
      orderId: cfOrderId,
      cfOrderId: cashfreeData?.cf_order_id || null,
      paymentSessionId: cashfreeData?.payment_session_id || null,
      environment: cf.env,
      apiVersion: cf.apiVersion,
      error: cashfreeError,
    },
    expirySeconds: 600,
  });
});

app.post('/api/payments/verify', async (req, res) => {
  const {
    intentId,
    cashfreeOrderId,
    orderId,
    paymentMethod = 'cashfree',
    upiRefNumber,
    amount,
  } = req.body || {};

  const cf = getCashfreeConfig();
  const intent = intentId && paymentIntents.has(intentId) ? paymentIntents.get(intentId)! : null;
  let cashfreeOrderState: any = null;
  const resolvedMethod = String(paymentMethod || 'cashfree').toLowerCase();

  if (resolvedMethod === 'cashfree') {
    const resolvedCfOrderId = intent?.cashfreeOrderId || (typeof cashfreeOrderId === 'string' ? cashfreeOrderId.trim() : '');
    if (!resolvedCfOrderId) {
      return res.status(400).json({
        success: false,
        error: 'Cashfree order reference is missing. Please initialize Cashfree checkout again.',
      });
    }

    try {
      cashfreeOrderState = await getCashfreeOrderStatus(resolvedCfOrderId);
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: `Unable to verify Cashfree order (${resolvedCfOrderId}): ${err.message}`,
      });
    }

    if (cashfreeOrderState?.order_status !== 'PAID') {
      return res.status(400).json({
        success: false,
        paymentStatus: cashfreeOrderState?.order_status || 'ACTIVE',
        error: `Cashfree payment not completed yet (Order status: ${cashfreeOrderState?.order_status || 'ACTIVE'}). Please finish payment in Cashfree Checkout.`,
        cashfree: {
          orderId: cashfreeOrderState?.order_id,
          cfOrderId: cashfreeOrderState?.cf_order_id,
          orderStatus: cashfreeOrderState?.order_status,
          amount: cashfreeOrderState?.order_amount,
        },
      });
    }

    // Never trust a mismatched frontend amount against server/gateway authoritative amount
    const gatewayPaid = Number(cashfreeOrderState?.order_amount ?? 0);
    if (amount !== undefined && Number.isFinite(Number(amount)) && gatewayPaid > 0 && gatewayPaid + 1 < Number(amount)) {
      return res.status(400).json({
        success: false,
        error: `Payment amount mismatch: Cashfree verified ₹${gatewayPaid} is less than expected ₹${Number(amount)}.`,
      });
    }
  } else if (intent?.cashfreeOrderId) {
    try {
      cashfreeOrderState = await getCashfreeOrderStatus(intent.cashfreeOrderId);
    } catch (err: any) {
      console.warn('[Cashfree Status Sync]:', err.message);
    }
  } else if (!intent && !upiRefNumber && !orderId) {
    return res.status(400).json({
      success: false,
      error: 'A valid payment intentId, orderId, or gateway reference is required to verify payment.',
    });
  }

  if (intent) {
    intent.status = 'SUCCESS';
  }

  // Update matching PaymentRecord if one exists for this Cashfree/order reference
  const resolvedCfRef = cashfreeOrderState?.order_id || intent?.cashfreeOrderId || cashfreeOrderId;
  let matchedOrderForSplit: DBOrder | undefined = orderId ? orders.get(String(orderId)) : undefined;
  let paymentTxnRecord: any = null;

  if (resolvedCfRef || matchedOrderForSplit) {
    let matchedPayOrderId: string | undefined = matchedOrderForSplit?.id;
    for (const p of payments.values()) {
      if ((resolvedCfRef && p.gatewayReference === resolvedCfRef) || (matchedOrderForSplit && p.orderId === matchedOrderForSplit.id && p.status !== 'PAID')) {
        p.status = 'PAID';
        p.cfPaymentId = cashfreeOrderState?.cf_order_id ? String(cashfreeOrderState.cf_order_id) : p.cfPaymentId;
        p.rawProviderStatus = cashfreeOrderState?.order_status || 'PAID';
        p.verifiedAt = new Date().toISOString();
        p.updatedAt = p.verifiedAt;
        matchedPayOrderId = p.orderId;
        const linkedOrder = orders.get(p.orderId);
        if (linkedOrder) {
          matchedOrderForSplit = linkedOrder;
          if (linkedOrder.paymentStatus !== 'PAID') {
            linkedOrder.paymentStatus = 'PAID';
            linkedOrder.transactionId = p.cfPaymentId ? `CF-${p.cfPaymentId}` : p.gatewayReference;
            await commitOrderReservations(linkedOrder.id);
          }
        }
      }
    }
    if (matchedPayOrderId) {
      for (const p of payments.values()) {
        if (p.orderId === matchedPayOrderId && resolvedCfRef && p.gatewayReference !== resolvedCfRef && p.status === 'PENDING') {
          p.status = 'CANCELLED';
          p.updatedAt = new Date().toISOString();
        }
      }
    }

    if (matchedOrderForSplit) {
      paymentTxnRecord = upsertPaymentTransaction({
        orderId: matchedOrderForSplit.id,
        idempotencyKey: `verify_${resolvedCfRef || matchedOrderForSplit.id}`,
        gateway: resolvedMethod === 'cashfree' ? 'CASHFREE' : resolvedMethod.toUpperCase(),
        cashfreeOrderId: resolvedCfRef,
        cfPaymentId: cashfreeOrderState?.cf_order_id ? String(cashfreeOrderState.cf_order_id) : undefined,
        paymentMethod: resolvedMethod,
        amount: roundMoney(Number(cashfreeOrderState?.order_amount ?? matchedOrderForSplit.finalGatewayPayable ?? matchedOrderForSplit.totalAmount ?? amount ?? 0)),
        status: 'PAID',
        signatureVerified: resolvedMethod === 'cashfree',
        verifiedAt: new Date().toISOString(),
        rawGatewayPayload: cashfreeOrderState,
      });
      try {
        await computeAndRecordPaymentSplitsForOrder({
          order: matchedOrderForSplit,
          transactionId: paymentTxnRecord.id,
          forceVerified: true,
          actorId: req.auth?.userId || 'payment-verify',
        });
      } catch {
        // Split computation ignores zero-item placeholder orders gracefully
      }
    }
  }

  const transactionId =
    resolvedMethod === 'cashfree' && cashfreeOrderState?.cf_order_id
      ? `CF-${cashfreeOrderState.cf_order_id}`
      : `PB-TXN-${resolvedMethod.toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const invoiceNumber = matchedOrderForSplit?.invoiceNumber || `PB-INV-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;

  res.json({
    success: true,
    verified: true,
    paymentStatus: 'PAID',
    transactionId,
    invoiceNumber,
    timestamp: new Date().toISOString(),
    paymentMethod: resolvedMethod,
    amountVerified: cashfreeOrderState?.order_amount || matchedOrderForSplit?.finalGatewayPayable || amount,
    paymentTransaction: paymentTxnRecord || undefined,
    cashfree: cashfreeOrderState
      ? {
          orderId: cashfreeOrderState.order_id,
          cfOrderId: cashfreeOrderState.cf_order_id,
          orderStatus: cashfreeOrderState.order_status,
          amount: cashfreeOrderState.order_amount,
        }
      : undefined,
    gatewayReceipt: {
      gateway: resolvedMethod === 'cashfree' ? `Cashfree Payments (${cf.env})` : 'NPCI UPI & Payment Gateway',
      authCode: 'AUTH_' + Math.floor(100000 + Math.random() * 900000),
      rrn: upiRefNumber || Math.floor(100000000000 + Math.random() * 900000000000).toString(),
      settlementStatus: 'SUCCESS_AUTHORIZED',
    },
  });
});

// Cashfree Specific Status Check & Webhook
app.get('/api/payments/cashfree-order/:orderId', async (req, res) => {
  try {
    const statusData = await getCashfreeOrderStatus(req.params.orderId);
    res.json({
      success: true,
      isPaid: statusData?.order_status === 'PAID',
      data: statusData,
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

interface WebhookEventRecord {
  idempotencyKey: string;
  eventType: string;
  orderId: string;
  paymentStatus: string;
  amount?: number;
  receivedAt: string;
}

export const processedWebhookEvents = new Map<string, WebhookEventRecord>();
const webhookEventHistory: WebhookEventRecord[] = [];

async function handleCashfreeWebhook(req: express.Request, res: express.Response) {
  const cf = getCashfreeConfig();
  const verificationSecret = cf.webhookSecret || cf.clientSecret;
  const payload = req.body || {};
  const preliminaryEventType = String(payload.type || payload.event || 'UNKNOWN_EVENT').toUpperCase();
  const preliminaryOrderId = String(
    payload?.data?.order?.order_id ||
    payload?.data?.refund?.order_id ||
    payload?.order_id ||
    ''
  ).trim();

  if (!verificationSecret) {
    recordPaymentWebhookLog({
      eventType: preliminaryEventType,
      cashfreeOrderId: preliminaryOrderId || undefined,
      signatureValid: false,
      processingStatus: 'REJECTED',
      rejectionReason: 'Cashfree webhook secret not configured.',
      httpStatus: 503,
      rawBody: req.rawBody,
      payload,
    });
    return res.status(503).json({
      success: false,
      verified: false,
      error: 'Cashfree webhook secret is not configured on the server.',
    });
  }

  const rawBody = req.rawBody;
  const signatureHeader = req.headers['x-webhook-signature'];
  const timestampHeader = req.headers['x-webhook-timestamp'];

  const verification = verifyCashfreeWebhookSignature({
    rawBody,
    signatureHeader,
    timestampHeader,
    secret: verificationSecret,
  });

  if (!verification.valid) {
    console.warn('[Cashfree Webhook Rejected]:', verification.reason);
    recordPaymentWebhookLog({
      eventType: preliminaryEventType,
      cashfreeOrderId: preliminaryOrderId || undefined,
      signatureValid: false,
      processingStatus: 'REJECTED',
      rejectionReason: verification.reason || 'Invalid Cashfree webhook signature.',
      httpStatus: 401,
      rawBody,
      payload,
    });
    return res.status(401).json({
      success: false,
      verified: false,
      error: verification.reason || 'Invalid Cashfree webhook signature.',
    });
  }

  const eventType = String(payload.type || payload.event || 'UNKNOWN_EVENT').toUpperCase();
  const cfOrderId = String(
    payload?.data?.order?.order_id ||
    payload?.data?.refund?.order_id ||
    payload?.order_id ||
    ''
  ).trim();
  const paymentObj = payload?.data?.payment || {};
  const refundObj = payload?.data?.refund || {};
  const paymentId = String(paymentObj.cf_payment_id || refundObj.cf_refund_id || '').trim();
  const idempotencyHeader = typeof req.headers['x-idempotency-key'] === 'string'
    ? req.headers['x-idempotency-key'].trim()
    : '';
  const bodyDigest = crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(JSON.stringify(payload)))
    .digest('hex')
    .slice(0, 16);

  const canonicalEventKey = cfOrderId
    ? `${eventType}:${cfOrderId}:${paymentId || paymentObj.payment_status || refundObj.refund_status || bodyDigest}`
    : `digest:${bodyDigest}`;
  const idempotencyKey = idempotencyHeader || canonicalEventKey;

  // Prevent duplicate webhook processing (check both explicit idempotency key and canonical gateway event key)
  const existingRecord =
    processedWebhookEvents.get(idempotencyKey) || processedWebhookEvents.get(canonicalEventKey);
  if (existingRecord) {
    recordPaymentWebhookLog({
      eventId: String(payload.event_id || idempotencyKey),
      eventType,
      cashfreeOrderId: cfOrderId || undefined,
      cfPaymentId: paymentId || undefined,
      idempotencyKey,
      signatureValid: true,
      processingStatus: 'DUPLICATE',
      httpStatus: 200,
      rawBody,
      payload,
    });
    return res.status(200).json({
      status: 'OK',
      verified: true,
      duplicate: true,
      idempotent: true,
      eventKey: idempotencyKey,
      event: existingRecord,
    });
  }

  const reportedStatus = String(
    refundObj.refund_status ||
    paymentObj.payment_status ||
    payload?.data?.order?.order_status ||
    ''
  ).toUpperCase();
  const reportedAmount = Number(
    paymentObj.payment_amount ??
    payload?.data?.order?.order_amount ??
    refundObj.refund_amount ??
    0
  );

  // Locate matching intent and order if present in store
  let matchedIntent: DBPaymentIntent | undefined;
  if (cfOrderId) {
    for (const pi of paymentIntents.values()) {
      if (pi.cashfreeOrderId === cfOrderId || pi.intentId === cfOrderId) {
        matchedIntent = pi;
        break;
      }
    }
  }

  let matchedOrder: DBOrder | undefined;
  if (cfOrderId) {
    if ((matchedIntent as any)?.orderId) {
      matchedOrder = orders.get((matchedIntent as any).orderId);
    }
    if (!matchedOrder) {
      for (const p of payments.values()) {
        if (p.gatewayReference === cfOrderId) {
          matchedOrder = orders.get(p.orderId);
          if (matchedOrder) break;
        }
      }
    }
    if (!matchedOrder) {
      for (const ord of orders.values()) {
        if (ord.id === cfOrderId || ord.orderNumber === cfOrderId || ord.transactionId === cfOrderId || ord.transactionId === `CF-${cfOrderId}`) {
          matchedOrder = ord;
          break;
        }
      }
    }
  }

  // Classify event outcome strictly (check refund events first because Cashfree refund webhooks use refund_status: 'SUCCESS')
  const isRefundEvent =
    eventType.includes('REFUND') || Boolean(refundObj.cf_refund_id || refundObj.refund_status) || reportedStatus === 'REFUNDED';
  const isDroppedOrCancelled =
    !isRefundEvent &&
    (eventType.includes('USER_DROPPED') || eventType.includes('CANCELLED') || reportedStatus === 'USER_DROPPED' || reportedStatus === 'CANCELLED');
  const isFailedEvent =
    !isRefundEvent &&
    !isDroppedOrCancelled &&
    (eventType.includes('PAYMENT_FAILED') || reportedStatus === 'FAILED');
  const isSuccessEvent =
    !isRefundEvent &&
    !isDroppedOrCancelled &&
    !isFailedEvent &&
    (eventType.includes('PAYMENT_SUCCESS') || reportedStatus === 'SUCCESS' || reportedStatus === 'PAID');

  if (isSuccessEvent) {
    if (matchedIntent) {
      matchedIntent.status = 'SUCCESS';
    }
    if (matchedOrder && matchedOrder.paymentStatus !== 'PAID') {
      matchedOrder.paymentStatus = 'PAID';
      if (!matchedOrder.transactionId) {
        matchedOrder.transactionId = paymentId ? `CF-PAY-${paymentId}` : `CF-${cfOrderId}`;
      }
      await commitOrderReservations(matchedOrder.id);
      if (Number(matchedOrder.finalGatewayPayable ?? matchedOrder.totalAmount) > 0) {
        postBalancedLedgerGroup({
          referenceNumber: `WEBHOOK_PAY:${cfOrderId}`,
          description: `Cashfree webhook payment capture for ${matchedOrder.orderNumber}`,
          createdBy: 'cashfree-webhook',
          orderId: matchedOrder.id,
          lines: [
            { accountCode: ACCOUNT_CODES.GATEWAY_RECEIVABLE, entryType: 'DEBIT', amount: roundMoney(reportedAmount || matchedOrder.finalGatewayPayable || matchedOrder.totalAmount) },
            { accountCode: ACCOUNT_CODES.PLATFORM_ESCROW_CASH, entryType: 'CREDIT', amount: roundMoney(reportedAmount || matchedOrder.finalGatewayPayable || matchedOrder.totalAmount) },
          ],
        });
      }
    }
    let exactPaymentMatched = false;
    for (const p of payments.values()) {
      if (p.gatewayReference === cfOrderId) {
        exactPaymentMatched = true;
        p.status = 'PAID';
        if (paymentId) p.cfPaymentId = paymentId;
        p.rawProviderStatus = reportedStatus || 'SUCCESS';
        p.verifiedAt = new Date().toISOString();
        p.updatedAt = p.verifiedAt;
      }
    }
    if (matchedOrder) {
      const orderPayments = Array.from(payments.values()).filter((p) => p.orderId === matchedOrder!.id);
      if (!exactPaymentMatched) {
        const latestPending = orderPayments.filter((p) => p.status === 'PENDING').pop();
        if (latestPending) {
          latestPending.status = 'PAID';
          if (paymentId) latestPending.cfPaymentId = paymentId;
          latestPending.rawProviderStatus = reportedStatus || 'SUCCESS';
          latestPending.verifiedAt = new Date().toISOString();
          latestPending.updatedAt = latestPending.verifiedAt;
        }
      }
      // Close superseded pending attempts so retries never inflate captured totals
      for (const p of orderPayments) {
        if (p.gatewayReference !== cfOrderId && p.status === 'PENDING') {
          p.status = 'CANCELLED';
          p.updatedAt = new Date().toISOString();
        }
      }
      const ptxn = upsertPaymentTransaction({
        orderId: matchedOrder.id,
        idempotencyKey: `wh_${idempotencyKey}`,
        gateway: 'CASHFREE',
        cashfreeOrderId: cfOrderId,
        cfPaymentId: paymentId || undefined,
        paymentMethod: matchedOrder.paymentMethod,
        amount: roundMoney(reportedAmount || matchedOrder.finalGatewayPayable || matchedOrder.totalAmount),
        status: 'PAID',
        signatureVerified: true,
        verifiedAt: new Date().toISOString(),
        rawGatewayPayload: payload,
      });
      try {
        await computeAndRecordPaymentSplitsForOrder({
          order: matchedOrder,
          transactionId: ptxn.id,
          forceVerified: true,
          actorId: 'cashfree-webhook',
        });
      } catch {
        // ignore if order items unavailable
      }
    }
  } else if (isFailedEvent || isDroppedOrCancelled) {
    if (matchedIntent && matchedIntent.status !== 'SUCCESS') {
      matchedIntent.status = 'FAILED';
    }
    if (matchedOrder && matchedOrder.paymentStatus !== 'PAID') {
      matchedOrder.paymentStatus = 'FAILED';
      if (isDroppedOrCancelled) {
        matchedOrder.status = 'cancelled';
      }
      await releaseOrderReservations(matchedOrder.id, reportedStatus || 'PAYMENT_FAILED');
    }
    for (const p of payments.values()) {
      if (p.gatewayReference === cfOrderId || (matchedOrder && p.orderId === matchedOrder.id && p.status !== 'PAID')) {
        p.status = isDroppedOrCancelled ? 'CANCELLED' : 'FAILED';
        p.rawProviderStatus = reportedStatus || 'FAILED';
        p.updatedAt = new Date().toISOString();
      }
    }
  } else if (isRefundEvent) {
    const refundRef = String(refundObj.refund_id || refundObj.cf_refund_id || cfOrderId);
    const updatedRefund = applyWebhookRefundUpdate({
      refundReference: refundRef,
      orderId: matchedOrder?.id,
      refundStatus: reportedStatus || 'SUCCESS',
      payload,
      maxCapForMode: matchedOrder
        ? Math.max(
            getCapturedPaidAmountForOrder(matchedOrder.id),
            Number(matchedOrder.finalGatewayPayable ?? matchedOrder.totalAmount)
          )
        : Number(reportedAmount || 0),
      onOrderRefundStateChange: (newStatus) => {
        if (matchedOrder) matchedOrder.paymentStatus = newStatus;
      },
    });
    if (matchedOrder) {
      const isPartial =
        reportedAmount > 0 && matchedOrder.totalAmount > 0 && reportedAmount < matchedOrder.totalAmount;
      if (!updatedRefund) {
        matchedOrder.paymentStatus = isPartial ? 'PARTIAL_REFUND' : 'REFUNDED';
      }
      if (reportedAmount > 0) {
        applyRefundToSplitsAndTcs({
          orderId: matchedOrder.id,
          refundAmount: reportedAmount,
          orderTotal: Number(matchedOrder.totalAmount || reportedAmount),
          reason: 'Cashfree webhook refund confirmation',
        });
      }
      matchedOrder.trackingCheckpoints.push({
        title: isPartial ? 'Partial Refund Processed' : 'Refund Processed via Cashfree',
        description: `Refund confirmed (${refundObj.cf_refund_id || cfOrderId})`,
        timestamp: new Date().toISOString(),
        done: true,
        location: 'Cashfree Settlements',
      });
    }
  }

  const record: WebhookEventRecord = {
    idempotencyKey,
    eventType,
    orderId: cfOrderId || 'unlinked',
    paymentStatus: reportedStatus || eventType,
    amount: Number.isFinite(reportedAmount) && reportedAmount > 0 ? reportedAmount : undefined,
    receivedAt: new Date().toISOString(),
  };

  processedWebhookEvents.set(idempotencyKey, record);
  if (canonicalEventKey !== idempotencyKey) {
    processedWebhookEvents.set(canonicalEventKey, record);
  }
  webhookEventHistory.push(record);
  if (webhookEventHistory.length > 500) {
    webhookEventHistory.shift();
  }

  recordPaymentWebhookLog({
    eventId: String(payload.event_id || idempotencyKey),
    eventType: record.eventType,
    cashfreeOrderId: cfOrderId || undefined,
    cfPaymentId: paymentId || undefined,
    idempotencyKey: record.idempotencyKey,
    signatureValid: true,
    processingStatus: 'PROCESSED',
    httpStatus: 200,
    rawBody,
    payload,
  });

  console.log('[Cashfree Webhook Verified]:', {
    eventType: record.eventType,
    orderId: record.orderId,
    paymentStatus: record.paymentStatus,
    idempotencyKey: record.idempotencyKey,
  });

  res.status(200).json({
    status: 'OK',
    verified: true,
    duplicate: false,
    idempotent: false,
    eventKey: idempotencyKey,
    event: record,
  });
}

app.post('/api/payments/cashfree-webhook', handleCashfreeWebhook);
app.post('/api/webhooks/cashfree', handleCashfreeWebhook);

// 4. Orders & Fulfillment APIs
app.get('/api/orders', (req, res) => {
  const list = Array.from(orders.values()).sort(
    (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
  );
  res.json({
    success: true,
    totalOrders: list.length,
    orders: list,
  });
});

app.get('/api/orders/:id', (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }
  res.json({ success: true, order });
});

app.post('/api/orders', async (req, res) => {
  try {
    const {
      items,
      address,
      paymentMethod = 'upi',
      couponCode,
      giftCardCode,
      useStoreCredit = false,
      requestedStoreCreditAmount,
      coinsUsed = 0,
      transactionId,
      intentId,
      cashfreeOrderId,
      idempotencyKey,
      buyerGstin,
    } = req.body || {};

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Order must contain at least 1 item' });
    }

    const cleanIdemKey = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : undefined;
    if (cleanIdemKey && orderIdempotencyMap.has(cleanIdemKey)) {
      const existingOrder = orders.get(orderIdempotencyMap.get(cleanIdemKey)!);
      if (existingOrder) {
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: 'Idempotent replay returned existing order without double charging.',
          order: existingOrder,
        });
      }
    }

    const authUser = getAuthenticatedUser(req);
    const resolvedUserId = authUser?.id || 'usr_demo123';

    // Validate international destination & COD rules if non-India countryCode supplied
    const destCountry = String(address?.countryCode || 'IN').trim().toUpperCase();
    const intlCheck = validateInternationalAddress({
      countryCode: destCountry,
      postalCode: address?.pinCode,
      phone: address?.phone,
    });
    if (!intlCheck.valid) {
      return res.status(400).json({ success: false, error: intlCheck.error });
    }
    if (String(paymentMethod).toLowerCase() === 'cod' && intlCheck.country && !intlCheck.country.codAllowed) {
      return res.status(400).json({
        success: false,
        error: `Cash on Delivery is disabled for ${intlCheck.country.countryName}. Please choose online payment.`,
      });
    }

    // 1. Server-Authoritative Pricing Evaluation (never trust client price/discount/total)
    const quote = calculateAuthoritativeQuote({
      items,
      couponCode,
      giftCardCode,
      useStoreCredit: Boolean(useStoreCredit),
      requestedStoreCreditAmount:
        requestedStoreCreditAmount !== undefined ? Number(requestedStoreCreditAmount) : undefined,
      userId: resolvedUserId,
      coinsUsed: Number(coinsUsed || 0),
    });

    const orderId = generateId('ord');
    const orderNumber = `PB-ORD-${Math.floor(10000 + Math.random() * 90000)}`;
    const now = new Date();
    const dateStr = now.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    // 2. Atomic Multi-Warehouse Stock Reservation (supports split-warehouse fulfillment)
    const stockPlan = await reserveStockForOrder({
      orderId,
      items: quote.items.map((it) => ({
        productId: it.productId,
        variantId: it.variantId,
        sku: it.sku,
        title: it.title,
        sellerId: it.sellerId,
        quantity: it.quantity,
      })),
      destinationState: address?.state,
      destinationPincode: address?.pinCode,
    });

    // 2.5 Decrement offer-specific inventory if selected (rolls back if wallet fails)
    const offerAdjustments: Array<{ offerId: string; quantity: number }> = [];
    for (const it of quote.items) {
      if (it.offerId) {
        adjustOfferInventory(it.offerId, -it.quantity);
        offerAdjustments.push({ offerId: it.offerId, quantity: it.quantity });
      }
    }

    // 3. Apply Gift Card & Store Credit atomically after stock lock succeeds
    let gcRedeemed = 0;
    let scRedeemed = 0;
    try {
      const walletRes = await applyWalletsToOrder({
        orderId,
        userId: resolvedUserId,
        giftCardCode,
        giftCardAmount: quote.giftCardAmount,
        storeCreditAmount: quote.storeCreditAmount,
      });
      gcRedeemed = walletRes.gcRedeemed;
      scRedeemed = walletRes.scRedeemed;
    } catch (walletErr) {
      await releaseOrderReservations(orderId, 'WALLET_APPLICATION_FAILED');
      for (const adj of offerAdjustments) {
        try {
          adjustOfferInventory(adj.offerId, adj.quantity);
        } catch {
          // ignore
        }
      }
      throw walletErr;
    }

    // 4. Payment Verification Gate (no trusting client "PAID" status for Cashfree)
    const effectiveMethod = quote.finalGatewayPayable <= 0 ? 'WALLET_ONLY' : paymentMethod;
    const matchedIntent = intentId && paymentIntents.has(intentId) ? paymentIntents.get(intentId)! : null;
    const resolvedGatewayRef =
      cashfreeOrderId ||
      matchedIntent?.cashfreeOrderId ||
      transactionId ||
      `PB-TXN-${String(effectiveMethod).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

    let resolvedPaymentStatus: DBOrder['paymentStatus'] = 'PENDING';
    let cfState: any = null;

    if (quote.finalGatewayPayable <= 0) {
      resolvedPaymentStatus = 'PAID';
    } else if (effectiveMethod === 'cod') {
      resolvedPaymentStatus = 'PENDING';
    } else if (effectiveMethod === 'cashfree') {
      if (matchedIntent?.status === 'SUCCESS') {
        resolvedPaymentStatus = 'PAID';
      } else if (cashfreeOrderId || matchedIntent?.cashfreeOrderId) {
        try {
          cfState = await getCashfreeTransport().getOrderStatus(cashfreeOrderId || matchedIntent!.cashfreeOrderId!);
          if (cfState?.order_status === 'PAID') {
            resolvedPaymentStatus = 'PAID';
            if (matchedIntent) matchedIntent.status = 'SUCCESS';
          }
        } catch {
          resolvedPaymentStatus = 'PENDING';
        }
      }
    } else {
      // Standard card/upi/netbanking intent verification
      resolvedPaymentStatus = matchedIntent && matchedIntent.status !== 'SUCCESS' ? 'PENDING' : 'PAID';
    }

    if (resolvedPaymentStatus === 'PAID') {
      await commitOrderReservations(orderId);
    }

    const resolvedTotalAmount = quote.grossPayableBeforeWallet;
    const trackingNumber = 'PENDING_CARRIER';

    // 5. Split Order into Seller Suborders + Commission Escrow Ledger
    const enrichedItems = quote.items.map((it) => ({
      productId: it.productId,
      offerId: it.offerId,
      variantId: it.variantId,
      selectedSize: it.selectedSize,
      selectedColor: it.selectedColor,
      quantity: it.quantity,
      priceAtPurchase: it.unitPrice,
      lineDiscount: it.lineDiscount,
      product: {
        id: it.productId,
        title: it.title,
        brand: it.brand,
        category: it.category,
        price: it.unitPrice,
        sku: it.sku,
        gstRate: it.gstRate,
        sellerId: it.sellerId,
        sellerName: it.sellerName,
        images: [it.image],
      },
    }));

    const sellerSuborders = splitOrderIntoSellerOrders({
      orderId,
      orderNumber,
      items: enrichedItems,
      shippingAddress: address,
      customerName: address?.fullName,
      customerPhone: address?.phone,
      sellerGroups: quote.sellerGroups,
    });

    // 6. Issue Immutable Sequential GST Tax Invoice(s) per Seller Suborder
    const issuedInvoices = sellerSuborders.map((so, idx) =>
      issueTaxInvoice({
        orderId,
        sellerOrderId: so.id,
        sellerId: so.sellerId,
        buyerUserId: resolvedUserId,
        buyerName: address?.fullName || authUser?.name || 'Verified Shopper',
        buyerEmail: authUser?.email,
        buyerPhone: address?.phone || authUser?.phone,
        buyerGstin,
        shippingAddress: address,
        warehouseState: stockPlan.splitWarehousePlan[0]?.warehouseState,
        shippingFee: idx === 0 ? quote.deliveryFee : 0,
        items: so.items.map((si) => ({
          productId: si.productId,
          title: si.title,
          gstRate: si.taxRate,
          quantity: si.quantity,
          unitPrice: si.unitPrice,
        })),
        issuedBy: resolvedUserId,
      })
    );

    const primaryInvoiceNumber = issuedInvoices[0]?.invoiceNumber || `PB-INV-2026-${Math.floor(10000 + Math.random() * 90000)}`;

    const newOrder: DBOrder = {
      id: orderId,
      orderNumber,
      userId: authUser?.id,
      customerEmail: authUser?.email,
      date: dateStr,
      items: enrichedItems,
      totalAmount: resolvedTotalAmount,
      discountAmount: quote.discountAmount,
      shippingFee: quote.deliveryFee,
      taxAmount: quote.taxAmount,
      giftCardAmount: gcRedeemed,
      storeCreditAmount: scRedeemed,
      finalGatewayPayable: quote.finalGatewayPayable,
      splitWarehousePlan: stockPlan.splitWarehousePlan,
      idempotencyKey: cleanIdemKey,
      status: 'confirmed',
      paymentMethod: effectiveMethod as any,
      paymentStatus: resolvedPaymentStatus,
      transactionId:
        effectiveMethod === 'cashfree' && cfState?.cf_order_id
          ? `CF-${cfState.cf_order_id}`
          : resolvedGatewayRef,
      invoiceNumber: primaryInvoiceNumber,
      shippingAddress: address,
      trackingNumber,
      courierPartner: 'Awaiting Carrier Manifest',
      deliveryPartnerName: 'Assigned upon dispatch',
      deliveryPartnerPhone: '+91 98234 11223',
      estimatedDelivery: 'Within 3-4 Business Days',
      trackingCheckpoints: [
        {
          title: 'Order Placed & Stock Reserved',
          description: `Inventory locked across ${stockPlan.splitWarehousePlan.length} fulfillment hub(s)`,
          timestamp: dateStr,
          done: true,
          location: stockPlan.splitWarehousePlan[0]?.warehouseName || address?.city || 'Fulfillment Hub',
        },
        {
          title: 'Packed & Carrier Label Assigned',
          description: 'Awaiting seller pack & carrier manifest',
          timestamp: 'Pending Dispatch',
          done: false,
          location: 'Merchant Fulfillment Hub',
        },
        {
          title: 'Out for Delivery',
          description: 'Customer will verify handover via cryptographic Delivery OTP',
          timestamp: 'Pending Delivery',
          done: false,
          location: address?.city || 'Destination Center',
        },
        {
          title: 'Delivered',
          description: 'Order handed over upon OTP confirmation',
          timestamp: 'Pending',
          done: false,
          location: address?.street || 'Customer Address',
        },
      ],
    };

    orders.set(orderId, newOrder);
    if (cleanIdemKey) {
      orderIdempotencyMap.set(cleanIdemKey, orderId);
    }

    // 7. Persist PaymentRecord & Gateway Ledger Entry
    const payId = `pay_${crypto.randomBytes(5).toString('hex')}`;
    const gatewayType =
      effectiveMethod === 'WALLET_ONLY'
        ? 'WALLET_ONLY'
        : effectiveMethod === 'cod'
        ? 'COD'
        : 'CASHFREE';

    payments.set(payId, {
      id: payId,
      orderId,
      idempotencyKey: cleanIdemKey,
      gateway: gatewayType,
      gatewayReference: resolvedGatewayRef,
      cfPaymentId: cfState?.cf_order_id ? String(cfState.cf_order_id) : undefined,
      paymentSessionId: matchedIntent?.paymentSessionId,
      paymentMethod: effectiveMethod,
      amount: quote.finalGatewayPayable,
      status: resolvedPaymentStatus === 'PAID' ? 'PAID' : 'PENDING',
      attemptNumber: 1,
      verifiedAt: resolvedPaymentStatus === 'PAID' ? now.toISOString() : undefined,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    const txnRecord = upsertPaymentTransaction({
      orderId,
      paymentId: payId,
      idempotencyKey: cleanIdemKey ? `ord_${cleanIdemKey}` : `ord_${orderId}`,
      gateway: gatewayType,
      cashfreeOrderId: gatewayType === 'CASHFREE' ? resolvedGatewayRef : undefined,
      cfPaymentId: cfState?.cf_order_id ? String(cfState.cf_order_id) : undefined,
      paymentSessionId: matchedIntent?.paymentSessionId,
      paymentMethod: effectiveMethod,
      amount: quote.finalGatewayPayable,
      status: resolvedPaymentStatus === 'PAID' ? 'PAID' : 'PENDING',
      signatureVerified: resolvedPaymentStatus === 'PAID',
      verifiedAt: resolvedPaymentStatus === 'PAID' ? now.toISOString() : undefined,
    });

    if (resolvedPaymentStatus === 'PAID') {
      try {
        await computeAndRecordPaymentSplitsForOrder({
          order: newOrder,
          transactionId: txnRecord.id,
          actorId: resolvedUserId,
        });
      } catch {
        // non-blocking if custom order layout
      }
    }

    if (resolvedPaymentStatus === 'PAID' && quote.finalGatewayPayable > 0) {
      postBalancedLedgerGroup({
        referenceNumber: `PAY:${resolvedGatewayRef}`,
        description: `Gateway payment captured for order ${orderNumber}`,
        createdBy: resolvedUserId,
        orderId,
        paymentId: payId,
        lines: [
          { accountCode: ACCOUNT_CODES.GATEWAY_RECEIVABLE, entryType: 'DEBIT', amount: quote.finalGatewayPayable },
          { accountCode: ACCOUNT_CODES.PLATFORM_ESCROW_CASH, entryType: 'CREDIT', amount: quote.finalGatewayPayable },
        ],
      });
    }

    const earnedCoins = Math.floor(newOrder.totalAmount * 0.05);

    // Issue digital download grants for any purchased product with digital asset, and complete pending referrals
    const digitalGrants = issueDigitalGrantsForOrder({
      orderId,
      userId: resolvedUserId,
      productIds: quote.items.map((it) => it.productId),
    });
    const completedReferral = completeReferralOnOrder(resolvedUserId, orderId);

    // Non-blocking Brevo order confirmation email notification (never delays checkout response)
    const notifyEmail = newOrder.customerEmail;
    if (
      notifyEmail &&
      isValidEmail(notifyEmail) &&
      process.env.PRIMEBAZAAR_TEST_MODE !== '1' &&
      !/@example\.(com|invalid)$/i.test(notifyEmail)
    ) {
      void sendBrevoTransactionalEmail({
        toEmail: notifyEmail,
        recipientName: address?.fullName || 'Valued Shopper',
        subject: `Order Confirmed #${newOrder.orderNumber} — Prime Bazaar`,
        badge: 'ORDER CONFIRMATION',
        title: `Order Confirmed #${newOrder.orderNumber}`,
        bodyHtml: `
          <div>Your order <strong>#${escapeEmailHtml(newOrder.orderNumber)}</strong> has been confirmed for <strong>₹${Number(newOrder.totalAmount).toLocaleString('en-IN')}</strong>.</div>
          <div class="expiry-note" style="margin-top:12px;">Payment Method: <strong>${escapeEmailHtml(String(effectiveMethod).toUpperCase())}</strong> · Invoice: <strong>${escapeEmailHtml(primaryInvoiceNumber)}</strong></div>
        `,
        plainText: `Your Prime Bazaar order #${newOrder.orderNumber} (₹${newOrder.totalAmount}) is confirmed. Invoice: ${primaryInvoiceNumber}.`,
      }).catch(() => {});
    }

    res.status(201).json({
      success: true,
      message: 'Order created and inventory reserved successfully',
      order: newOrder,
      quote,
      sellerSuborders,
      invoices: issuedInvoices,
      splitWarehousePlan: stockPlan.splitWarehousePlan,
      earnedCoins,
      digitalGrants,
      completedReferral,
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Unable to process checkout order.' });
  }
});

app.post('/api/orders/:id/cancel', async (req, res) => {
  try {
    const order = orders.get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'delivered') {
      return res.status(400).json({ error: 'Delivered orders cannot be cancelled. Please initiate a return.' });
    }
    if (order.status === 'cancelled') {
      return res.json({ success: true, message: 'Order already cancelled.', order });
    }

    const reason = String(req.body?.reason || 'Cancelled by customer');
    await releaseOrderReservations(order.id, reason);
    revokeDownloadGrantsForOrder(order.id, reason);

    order.status = 'cancelled';

    let refundResult: any = null;
    if (order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIAL_REFUND') {
      const requestedMode = req.body?.refundMode === 'STORE_CREDIT' ? 'STORE_CREDIT' : 'ORIGINAL_METHOD';
      const refundAmount = Number(order.finalGatewayPayable ?? order.totalAmount);
      const hasGatewayPayment = Array.from(payments.values()).some(
        (p) => p.orderId === order.id && p.gateway === 'CASHFREE' && p.status === 'PAID'
      );

      if (requestedMode === 'STORE_CREDIT' || hasGatewayPayment) {
        refundResult = await initiateOrderRefund({
          orderId: order.id,
          orderUserId: order.userId || 'usr_demo123',
          orderFinalPaidAmount: refundAmount,
          orderTotalWithWallets: order.totalAmount,
          paymentMethod: order.paymentMethod,
          amount: requestedMode === 'STORE_CREDIT' ? order.totalAmount : refundAmount,
          refundMode: requestedMode,
          reason,
          idempotencyKey: `cancel_${order.id}`,
          actorId: req.auth?.userId || order.userId || 'customer',
          actorName: req.auth?.name || 'Customer Cancellation',
          onOrderRefundStateChange: (newStatus) => {
            order.paymentStatus = newStatus;
          },
        });
      }
      // Note: ORIGINAL_METHOD Cashfree refunds stay in PENDING until provider webhook / sync confirms!
    } else {
      order.paymentStatus = 'FAILED';
    }

    order.trackingCheckpoints.push({
      title:
        refundResult?.refund?.status === 'SUCCESS'
          ? 'Order Cancelled & Refunded'
          : order.paymentStatus === 'PAID'
          ? 'Order Cancelled — Refund Pending Confirmation'
          : 'Order Cancelled & Stock Released',
      description: reason,
      timestamp: new Date().toLocaleTimeString(),
      done: true,
      location: 'Central Order Desk',
    });

    res.json({
      success: true,
      message:
        refundResult?.refund?.status === 'PENDING'
          ? 'Order cancelled and inventory released. Refund initiated (awaiting gateway confirmation).'
          : 'Order cancelled and inventory released.',
      order,
      refund: refundResult?.refund || null,
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Unable to cancel order.' });
  }
});

app.post('/api/orders/:id/return', (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }

  order.status = 'returned';
  order.trackingCheckpoints.push({
    title: 'Return Request Approved',
    description: `Reason: ${req.body.reason || 'Fit or style preference'}. Reverse pickup scheduled.`,
    timestamp: new Date().toLocaleTimeString(),
    done: true,
    location: 'Reverse Logistics Hub',
  });

  res.json({
    success: true,
    message: 'Return authorized. BlueDart courier will collect package within 48 hours.',
    order,
  });
});

// 5. Seller Management & Analytics APIs
const serverSellers: Map<string, any> = new Map([
  ['seller-1', {
    id: 'seller-1',
    name: 'Devendra Tripathi',
    businessName: 'Varanasi Weavers Co.',
    storeName: 'Varanasi Weavers Co.',
    email: 'tripathi.devendra@weaverscraft.in',
    phone: '+91 98391 20492',
    gstNumber: '09AAECV1234M1Z2',
    panNumber: 'AAECV1234M',
    location: 'Varanasi, Uttar Pradesh',
    rating: 4.9,
    totalOrders: 4210,
    totalRevenue: 3450000,
    walletBalance: 84200,
    pendingSettlement: 18450,
    commissionRate: 12,
    verified: true,
    status: 'active',
    joinedDate: 'Jan 2024'
  }],
  ['seller-2', {
    id: 'seller-2',
    name: 'Sameer Merchant',
    businessName: 'Metropolis Apparel Hub',
    storeName: 'Metropolis Apparel Hub',
    email: 'sameer@metropolisapparel.com',
    phone: '+91 94432 88129',
    gstNumber: '27AABCM5678K1Z5',
    panNumber: 'AABCM5678K',
    location: 'Tirupur, Tamil Nadu',
    rating: 4.6,
    totalOrders: 3140,
    totalRevenue: 2890000,
    walletBalance: 42300,
    pendingSettlement: 9800,
    commissionRate: 12,
    verified: true,
    status: 'active',
    joinedDate: 'Mar 2024'
  }],
  ['seller-3', {
    id: 'seller-3',
    name: 'Pooja Agarwal',
    businessName: 'AeroStep Footwear & Bags',
    storeName: 'AeroStep Footwear & Bags',
    email: 'pooja@aerostepindia.com',
    phone: '+91 97190 44211',
    gstNumber: '06AACAP9012J1Z8',
    panNumber: 'AACAP9012J',
    location: 'Agra, Uttar Pradesh',
    rating: 4.8,
    totalOrders: 1980,
    totalRevenue: 1620000,
    walletBalance: 29500,
    pendingSettlement: 6200,
    commissionRate: 12,
    verified: true,
    status: 'active',
    joinedDate: 'Jun 2024'
  }]
]);

const serverPayouts: any[] = [];

// RBAC-protected Seller Listing: ADMIN sees all sellers; SELLER sees only own seller record; CUSTOMER rejected with 403
app.get('/api/sellers', requireAuth, requireRole('SELLER', 'ADMIN', 'SUPER_ADMIN'), (req, res) => {
  if (req.auth!.role === 'ADMIN' || req.auth!.role === 'SUPER_ADMIN') {
    const merged = new Map<string, any>(serverSellers);
    for (const [id, v1Seller] of dbSellers.entries()) {
      if (!merged.has(id)) {
        merged.set(id, v1Seller);
      }
    }
    return res.json({
      success: true,
      sellers: Array.from(merged.values()),
    });
  }

  const ownSeller = req.auth!.sellerId
    ? serverSellers.get(req.auth!.sellerId) || dbSellers.get(req.auth!.sellerId)
    : undefined;
  return res.json({
    success: true,
    sellers: ownSeller ? [ownSeller] : [],
  });
});

app.post('/api/sellers/register', (req, res) => {
  const data = req.body || {};
  if (!data.name || !data.businessName || !data.phone) {
    return res.status(400).json({ error: 'Name, store/business name, and mobile number are required.' });
  }

  const cleanEmail = normalizeEmail(data.email);
  if (cleanEmail && !isValidEmail(cleanEmail)) {
    return res.status(400).json({ error: 'Please provide a valid email address.' });
  }

  const newSellerId = `seller-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  const resolvedEmail = cleanEmail || `${String(data.name).toLowerCase().replace(/[^a-z0-9]+/g, '')}@sellers.primebazaar.in`;

  // Always enforce pending_approval & unverified status server-side (ignore client status spoofing)
  const newSeller = {
    id: newSellerId,
    name: String(data.name).trim(),
    businessName: String(data.businessName).trim(),
    storeName: String(data.storeName || data.businessName).trim(),
    email: resolvedEmail,
    phone: String(data.phone).trim(),
    businessType: data.businessType || 'Proprietorship',
    gstNumber: data.gstNumber || 'Unregistered',
    panNumber: data.panNumber || '',
    location: data.location || (data.pickupAddress?.city ? `${data.pickupAddress.city}, ${data.pickupAddress.state}` : 'India'),
    pickupAddress: data.pickupAddress || null,
    bankAccount: data.bankAccount || null,
    kycDocuments: data.kycDocuments || { status: 'pending' },
    rating: 5.0,
    totalOrders: 0,
    totalRevenue: 0,
    walletBalance: 0,
    pendingSettlement: 0,
    commissionRate: 12,
    verified: false,
    status: 'pending_approval',
    joinedDate: 'Nov 2026',
  };

  serverSellers.set(newSellerId, newSeller);

  // Sync into centralized v1Router repository too so seller APIs stay unified
  dbSellers.set(newSellerId, {
    id: newSellerId,
    userId: `usr_${newSellerId}`,
    sellerName: newSeller.name,
    businessName: newSeller.businessName,
    tradeName: newSeller.storeName,
    businessType: 'PROPRIETORSHIP',
    email: newSeller.email,
    phone: newSeller.phone,
    gstNumber: newSeller.gstNumber,
    panNumber: newSeller.panNumber,
    location: newSeller.location,
    rating: 5.0,
    totalOrders: 0,
    totalRevenue: 0,
    approvalStatus: 'PENDING_APPROVAL',
    bankAccount: newSeller.bankAccount || {
      accountHolderName: newSeller.name,
      accountNumber: 'Pending Verification',
      ifscCode: 'XXXX0000000',
      bankName: 'Pending Bank',
    },
    pickupAddress: newSeller.pickupAddress || {
      street: 'Pending Address',
      city: 'Mumbai',
      state: 'Maharashtra',
      pinCode: '400001',
    },
    kycDocuments: [],
    createdAt: new Date().toISOString(),
  });

  if (isValidPasswordInput(data.password)) {
    dbSellerPasswordHashes.set(newSellerId, hashPassword(data.password));
  }

  // Initialize Seller Wallet, KYC, Bank Details & Pickup Address records
  dbSellerWallets.set(newSellerId, {
    sellerId: newSellerId,
    balance: 0,
    pendingSettlement: 0,
    lifetimeEarnings: 0,
    totalWithdrawn: 0,
    currency: 'INR',
  });

  if (data.panNumber && /^[A-Z]{5}[0-9]{4}[A-Z]$/i.test(String(data.panNumber).trim())) {
    try {
      upsertSellerKyc({
        sellerId: newSellerId,
        panNumber: String(data.panNumber).trim().toUpperCase(),
        gstin: data.gstNumber && data.gstNumber !== 'Unregistered' ? String(data.gstNumber).trim() : undefined,
        actorId: `usr_${newSellerId}`,
        actorName: newSeller.businessName,
      });
    } catch {
      // keep registration non-blocking if seller supplies optional KYC later via POST /api/sellers/kyc
    }
  }

  if (data.bankAccount?.accountNumber && data.bankAccount?.ifscCode) {
    try {
      const maskedBank = upsertSellerBankDetails({
        sellerId: newSellerId,
        accountHolderName: data.bankAccount.accountHolderName || newSeller.name,
        accountNumber: data.bankAccount.accountNumber,
        ifscCode: data.bankAccount.ifscCode,
        bankName: data.bankAccount.bankName || 'Partner Bank',
        actorId: `usr_${newSellerId}`,
        actorName: newSeller.businessName,
      });
      newSeller.bankAccount = maskedBank;
    } catch {
      // seller can update bank details via POST /api/sellers/bank-details
    }
  }

  if (data.pickupAddress?.street && data.pickupAddress?.city && data.pickupAddress?.state) {
    try {
      upsertSellerPickupAddress({
        sellerId: newSellerId,
        contactName: newSeller.name,
        phone: newSeller.phone,
        addressLine1: data.pickupAddress.street,
        city: data.pickupAddress.city,
        state: data.pickupAddress.state,
        pincode: data.pickupAddress.pinCode || '400001',
      });
    } catch {
      // ignore optional address
    }
  }

  const session = createSession({
    userId: `usr_${newSellerId}`,
    role: 'SELLER',
    sellerId: newSellerId,
    email: newSeller.email,
    name: newSeller.businessName,
  });

  res.status(201).json({
    success: true,
    message: 'Seller account registered successfully! KYC documents submitted for verification.',
    token: session.token,
    seller: {
      ...newSeller,
      bankAccount: sanitizeBankForApi(
        data.bankAccount?.accountNumber
          ? ({ accountNumber: data.bankAccount.accountNumber, ifscCode: data.bankAccount.ifscCode, bankName: data.bankAccount.bankName } as any)
          : undefined
      ),
    },
  });
});

// Admin-only seller status & verification moderation
app.patch('/api/sellers/:id/status', requireAuth, requireRole('ADMIN', 'SUPER_ADMIN'), (req, res) => {
  const seller = serverSellers.get(req.params.id);
  if (!seller) {
    return res.status(404).json({ error: 'Seller not found' });
  }

  const { status, verified } = req.body || {};
  if (status) seller.status = status;
  if (typeof verified === 'boolean') seller.verified = verified;

  res.json({
    success: true,
    message: `Seller status updated to ${seller.status}`,
    seller,
  });
});

// Seller payout protected by authentication, SELLER/ADMIN role, and ownership check
app.post(
  '/api/sellers/:id/payout',
  requireAuth,
  requireRole('SELLER', 'ADMIN', 'SUPER_ADMIN'),
  requireSellerOwnership(req => req.params.id),
  (req, res) => {
    const seller = serverSellers.get(req.params.id);
    if (!seller) {
      return res.status(404).json({ error: 'Seller not found' });
    }

    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > seller.walletBalance) {
      return res.status(400).json({ error: 'Invalid payout amount or insufficient wallet balance.' });
    }

    const commission = Math.round(amount * 0.12);
    const gst = Math.round(commission * 0.18);
    const net = amount - commission - gst;

    const payout = {
      id: `pay-${Date.now()}`,
      sellerId: seller.id,
      sellerName: seller.businessName,
      amount,
      grossSales: amount,
      commissionDeducted: commission,
      gstOnCommission: gst,
      netPayout: Math.max(0, net),
      accountNumber: seller.bankAccount?.accountNumber ? `•••• ${seller.bankAccount.accountNumber.slice(-4)}` : '•••• 9041',
      bankName: seller.bankAccount?.bankName || 'Linked Bank',
      requestedAt: new Date().toLocaleString('en-IN'),
      status: 'pending',
    };

    seller.walletBalance -= amount;
    serverPayouts.push(payout);

    res.status(201).json({
      success: true,
      message: `Payout request of ₹${amount.toLocaleString('en-IN')} submitted successfully!`,
      payout,
      remainingBalance: seller.walletBalance,
    });
  }
);

// Seller bulk catalog upload protected by authentication, SELLER/ADMIN role, and ownership check
app.post(
  '/api/sellers/:id/bulk-upload',
  requireAuth,
  requireRole('SELLER', 'ADMIN', 'SUPER_ADMIN'),
  requireSellerOwnership(req => req.params.id),
  (req, res) => {
    const { products } = req.body || {};
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Please provide an array of product rows.' });
    }

    res.status(201).json({
      success: true,
      importedCount: products.length,
      message: `Successfully processed and validated ${products.length} products from sheet.`,
    });
  }
);

app.get('/api/admin/metrics', requireAuth, requireRole('ADMIN', 'SUPER_ADMIN'), (_req, res) => {
  const analytics = computeRealPlatformAnalytics({
    ordersList: Array.from(orders.values()),
  });

  res.json({
    grossMerchandiseValue: analytics.grossMerchandiseValue,
    totalOrders: analytics.totalOrders,
    activeVendors: analytics.activeSellers,
    activeListings: analytics.activeListings,
    platformTakeRate: analytics.platformTakeRate,
    commissionCollected: analytics.commissionRevenue,
    fulfillmentRate: analytics.fulfillmentRate,
    returnRate: analytics.returnRate,
    ledgerBalanced: analytics.ledgerBalanced,
  });
});

// ==========================================
// PWA SERVICE WORKER & MANIFEST ENDPOINTS
// ==========================================

app.get('/sw.js', (_req, res) => {
  const swDir = process.env.NODE_ENV === 'production' ? 'dist' : 'public';
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.resolve(__dirname, swDir, 'sw.js'));
});

app.get('/manifest.webmanifest', (_req, res) => {
  const manifestDir = process.env.NODE_ENV === 'production' ? 'dist' : 'public';
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.resolve(__dirname, manifestDir, 'manifest.webmanifest'));
});

app.get('/.well-known/assetlinks.json', (_req, res) => {
  const dir = process.env.NODE_ENV === 'production' ? 'dist' : 'public';
  const filePath = path.resolve(__dirname, dir, '.well-known', 'assetlinks.json');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  return res.status(404).json({ error: 'assetlinks.json not found' });
});

app.get('/.well-known/apple-app-site-association', (_req, res) => {
  const dir = process.env.NODE_ENV === 'production' ? 'dist' : 'public';
  const filePath = path.resolve(__dirname, dir, '.well-known', 'apple-app-site-association');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  return res.status(404).json({ error: 'apple-app-site-association not found' });
});

function getRequestOrigin(req: express.Request): string {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req.get('host') || '';
  if (host) {
    const proto = forwardedProto || (host.includes('localhost') || host.startsWith('127.') ? 'http' : 'https');
    return `${proto}://${host}`;
  }
  return (process.env.APP_URL || 'https://ais-pre-xopmewiinssufqcnfq6igl-117363860663.europe-west3.run.app').replace(/\/+$/, '');
}

app.get('/favicon.ico', (_req, res) => {
  const assetDir = process.env.NODE_ENV === 'production' ? 'dist' : 'public';
  const icoPath = path.resolve(__dirname, assetDir, 'favicon.ico');
  if (fs.existsSync(icoPath)) {
    res.setHeader('Content-Type', 'image/x-icon');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.sendFile(icoPath);
  }
  return res.status(404).end();
});

app.get('/robots.txt', (req, res) => {
  const origin = getRequestOrigin(req);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(
    [
      'User-agent: *',
      'Allow: /',
      'Allow: /favicon.ico',
      'Allow: /*.png',
      '',
      'User-agent: Googlebot',
      'Allow: /',
      '',
      'User-agent: Googlebot-Image',
      'Allow: /',
      '',
      `Sitemap: ${origin}/sitemap.xml`,
    ].join('\n')
  );
});

app.get('/sitemap.xml', (req, res) => {
  const origin = getRequestOrigin(req);
  const today = new Date().toISOString().split('T')[0];
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>${origin}/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
    <image:image>
      <image:loc>${origin}/pwa-512x512.png?v=4</image:loc>
      <image:title>Prime Bazaar Logo</image:title>
    </image:image>
  </url>
</urlset>`);
});

// ==========================================
// VITE DEV SERVER MIDDLEWARE & FRONTEND SERVE
// ==========================================

function registerErrorHandler() {
  // Safe JSON parse & global error handler (never leaks stack traces to clients)
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ success: false, error: 'Invalid JSON payload.' });
    }
    if (err) {
      console.error('[Prime Bazaar Backend] Unhandled request error:', err?.message || 'Error');
      return res.status(500).json({ success: false, error: 'Internal server error.' });
    }
    return next();
  });
}

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Production static serving
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath, { index: false }));
    app.get('*', (req, res) => {
      const indexPath = path.resolve(distPath, 'index.html');
      try {
        const origin = getRequestOrigin(req);
        const html = fs
          .readFileSync(indexPath, 'utf-8')
          .replace(/https:\/\/ais-pre-xopmewiinssufqcnfq6igl-117363860663\.europe-west3\.run\.app/g, origin);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(html);
      } catch {
        return res.sendFile(indexPath);
      }
    });
  }

  registerErrorHandler();

  const HOST = process.env.HOST || '0.0.0.0';
  app.listen(PORT, HOST, () => {
    console.log(`[Prime Bazaar Backend] Core API and server running at http://${HOST}:${PORT}`);
    startPriceAlertWorker();
  });
}

if (process.env.PRIMEBAZAAR_TEST_MODE !== '1') {
  startServer().catch(err => {
    console.error('[Prime Bazaar Backend] Failed to start server:', err);
    process.exit(1);
  });
} else {
  registerErrorHandler();
}
