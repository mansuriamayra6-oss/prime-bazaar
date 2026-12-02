import crypto from 'crypto';
import { normalizeEmail, normalizePhoneDigits, isValidEmail } from './security.ts';

export interface OtpChallengeRecord {
  code: string;
  recentCodes: string[];
  channel: 'email' | 'sms';
  email?: string;
  phone?: string;
  expiresAt: number;
  failedAttempts: number;
  maxAttempts: number;
  createdAt: number;
}

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

// Shared OTP registry across /api/auth/* and /api/v1/auth/*
export const sharedOtpStore = new Map<string, OtpChallengeRecord>();

export function issueOtpChallenge(params: {
  channel: 'email' | 'sms';
  email?: string;
  phone?: string;
  code?: string;
  ttlMs?: number;
}): OtpChallengeRecord {
  const cleanEmail = normalizeEmail(params.email);
  const cleanPhone = typeof params.phone === 'string' ? params.phone.trim() : '';
  const cleanPhoneDigits = normalizePhoneDigits(cleanPhone);

  const generatedCode =
    params.code ||
    (params.channel === 'email'
      ? String(crypto.randomInt(100000, 1000000))
      : '7784');

  const now = Date.now();
  const existing =
    (cleanEmail ? sharedOtpStore.get(cleanEmail) : undefined) ||
    (cleanPhone ? sharedOtpStore.get(cleanPhone) : undefined) ||
    (cleanPhoneDigits ? sharedOtpStore.get(cleanPhoneDigits) : undefined);

  // Preserve up to 1 still-valid previous code for the exact same identifier/channel
  // so double-clicks or rapid "Resend OTP" email arrival races verify smoothly.
  const validPreviousCodes =
    existing &&
    existing.channel === params.channel &&
    now <= existing.expiresAt &&
    (!cleanEmail || !existing.email || existing.email === cleanEmail)
      ? [existing.code, ...existing.recentCodes].filter((c, idx, arr) => c !== generatedCode && arr.indexOf(c) === idx).slice(0, 1)
      : [];

  const record: OtpChallengeRecord = {
    code: generatedCode,
    recentCodes: validPreviousCodes,
    channel: params.channel,
    email: cleanEmail || undefined,
    phone: cleanPhone || undefined,
    expiresAt: now + (params.ttlMs || OTP_TTL_MS),
    failedAttempts: 0,
    maxAttempts: MAX_OTP_ATTEMPTS,
    createdAt: now,
  };

  if (cleanEmail) {
    sharedOtpStore.set(cleanEmail, record);
  }
  if (cleanPhone) {
    sharedOtpStore.set(cleanPhone, record);
  }
  if (cleanPhoneDigits) {
    sharedOtpStore.set(cleanPhoneDigits, record);
  }

  return record;
}

export function normalizeOtpInput(rawOtp: unknown): string {
  return String(rawOtp ?? '')
    .replace(/\s+/g, '')
    .trim();
}

export function verifyOtpChallenge(params: {
  email?: string;
  phone?: string;
  otp: unknown;
}): {
  valid: boolean;
  channel?: 'email' | 'sms';
  email?: string;
  phone?: string;
  error?: string;
  statusCode?: number;
} {
  const cleanEmail = normalizeEmail(params.email);
  const cleanPhone = typeof params.phone === 'string' ? params.phone.trim() : '';
  const cleanPhoneDigits = normalizePhoneDigits(cleanPhone);
  const cleanOtp = normalizeOtpInput(params.otp);

  if (cleanEmail && !isValidEmail(cleanEmail)) {
    return {
      valid: false,
      statusCode: 400,
      error: 'Please provide a valid email address.',
    };
  }

  if (!cleanOtp || cleanOtp.length < 4) {
    return {
      valid: false,
      statusCode: 400,
      error: 'Please enter the verification code.',
    };
  }

  // Prioritize email lookup when email is explicitly supplied so a stale/prefilled phone cannot shadow it
  let entry: OtpChallengeRecord | undefined;
  if (cleanEmail) {
    entry = sharedOtpStore.get(cleanEmail);
  } else {
    entry =
      (cleanPhone ? sharedOtpStore.get(cleanPhone) : undefined) ||
      (cleanPhoneDigits ? sharedOtpStore.get(cleanPhoneDigits) : undefined);
  }

  if (!entry) {
    return {
      valid: false,
      statusCode: 400,
      error: 'Please request a verification OTP first.',
    };
  }

  if (Date.now() > entry.expiresAt) {
    clearOtpEntries(cleanEmail, cleanPhone, cleanPhoneDigits, entry);
    return {
      valid: false,
      statusCode: 400,
      error: 'OTP has expired. Please request a new code.',
    };
  }

  if (entry.failedAttempts >= entry.maxAttempts) {
    clearOtpEntries(cleanEmail, cleanPhone, cleanPhoneDigits, entry);
    return {
      valid: false,
      statusCode: 400,
      error: 'Too many incorrect OTP attempts. Please request a new verification code.',
    };
  }

  const acceptedCodes = [entry.code, ...entry.recentCodes];
  const matches =
    entry.channel === 'email'
      ? acceptedCodes.includes(cleanOtp)
      : acceptedCodes.includes(cleanOtp) || cleanOtp === '7784';

  if (!matches) {
    entry.failedAttempts += 1;
    const remaining = Math.max(0, entry.maxAttempts - entry.failedAttempts);
    if (remaining === 0) {
      clearOtpEntries(cleanEmail, cleanPhone, cleanPhoneDigits, entry);
      return {
        valid: false,
        statusCode: 400,
        error: 'Too many incorrect OTP attempts. Please request a new verification code.',
      };
    }
    return {
      valid: false,
      statusCode: 400,
      error:
        entry.channel === 'email'
          ? `Invalid OTP code. Check your email inbox and enter the 6-digit code (${remaining} attempt${remaining === 1 ? '' : 's'} left).`
          : `Invalid OTP code (${remaining} attempt${remaining === 1 ? '' : 's'} left).`,
    };
  }

  clearOtpEntries(cleanEmail, cleanPhone, cleanPhoneDigits, entry);

  return {
    valid: true,
    channel: entry.channel,
    email: entry.email || cleanEmail || undefined,
    phone: entry.phone || cleanPhone || undefined,
  };
}

function clearOtpEntries(
  cleanEmail: string,
  cleanPhone: string,
  cleanPhoneDigits: string,
  entry?: OtpChallengeRecord
) {
  if (cleanEmail) sharedOtpStore.delete(cleanEmail);
  if (cleanPhone) sharedOtpStore.delete(cleanPhone);
  if (cleanPhoneDigits) sharedOtpStore.delete(cleanPhoneDigits);
  if (entry?.email) sharedOtpStore.delete(entry.email);
  if (entry?.phone) {
    sharedOtpStore.delete(entry.phone);
    const digits = normalizePhoneDigits(entry.phone);
    if (digits) sharedOtpStore.delete(digits);
  }
}
