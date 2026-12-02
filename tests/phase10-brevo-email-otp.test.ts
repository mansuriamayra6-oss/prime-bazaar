import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import http from 'http';

process.env.PRIMEBAZAAR_TEST_MODE = '1';

const { app, setBrevoEmailOtpHookForTesting } = await import('../server');
const { sharedOtpStore, issueOtpChallenge } = await import('../src/server/otpService');

let server: http.Server;
let baseUrl = '';

async function requestJson(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: any;
  } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  let bodyPayload: string | undefined;
  if (options.body !== undefined) {
    bodyPayload = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: bodyPayload,
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as any;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

beforeEach(() => {
  sharedOtpStore.clear();
  setBrevoEmailOtpHookForTesting(null);
});

afterAll(async () => {
  sharedOtpStore.clear();
  setBrevoEmailOtpHookForTesting(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('Phase 10: Brevo Email OTP Dispatch & Verification Flow', () => {
  test('rejects malformed email addresses before attempting Brevo dispatch', async () => {
    let hookCalls = 0;
    setBrevoEmailOtpHookForTesting(async () => {
      hookCalls += 1;
      return { success: true, messageId: '<noop@test>', transport: 'smtp' };
    });

    const badRes = await requestJson('/api/auth/send-otp', {
      method: 'POST',
      body: { email: 'not-a-valid-email@' },
    });
    expect(badRes.status).toBe(400);
    expect(badRes.data.success).toBe(false);
    expect(hookCalls).toBe(0);
  });

  test('dispatches 6-digit Brevo email OTP, verifies with case/whitespace normalization, and enforces single-use replay protection', async () => {
    let sentCode = '';
    let sentTo = '';
    setBrevoEmailOtpHookForTesting(async ({ toEmail, otpCode }) => {
      sentTo = toEmail;
      sentCode = otpCode;
      return { success: true, messageId: '<msg_otp_1@primebazaar.test>', transport: 'smtp' };
    });

    const sendRes = await requestJson('/api/auth/send-otp', {
      method: 'POST',
      body: {
        email: '  Customer.Verify@Example.COM  ',
        recipientName: 'Verify Shopper',
      },
    });
    expect(sendRes.status).toBe(200);
    expect(sendRes.data.success).toBe(true);
    expect(sendRes.data.channel).toBe('email');
    expect(sendRes.data.provider).toBe('brevo');
    expect(sentTo).toBe('customer.verify@example.com');
    expect(/^\d{6}$/.test(sentCode)).toBe(true);

    // Verify with spaced OTP and mixed-case email
    const spacedOtp = `${sentCode.slice(0, 3)} ${sentCode.slice(3)}`;
    const verifyRes = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      body: {
        email: 'Customer.Verify@Example.COM',
        otp: spacedOtp,
        name: 'Verify Shopper',
      },
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.data.success).toBe(true);
    expect(verifyRes.data.emailVerified).toBe(true);
    expect(typeof verifyRes.data.token).toBe('string');
    expect(verifyRes.data.user.email).toBe('customer.verify@example.com');
    expect(verifyRes.data.user.role).toBe('CUSTOMER');

    // Replay of same OTP must fail cleanly
    const replayRes = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      body: {
        email: 'customer.verify@example.com',
        otp: sentCode,
      },
    });
    expect(replayRes.status).toBe(400);
    expect(replayRes.data.success).toBe(false);
  });

  test('prioritizes verified email identity when prefilled seller phone is also sent during onboarding', async () => {
    let sentCode = '';
    setBrevoEmailOtpHookForTesting(async ({ otpCode }) => {
      sentCode = otpCode;
      return { success: true, messageId: '<msg_onboard@primebazaar.test>', transport: 'api' };
    });

    const newEmail = `fresh_brand_${Date.now()}@example.com`;
    const sendRes = await requestJson('/api/auth/send-otp', {
      method: 'POST',
      body: {
        phone: '+91 98450 12849', // seller-1 prefilled default in SellerRegistrationModal
        email: newEmail,
        recipientName: 'New Artisan',
      },
    });
    expect(sendRes.status).toBe(200);
    expect(sendRes.data.success).toBe(true);

    const verifyRes = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      body: {
        phone: '+91 98450 12849',
        email: newEmail,
        otp: sentCode,
        name: 'New Artisan',
      },
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.data.success).toBe(true);
    expect(verifyRes.data.user.email).toBe(newEmail);
    expect(verifyRes.data.user.role).toBe('CUSTOMER');
  });

  test('handles rapid resend race, does not store OTP when Brevo fails, enforces attempt limit, and expires old codes', async () => {
    // 1. Failed Brevo dispatch does not save challenge
    setBrevoEmailOtpHookForTesting(async () => ({
      success: false,
      transport: 'smtp',
      isUnauthorizedIp: true,
      outboundIp: '203.0.113.10',
      error: '525 Unauthorized IP',
    }));

    const failSend = await requestJson('/api/auth/send-otp', {
      method: 'POST',
      body: { email: 'blocked@example.com' },
    });
    expect(failSend.status).toBe(200);
    expect(failSend.data.success).toBe(false);
    expect(failSend.data.deliveryFailed).toBe(true);
    expect(sharedOtpStore.has('blocked@example.com')).toBe(false);

    // 2. Rapid resend preserves previous valid code for email delivery race
    const sentCodes: string[] = [];
    setBrevoEmailOtpHookForTesting(async ({ otpCode }) => {
      sentCodes.push(otpCode);
      return { success: true, messageId: `<msg_${sentCodes.length}>`, transport: 'smtp' };
    });

    await requestJson('/api/auth/send-otp', { method: 'POST', body: { email: 'race@example.com' } });
    await requestJson('/api/auth/send-otp', { method: 'POST', body: { email: 'race@example.com' } });
    expect(sentCodes.length).toBe(2);

    const raceVerify = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: 'race@example.com', otp: sentCodes[0] },
    });
    expect(raceVerify.status).toBe(200);
    expect(raceVerify.data.success).toBe(true);

    // 3. Brute-force attempt lockout after 5 bad guesses
    await requestJson('/api/auth/send-otp', { method: 'POST', body: { email: 'lock@example.com' } });
    const realCode = sentCodes[2];
    const wrongCode = realCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      const badTry = await requestJson('/api/auth/verify-otp', {
        method: 'POST',
        body: { email: 'lock@example.com', otp: wrongCode },
      });
      expect(badTry.status).toBe(400);
    }
    const afterLock = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: 'lock@example.com', otp: realCode },
    });
    expect(afterLock.status).toBe(400);
    expect(afterLock.data.error).toContain('request a verification OTP first');

    // 4. Expired challenge is rejected cleanly
    issueOtpChallenge({
      channel: 'email',
      email: 'expired@example.com',
      code: '654321',
      ttlMs: -1000,
    });
    const expRes = await requestJson('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: 'expired@example.com', otp: '654321' },
    });
    expect(expRes.status).toBe(400);
    expect(expRes.data.error).toContain('expired');
  });

  test('/api/v1/auth/verify-otp verifies 6-digit Brevo email OTPs cleanly', async () => {
    let v1Code = '';
    setBrevoEmailOtpHookForTesting(async ({ otpCode }) => {
      v1Code = otpCode;
      return { success: true, messageId: '<msg_v1@primebazaar.test>', transport: 'smtp' };
    });

    await requestJson('/api/auth/send-otp', {
      method: 'POST',
      body: { email: 'v1verify@example.com' },
    });

    const v1Verify = await requestJson('/api/v1/auth/verify-otp', {
      method: 'POST',
      body: { email: 'v1verify@example.com', otp: v1Code },
    });
    expect(v1Verify.status).toBe(200);
    expect(v1Verify.data.success).toBe(true);
    expect(v1Verify.data.emailVerified).toBe(true);
    expect(typeof v1Verify.data.token).toBe('string');
  });
});
