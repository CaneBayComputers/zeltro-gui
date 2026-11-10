// Usage counts and error reports (Shawn, 2026-09-28: required, and part of the
// terms accepted on first run — not a setting).
//
// What goes out, and only after the terms are accepted:
//   usage   which features are used: an event name and a few small, fixed
//           fields (framework or app slug from the public catalogue, agent
//           name, counts). Sent to Umami.
//   errors  uncaught errors from both processes: type, message and stack,
//           with the app version, OS and language. Sent to Bugsink in the
//           Sentry envelope format. Also every error and warning the app
//           shows (Shawn, 2026-10-22: be liberal), and for a failed setup,
//           project or install, the output the person saw, scrubbed.
// Both carry an install id, a random UUID made on first run (never derived
// from the hardware, the username or the hostname).
//
// What never goes out: project names, file contents, prompts, keys, hostnames,
// paths, usernames. Everything that leaves is passed through scrub() first,
// because an error message can carry any of those: a path in an ENOENT, a
// hostname in a connection error, a key in a failed request.
//
// Pure pieces here; main.ts does the sending.

import * as crypto from 'crypto';

// Longest first, so a home path is replaced before a bare username inside it.
export interface ScrubOptions { home?: string; user?: string; redact?: string[] }

export function scrub(text: string, opts: ScrubOptions = {}): string {
  let s = String(text ?? '');
  // Names only this report knows: a project name, a Git name, a Linux account.
  for (const r of [...(opts.redact || [])].sort((a, b) => b.length - a.length)) {
    if (r && r.length > 2) s = s.split(r).join('<redacted>');
  }
  if (opts.home) s = s.split(opts.home).join('~');
  s = s
    // Home folders on each platform, whoever's they are.
    .replace(/\/home\/[^/\s'"]+/g, '/home/~')
    .replace(/\/Users\/[^/\s'"]+/g, '/Users/~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"]+/g, 'C:\\Users\\~')
    .replace(/\\\\wsl(?:\.localhost|\$)\\[^\s'"]+/gi, '\\\\wsl\\~')
    // Keys and tokens: ours first, then the common shapes.
    .replace(/zeltro-gui-key-[A-Za-z0-9]+/g, 'zeltro-gui-key-<redacted>')
    .replace(/\b(sk|pk|rk)[-_](?:live|test|proj|or|ant)?[-_]?[A-Za-z0-9_-]{12,}/g, '<key>')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '<key>')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '<key>')
    // A long run counts as a token only with a digit in it, so error codes like
    // Wsl/Service/CreateInstance/CreateVm/HCS_E_HYPERV_NOT_INSTALLED survive.
    .replace(/\b(?:[A-Fa-f0-9]{32,}|(?=[A-Za-z_/+-]*\d)[A-Za-z0-9+/_-]{40,}={0,2})\b/g, '<token>')
    // People and machines.
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b(https?|ssh|wss?):\/\/[^\s/'"]+/gi, '$1://<host>')
    .replace(/\b[a-z0-9-]+@[a-z0-9.-]+(?=[:\s'"]|$)/gi, '<user>@<host>')
    // Bare machine names, as in "getaddrinfo ENOTFOUND build-server.lan".
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:lan|local|home|internal|intranet|corp|localdomain|com|net|org|io|dev|build|app|cloud)\b/gi, '<host>');
  if (opts.user && opts.user.length > 2) s = s.split(opts.user).join('<user>');
  // Any other file path could name a project or a client (projects live
  // anywhere), so it goes too. The app's own files stay: they are where the
  // bug is, and name nothing of the user's.
  // Only where a path can start, not mid-word as in Wsl/InstallDistro/….
  s = s.replace(/(?<![A-Za-z0-9_.-])(?:[A-Za-z]:\\|~[\\/]|\/)(?:[^\s'"():<>,]+[\\/])*[^\s'"():<>,]*/g,
    (m) => (/app\.asar|[\\/](?:dist|resources)[\\/]|node_modules|^\/\/?$/.test(m) ? m : '<path>'));
  return s;
}

export interface ErrorInfo {
  type: string;
  message: string;
  stack?: string | undefined;
  process: 'main' | 'renderer';
  /** Shown to the person and handled, not a crash. */
  handled?: boolean;
  level?: 'error' | 'warning';
  /** What the person saw with it, such as a command's output. Scrubbed; the last 8000 characters go. */
  details?: string | undefined;
  /** An email the person typed in to be answered at (a report from the app's form). Kept as typed. */
  contact?: string | undefined;
}

interface Frame { function?: string; filename?: string; lineno?: number; colno?: number; in_app?: boolean }

// V8 stack lines, innermost last as Sentry wants. Paths are cut to the part
// inside the app, which says where without saying whose machine.
export function parseStack(stack: string | undefined): Frame[] {
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const line of stack.split('\n').slice(1, 40)) {
    const m = line.match(/^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/);
    if (!m) continue;
    const file = m[2]!.replace(/\\/g, '/');
    const inApp = /\/(dist|src)\//.test(file) && !/node_modules/.test(file);
    frames.push({
      function: m[1] || '<anonymous>',
      filename: file.replace(/^.*?\/((?:app\.asar\/)?(?:dist|src|node_modules)\/)/, '$1'),
      lineno: Number(m[3]), colno: Number(m[4]), in_app: inApp
    });
  }
  return frames.reverse();
}

export interface ReportContext {
  installId: string;
  release: string;
  platform: string;
  arch: string;
  osVersion: string;
  language: string;
}

export interface ParsedDsn { endpoint: string; key: string }

export function parseDsn(dsn: string): ParsedDsn | null {
  const m = String(dsn || '').match(/^(https?):\/\/([^@]+)@([^/]+)\/(.+)$/);
  if (!m) return null;
  return { endpoint: `${m[1]}://${m[3]}/api/${m[4]}/envelope/`, key: m[2]! };
}

/** A Sentry envelope for one error, scrubbed. */
export function errorEnvelope(err: ErrorInfo, ctx: ReportContext, scrubOpts: ScrubOptions): string {
  const eventId = crypto.randomUUID().replace(/-/g, '');
  const event = {
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: 'javascript',
    level: err.level || 'error',
    release: `zeltro-gui@${ctx.release}`,
    environment: 'production',
    user: { id: ctx.installId, ...(err.contact && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(err.contact) ? { email: err.contact.slice(0, 200) } : {}) },
    tags: { process: err.process, platform: ctx.platform, arch: ctx.arch, language: ctx.language, handled: String(!!err.handled) },
    contexts: { os: { name: ctx.platform, version: ctx.osVersion }, app: { app_version: ctx.release } },
    exception: {
      values: [{
        type: scrub(err.type || 'Error', scrubOpts).slice(0, 200),
        value: scrub(err.message || '', scrubOpts).slice(0, 2000),
        stacktrace: { frames: parseStack(err.stack ? scrub(err.stack, scrubOpts) : undefined) },
        mechanism: { type: err.handled ? 'shown' : 'onerror', handled: !!err.handled }
      }]
    },
    ...(err.details ? { extra: { details: scrub(err.details, scrubOpts).slice(-8000) } } : {})
  };
  const header = { event_id: eventId, sent_at: new Date().toISOString() };
  const itemHeader = { type: 'event' };
  return `${JSON.stringify(header)}\n${JSON.stringify(itemHeader)}\n${JSON.stringify(event)}\n`;
}

// Usage events carry only these, and only as short plain values. A field not
// listed is dropped: an accidental project name cannot ride along in a new one.
const ALLOWED_FIELDS = new Set([
  'version', 'platform', 'arch', 'language', 'theme', 'method', 'framework', 'app', 'database',
  'agent', 'host_kind', 'action', 'step', 'result', 'count', 'hosts_local', 'hosts_ssh', 'hosts_wsl',
  'licensed', 'event', 'reason', 'days_since_install'
]);

export function usageData(data: Record<string, unknown> = {}): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!ALLOWED_FIELDS.has(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string' && /^[A-Za-z0-9._+-]{0,40}$/.test(v)) out[k] = v;
  }
  return out;
}

const EVENT_NAME = /^[a-z][a-z0-9_]{1,39}$/;

/** The Umami /api/send body for one event, or null if the name is not a plain one. */
export function usageEvent(name: string, data: Record<string, unknown>, site: string, ctx: ReportContext): object | null {
  if (!EVENT_NAME.test(name) || !site) return null;
  return {
    type: 'event',
    payload: {
      website: site,
      hostname: 'app.zeltro.build',
      language: ctx.language,
      url: `/app/${name}`,
      title: 'Zeltro',
      name,
      // install_id: Umami's own session id rotates, so without it one person
      // coming back looks like several strangers.
      data: { ...usageData(data), version: ctx.release, platform: ctx.platform, install_id: ctx.installId }
    }
  };
}
