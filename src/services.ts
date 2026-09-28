// Where the app reports to: the license server, error reports (Bugsink,
// Sentry-compatible) and usage counts (Umami).
//
// The production addresses go in PRODUCTION when those services are deployed.
// Until then, and for testing against local copies, each can be set by
// environment variable or by services.json in the settings folder. An empty
// address switches that service off: no license checks, no reports.

import * as fs from 'fs';
import * as path from 'path';

export interface Services {
  /** POST endpoint of the license server's verify API. */
  licenseUrl: string;
  /** The license server's Ed25519 public key, base64 of the 32 raw bytes. */
  licensePublicKey: string;
  /** Sentry-style DSN for error reports: https://<key>@<host>/<project>. */
  errorsDsn: string;
  /** Umami base URL, e.g. https://stats.zeltro.build. */
  usageUrl: string;
  /** Umami website id for the app. */
  usageSite: string;
}

const PRODUCTION: Services = {
  licenseUrl: '',
  licensePublicKey: '',
  errorsDsn: '',
  usageUrl: '',
  usageSite: ''
};

const ENV: Record<keyof Services, string> = {
  licenseUrl: 'ZELTRO_LICENSE_URL',
  licensePublicKey: 'ZELTRO_LICENSE_PUBLIC_KEY',
  errorsDsn: 'ZELTRO_ERRORS_DSN',
  usageUrl: 'ZELTRO_USAGE_URL',
  usageSite: 'ZELTRO_USAGE_SITE'
};

export function loadServices(userData: string, env: NodeJS.ProcessEnv = process.env): Services {
  let file: Partial<Services> = {};
  try { file = JSON.parse(fs.readFileSync(path.join(userData, 'services.json'), 'utf8')); } catch { /* none */ }
  const out = { ...PRODUCTION };
  for (const k of Object.keys(ENV) as Array<keyof Services>) {
    const v = env[ENV[k]] ?? (typeof file[k] === 'string' ? file[k] : undefined);
    if (typeof v === 'string') out[k] = v.trim();
  }
  return out;
}
