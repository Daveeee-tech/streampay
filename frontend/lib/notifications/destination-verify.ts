import { createHash, randomInt } from "node:crypto";
import type { Subscription, WebPushConfig } from "./types.ts";

interface PendingPhoneChallenge {
  codeHash: string;
  expiresAt: number;
  attempts: number;
}

const phoneChallenges = new Map<string, PendingPhoneChallenge>();
const verifiedPhones = new Set<string>();

function phoneKey(address: string, phoneNumber: string): string {
  return `${address}:${phoneNumber.trim()}`;
}

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export function isValidE164Phone(phoneNumber: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(phoneNumber.trim());
}

/**
 * Issues a 6-digit SMS verification code challenge for `(address, phoneNumber)`.
 * The caller must send `code` via a configured SmsProvider and only claim
 * delivery when the provider accepts it; tests can inspect `code`.
 */
export function issuePhoneVerificationCode(
  address: string,
  phoneNumber: string,
  ttlSeconds = 600
): { phoneNumber: string; expiresAt: number; code: string } {
  const normalized = phoneNumber.trim();
  if (!isValidE164Phone(normalized)) {
    throw new Error("Phone number must be in E.164 format (e.g. +15551234567).");
  }
  const code = String(randomInt(100_000, 1_000_000));
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  phoneChallenges.set(phoneKey(address, normalized), {
    codeHash: hashCode(code),
    expiresAt,
    attempts: 0,
  });
  return { phoneNumber: normalized, expiresAt, code };
}

export function verifyPhoneCode(
  address: string,
  phoneNumber: string,
  code: string
): { verified: boolean; reason?: string } {
  const normalized = phoneNumber.trim();
  const key = phoneKey(address, normalized);
  const pending = phoneChallenges.get(key);
  if (!pending) {
    return { verified: false, reason: "No pending phone verification challenge." };
  }
  const now = Math.floor(Date.now() / 1000);
  if (now >= pending.expiresAt) {
    phoneChallenges.delete(key);
    return { verified: false, reason: "Verification code has expired." };
  }
  if (pending.attempts >= 5) {
    phoneChallenges.delete(key);
    return { verified: false, reason: "Too many failed verification attempts." };
  }
  pending.attempts += 1;
  if (hashCode(code.trim()) !== pending.codeHash) {
    return { verified: false, reason: "Invalid verification code." };
  }
  phoneChallenges.delete(key);
  verifiedPhones.add(key);
  return { verified: true };
}

/** Drops a pending code (e.g. when the SMS carrying it could not be sent). */
export function cancelPhoneVerificationCode(address: string, phoneNumber: string): void {
  phoneChallenges.delete(phoneKey(address, phoneNumber));
}

export function isPhoneVerified(address: string, phoneNumber: string): boolean {
  return verifiedPhones.has(phoneKey(address, phoneNumber));
}

export function markPhoneVerifiedForTest(address: string, phoneNumber: string): void {
  verifiedPhones.add(phoneKey(address, phoneNumber));
}

export function clearDestinationVerifications(): void {
  phoneChallenges.clear();
  verifiedPhones.clear();
}

function decodeBase64UrlLength(value: string): number {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, "base64").length;
}

/**
 * Validates Web Push endpoint URL (HTTPS) and subscription keys (p256dh >= 65 B, auth >= 16 B).
 */
export function validateWebPushKeys(config: WebPushConfig): { valid: boolean; reason?: string } {
  try {
    const parsed = new URL(config.endpoint);
    if (parsed.protocol !== "https:") {
      return { valid: false, reason: "Web Push endpoint must use HTTPS." };
    }
  } catch {
    return { valid: false, reason: "Invalid Web Push endpoint URL." };
  }

  if (!config.keys?.p256dh || !config.keys?.auth) {
    return { valid: false, reason: "Web Push requires both p256dh and auth keys." };
  }
  const p256dhLen = decodeBase64UrlLength(config.keys.p256dh);
  const authLen = decodeBase64UrlLength(config.keys.auth);
  if (p256dhLen < 65) {
    return { valid: false, reason: "Invalid Web Push p256dh key length." };
  }
  if (authLen < 16) {
    return { valid: false, reason: "Invalid Web Push auth key length." };
  }
  return { valid: true };
}

export function isDestinationVerified(sub: Subscription): boolean {
  if (sub.channel === "sms") {
    const phone = sub.config.sms?.phoneNumber;
    return Boolean(sub.destinationVerified && phone && isPhoneVerified(sub.address, phone));
  }
  if (sub.channel === "web_push") {
    const push = sub.config.web_push;
    return Boolean(sub.destinationVerified && push && validateWebPushKeys(push).valid);
  }
  return true;
}
