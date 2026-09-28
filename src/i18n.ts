// Translations — shared by the main process (imported) and both pages
// (required: renderer.ts and installer.ts are classic scripts, and an `import`
// would turn them into modules and break every onclick="…" handler).
//
// One JSON catalogue per language in src/i18n/, keyed by dotted names grouped
// by area ("projects.start", "settings.tabs.general"). English is the source of
// truth and the fallback: a key missing from a translation shows the English
// rather than the key, so a half-finished language still works.
//
// Plurals follow i18next's convention — "key_one", "key_other" (plus "_few",
// "_many" … where a language has them) — chosen by Intl.PluralRules for the
// current language when a {count} is passed.
//
// Values may contain inline markup only when the key ends in "_html"; those
// are the only ones that may go into innerHTML. Everything else is plain text.

import * as fs from 'fs';
import * as path from 'path';

export interface Language {
  code: string;
  /** In English, for the settings list's secondary line. */
  name: string;
  /** In itself — what someone looking for their language recognises. */
  native: string;
  /** What to tell an AI agent to reply in. */
  agentName: string;
}

export const LANGUAGES: Language[] = [
  { code: 'en', name: 'English', native: 'English', agentName: 'English' },
  { code: 'es', name: 'Spanish', native: 'Español', agentName: 'Spanish' },
  { code: 'pt', name: 'Portuguese', native: 'Português', agentName: 'Portuguese' },
  { code: 'fr', name: 'French', native: 'Français', agentName: 'French' },
  { code: 'de', name: 'German', native: 'Deutsch', agentName: 'German' },
  { code: 'zh-Hans', name: 'Chinese (Simplified)', native: '简体中文', agentName: 'Simplified Chinese' },
  { code: 'ja', name: 'Japanese', native: '日本語', agentName: 'Japanese' },
  // Hindi in Latin script, the way it is typed day to day. Code-switching with
  // English technical terms is natural here and the catalogue leans into it.
  { code: 'hi-Latn', name: 'Hinglish', native: 'Hinglish', agentName: 'Hinglish (Hindi written in Latin script, mixing English technical terms naturally)' }
];

/**
 * A test-only language: every string is the English one, bracketed, accented
 * and padded about a third longer. The suite switches to it and looks for any
 * visible text WITHOUT the brackets — which can only be text that never went
 * through t() — and for layouts that break when strings grow the way German
 * and French really do.
 */
export const PSEUDO = 'qps';

type Catalog = Record<string, string>;

const catalogs = new Map<string, Catalog>();
let current = 'en';

function catalogDir(): string {
  // dist/i18n.js → src/i18n. Both are shipped (package.json build.files).
  return path.join(__dirname, '..', 'src', 'i18n');
}

function load(code: string): Catalog {
  const cached = catalogs.get(code);
  if (cached) return cached;
  let catalog: Catalog = {};
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(catalogDir(), `${code}.json`), 'utf8'));
  } catch {
    // A missing or broken catalogue falls back to English, key by key.
  }
  catalogs.set(code, catalog);
  return catalog;
}

export function isLanguage(code: unknown): code is string {
  return typeof code === 'string' && (code === PSEUDO || LANGUAGES.some((l) => l.code === code));
}

export function setLanguage(code: string): void {
  current = isLanguage(code) ? code : 'en';
}

export function getLanguage(): string {
  return current;
}

/** The locale Intl should format numbers, dates and plurals for. */
export function intlLocale(code: string = current): string {
  if (code === PSEUDO) return 'en';
  // Hinglish formats like Indian English: 1,00,000 and dd/mm/yyyy.
  if (code === 'hi-Latn') return 'en-IN';
  return code;
}

/**
 * The closest supported language to an OS locale ("es-MX", "pt_BR.UTF-8",
 * "zh-CN"), for pre-selecting the first-run choice. Traditional Chinese is not
 * offered, so it falls back to English rather than being shown characters its
 * reader does not use.
 */
export function matchLanguage(locale: string | undefined): string {
  const tag = String(locale || '').replace('_', '-').split('.')[0]!.toLowerCase();
  if (!tag) return 'en';
  if (tag.startsWith('zh')) {
    return /(-hant|-tw|-hk|-mo)/.test(tag) ? 'en' : 'zh-Hans';
  }
  const base = tag.split('-')[0];
  if (base === 'hi') return 'hi-Latn';
  return LANGUAGES.some((l) => l.code === base) ? base! : 'en';
}

const PSEUDO_MAP: Record<string, string> = {
  a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú',
  c: 'ç', n: 'ñ', s: 'š', y: 'ý', z: 'ž'
};

function pseudo(text: string): string {
  // Accent letters but leave {placeholders} and <markup> intact.
  // <code> content is a command or a name, never translated, so it is left
  // exactly as it is — accenting it would pass text that must stay literal.
  const accented = text.replace(/(\{[^}]*\}|<code>[\s\S]*?<\/code>|<[^>]*>)|./gs, (m, keep) =>
    keep ? keep : (PSEUDO_MAP[m] || m));
  const pad = '·'.repeat(Math.max(1, Math.round(text.length * 0.33)));
  return `⟦${accented}${pad}⟧`;
}

function pick(catalog: Catalog, key: string, count: number | undefined, locale: string): string | undefined {
  if (count !== undefined) {
    let category = 'other';
    try { category = new Intl.PluralRules(intlLocale(locale)).select(count); } catch { /* 'other' */ }
    const plural = catalog[`${key}_${category}`] ?? catalog[`${key}_other`];
    if (plural !== undefined) return plural;
  }
  return catalog[key];
}

function interpolate(text: string, vars?: Record<string, unknown>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m);
}

/**
 * The string for `key` in the current language.
 *
 * `vars` fills {placeholders}. They are inserted as given — when the result is
 * going into innerHTML, escape user data (project names, host labels) before
 * passing it, exactly as before the text was translated.
 */
export function t(key: string, vars?: Record<string, unknown>): string {
  const count = typeof vars?.count === 'number' ? (vars.count as number) : undefined;
  if (current === PSEUDO) {
    const english = pick(load('en'), key, count, 'en');
    return english === undefined ? key : interpolate(pseudo(english), vars);
  }
  const text = pick(load(current), key, count, current)
    ?? pick(load('en'), key, count, 'en')
    ?? key;
  return interpolate(text, vars);
}

/** Every key in a language's catalogue, for the suite's completeness checks. */
export function catalogKeys(code: string): string[] {
  return Object.keys(load(code));
}

export function catalog(code: string): Record<string, string> {
  return { ...load(code) };
}

export function formatNumber(n: number): string {
  try { return new Intl.NumberFormat(intlLocale()).format(n); } catch { return String(n); }
}

export function formatDate(d: Date | string | number, options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }): string {
  try { return new Intl.DateTimeFormat(intlLocale(), options).format(new Date(d)); } catch { return String(d); }
}
