// Where the app reports to: the license server, error reports (Bugsink,
// Sentry-compatible) and usage counts (Umami).
//
// The production addresses go in PRODUCTION when those services are deployed.
// Until then, and for testing against local copies, each address can be set by
// environment variable or by services.json in the settings folder. An empty
// address switches that service off: no license checks, no reports.
//
// The license server's PUBLIC KEY is the exception. It is built in, and a
// packaged build ignores any override of it: otherwise anyone could point the
// app at a server of their own, signing with a key of their own, and "license"
// themselves. With the key fixed, a license server's address can still be
// changed for testing, since its answers are worthless unless signed by the
// real private key. Development runs (not packaged) may still override the
// key, which is how the suite tests against a throwaway one.

import * as fs from 'fs';
import * as path from 'path';

export interface Services {
  /** POST endpoint of the license server's verify API. */
  licenseUrl: string;
  /** The license server's Ed25519 public key, base64 of the 32 raw bytes. */
  licensePublicKey: string;
  /** Sentry-style DSN for error reports: https://<key>@<host>/<project>. */
  errorsDsn: string;
  /** Umami base URL, e.g. https://stats.zeltro.ai. */
  usageUrl: string;
  /** Umami website id for the app. */
  usageSite: string;
  /**
   * The free starter credit's API on the license server: the app POSTs
   * {starterUrl}/claim, and the answer names the proxy's address for the AI's
   * format. Empty: the "on us" screen isn't offered.
   */
  starterUrl: string;
}

const PRODUCTION: Services = {
  // All on the EC2 box (2026-09-29): the license server (/var/www/zeltro-license),
  // and Umami and Bugsink for usage counts and error reports (/opt/zeltro-telemetry).
  licenseUrl: 'https://license.zeltro.ai/api/v1/licenses/verify',
  // The production signing key's public half (zeltro-license, 2026-09-28). The
  // private half is in CREDENTIALS.md and must be the one the deployed server uses.
  licensePublicKey: 'ygP7E6vb5aekoHiI3nOvLqJF8EzTwc2DbCW1JvofvLk=',
  errorsDsn: 'https://dcb5b430b231412ea62cfb37607ffc32@errors.zeltro.ai/1',
  usageUrl: 'https://stats.zeltro.ai',
  usageSite: '4fe14e02-aee7-48e4-8074-8ec99256ac90',
  // zeltro-license 892bd5f (Nov 2026). Its own switch decides whether a claim is
  // granted; while it's off, claims answer 503 "disabled" and the app moves on.
  starterUrl: 'https://license.zeltro.ai/api/v1/starter'
};

const ENV: Record<keyof Services, string> = {
  licenseUrl: 'ZELTRO_LICENSE_URL',
  licensePublicKey: 'ZELTRO_LICENSE_PUBLIC_KEY',
  errorsDsn: 'ZELTRO_ERRORS_DSN',
  usageUrl: 'ZELTRO_USAGE_URL',
  usageSite: 'ZELTRO_USAGE_SITE',
  starterUrl: 'ZELTRO_STARTER_URL'
};

export function loadServices(userData: string, env: NodeJS.ProcessEnv = process.env, packaged = false): Services {
  let file: Partial<Services> = {};
  try { file = JSON.parse(fs.readFileSync(path.join(userData, 'services.json'), 'utf8')); } catch { /* none */ }
  // Only a packaged build reports to production. A development run (npm run
  // dev, the suite, a script) would otherwise land in the real stats and error
  // list; it reports nowhere unless pointed somewhere by env or services.json.
  const out: Services = packaged
    ? { ...PRODUCTION }
    : { licenseUrl: '', licensePublicKey: PRODUCTION.licensePublicKey, errorsDsn: '', usageUrl: '', usageSite: '', starterUrl: '' };
  for (const k of Object.keys(ENV) as Array<keyof Services>) {
    if (k === 'licensePublicKey' && packaged) continue;
    const v = env[ENV[k]] ?? (typeof file[k] === 'string' ? file[k] : undefined);
    if (typeof v === 'string') out[k] = v.trim();
  }
  return out;
}
