// Commercial license keys (Shawn, 2026-09-28).
//
// Zeltro is free for personal use; commercial use needs a lifetime license,
// one per business. A key looks like zeltro-gui-key-<32 letters/digits>, the
// prefix chosen so a key pasted somewhere public is recognisable at a glance
// and can be disabled.
//
// The license server (CaneBayComputers/zeltro-license) answers a check with a
// payload signed by its Ed25519 key. The app holds only the public half, so it
// can trust a stored answer offline until the answer's expires_at — the server
// sets that 30 days out, and the app asks again about weekly.
//
// Nothing here stops the app from working. An unlicensed copy is the free,
// personal-use copy: it shows the license panel, and that is all.
//
// Pure pieces only, so the suite can test them without a server; main.ts does
// the storage and the network.

import * as crypto from 'crypto';

export const KEY_PATTERN = /^zeltro-gui-key-[A-Za-z0-9]{32}$/;
export const RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

export function normaliseKey(input: string): string {
  return String(input || '').trim();
}

export function looksLikeKey(input: string): boolean {
  return KEY_PATTERN.test(normaliseKey(input));
}

/** The last characters, for showing which key is in use without showing it. */
export function keyHint(key: string): string {
  const k = normaliseKey(key);
  return k.length >= 4 ? `…${k.slice(-4)}` : '';
}

export interface LicensePayload {
  status: 'valid' | 'disabled' | 'invalid';
  licensee: string;
  license_type: string;
  install_id: string;
  key_last4: string;
  issued_at: string;
  expires_at: string;
}

export interface SignedAnswer {
  payload: string;
  signature: string;
}

// An Ed25519 public key as the server prints it (32 raw bytes, base64) wrapped
// in the SPKI header Node's crypto wants.
function publicKeyObject(base64Raw: string): crypto.KeyObject {
  const raw = Buffer.from(base64Raw, 'base64');
  if (raw.length !== 32) throw new Error('License public key must be 32 bytes');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

/**
 * The payload of a server answer, or null if it was not signed by the license
 * server, or was issued for a different install. Signature first: nothing in an
 * unverified payload is looked at.
 */
export function verifyAnswer(answer: SignedAnswer | null | undefined, publicKey: string,
                             installId: string): LicensePayload | null {
  if (!answer || typeof answer.payload !== 'string' || typeof answer.signature !== 'string' || !publicKey) return null;
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(answer.payload, 'utf8'), publicKeyObject(publicKey),
      Buffer.from(answer.signature, 'base64'));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    const p = JSON.parse(answer.payload) as LicensePayload;
    if (p.install_id !== installId) return null;
    return p;
  } catch {
    return null;
  }
}

export type LicenseState =
  | { kind: 'none' }
  | { kind: 'licensed'; licensee: string; hint: string; expiresAt: string }
  | { kind: 'disabled'; hint: string }
  | { kind: 'invalid'; hint: string }
  | { kind: 'unverified'; hint: string };

/** What the app shows, from a stored key and the last verified answer. */
export function licenseState(key: string, payload: LicensePayload | null, now: number): LicenseState {
  if (!key) return { kind: 'none' };
  const hint = keyHint(key);
  if (!payload) return { kind: 'unverified', hint };
  if (payload.status === 'disabled') return { kind: 'disabled', hint };
  if (payload.status !== 'valid') return { kind: 'invalid', hint };
  // A valid answer is good until it expires; past that, it needs checking again.
  if (Date.parse(payload.expires_at) < now) return { kind: 'unverified', hint };
  return { kind: 'licensed', licensee: payload.licensee, hint, expiresAt: payload.expires_at };
}

/** Is it time to ask the server again? */
export function dueForCheck(lastCheckedAt: number, now: number): boolean {
  return !lastCheckedAt || now - lastCheckedAt > RECHECK_MS;
}
