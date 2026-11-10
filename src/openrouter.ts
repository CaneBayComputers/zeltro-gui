// "Sign in with OpenRouter": OpenRouter's OAuth PKCE flow, which gives the app
// an API key on the person's own OpenRouter account, billed to their own
// credits. Zeltro never sees a password or a card, and sells nothing: people
// buy credit from OpenRouter, on its website (Shawn, Nov 2026: Zeltro's free
// starter credit runs out, then this; reselling OpenRouter credit is against
// OpenRouter's terms).
//
// https://openrouter.ai/docs/use-cases/oauth-pkce
//   1. open https://openrouter.ai/auth?callback_url=…&code_challenge=…&code_challenge_method=S256
//   2. OpenRouter sends the browser back to the callback with ?code=…
//   3. POST https://openrouter.ai/api/v1/auth/keys {code, code_verifier, code_challenge_method} → {key}
// Localhost callbacks are allowed on any port. Codes last 10 minutes and work once.
//
// Pure pieces only, so the suite can test them; main.ts runs the callback
// server and the exchange.

import * as crypto from 'crypto';

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_KEYS_URL = 'https://openrouter.ai/api/v1/auth/keys';
export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
export const CALLBACK_PATH = '/callback';
/** OpenRouter's codes last 10 minutes; nobody is still signing in after that. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export interface Pkce { verifier: string; challenge: string; state: string }

export function newPkce(random: (n: number) => Buffer = crypto.randomBytes): Pkce {
  const verifier = b64url(random(32));
  return {
    verifier,
    challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
    state: b64url(random(16))
  };
}

export function authUrl(port: number, pkce: Pkce): string {
  const u = new URL(OPENROUTER_AUTH_URL);
  u.searchParams.set('callback_url', `http://localhost:${port}${CALLBACK_PATH}`);
  u.searchParams.set('code_challenge', pkce.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('state', pkce.state);
  return u.toString();
}

/**
 * What the browser brought back to the callback: the code, or why not. The
 * state must be ours (a page elsewhere can point a browser at localhost too).
 */
export function readCallback(requestUrl: string, state: string):
    { code: string } | { error: 'not_callback' | 'state' | 'no_code' } {
  let u: URL;
  try { u = new URL(requestUrl, 'http://localhost'); } catch { return { error: 'not_callback' }; }
  if (u.pathname !== CALLBACK_PATH) return { error: 'not_callback' };
  // A wrong state is refused. A missing one is allowed: the code is only good
  // with this sign-in's verifier anyway (PKCE), and the docs don't promise
  // OpenRouter sends state back.
  const back = u.searchParams.get('state');
  if (back !== null && back !== state) return { error: 'state' };
  const code = u.searchParams.get('code') || '';
  return code ? { code } : { error: 'no_code' };
}

export function exchangeBody(code: string, pkce: Pkce): string {
  return JSON.stringify({ code, code_verifier: pkce.verifier, code_challenge_method: 'S256' });
}

/** The key from the exchange's answer, or '' when there isn't one. */
export function keyFromExchange(status: number, body: string): string {
  if (status < 200 || status >= 300) return '';
  try {
    const key = JSON.parse(body)?.key;
    // Keys look like sk-or-v1-…; only the shape is checked, not the prefix.
    return typeof key === 'string' && /^\S{20,}$/.test(key) ? key : '';
  } catch { return ''; }
}
