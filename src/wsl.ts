// Zeltro on Windows, inside WSL2.
//
// Zeltro is Docker plus bash, so on Windows it runs in a Linux distro under
// WSL2 and the GUI reaches it through wsl.exe — a host like any SSH host, just
// without the network in between. The CLI's install-windows.ps1 was the first
// version of this; the setup here follows it step for step, and the comments
// carry over what running it on real machines found.
//
// Pure pieces only: decoding what wsl.exe prints, building the command line,
// judging whether a machine can run WSL2, and remembering a setup that is
// waiting on a reboot. The processes themselves are started from main.ts, so
// the suite can test every decision here without Windows.

import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';

export const WSL_HOST_ID = 'wsl';
export const DEFAULT_DISTRO = 'Ubuntu-24.04';

export const CLI_INSTALLER_URL =
  'https://raw.githubusercontent.com/CaneBayComputers/zeltro-cli/master/install-ubuntu.sh';

/**
 * wsl.exe itself. ZELTRO_WSL_EXE replaces it — the suite points it at a stand-in
 * that runs the command on Linux, so the WSL host is exercised end to end
 * without a Windows machine.
 */
export function wslExe(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ZELTRO_WSL_EXE) return env.ZELTRO_WSL_EXE;
  return path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

// wsl.exe writes ITS OWN messages (-l, --install, --update, errors) as
// UTF-16LE, while a Linux program run through it writes UTF-8. Read as UTF-8,
// UTF-16 text has a NUL after every character: it prints correctly, because the
// NULs are invisible, but no regex ever matches it. The CLI's installer lost
// its hypervisor diagnostics to exactly that. So the encoding is detected from
// the bytes, not assumed.
function looksUtf16(buf: Buffer): boolean {
  const n = Math.min(buf.length, 512);
  if (n < 2) return false;
  if (buf[0] === 0xff && buf[1] === 0xfe) return true;   // BOM
  let oddNuls = 0;
  for (let i = 1; i < n; i += 2) if (buf[i] === 0) oddNuls++;
  return oddNuls >= Math.floor(n / 2) * 0.4;
}

export function decodeWslOutput(buf: Buffer): string {
  if (!buf || buf.length === 0) return '';
  const text = looksUtf16(buf) ? buf.toString('utf16le') : buf.toString('utf8');
  return text.replace(/^\uFEFF/, '').replace(/\0/g, '');
}

/**
 * The same, for output arriving in chunks. The encoding is decided by the first
 * chunk, and a UTF-16 character split across two chunks is carried over rather
 * than cut in half.
 */
export class WslStreamDecoder {
  private mode: 'utf8' | 'utf16' | null = null;
  private utf8 = new StringDecoder('utf8');
  private carry: Buffer = Buffer.alloc(0);

  write(chunk: Buffer): string {
    if (this.mode === null) this.mode = looksUtf16(chunk) ? 'utf16' : 'utf8';
    if (this.mode === 'utf8') return this.utf8.write(chunk).replace(/\0/g, '');
    let buf = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    const even = buf.length - (buf.length % 2);
    this.carry = buf.subarray(even);
    buf = buf.subarray(0, even);
    return buf.toString('utf16le').replace(/^\uFEFF/, '').replace(/\0/g, '');
  }
}

/**
 * Terminal escape codes out, and carriage-return progress lines made into
 * lines. The CLI's installers colour their output unconditionally — there is
 * no NO_COLOR in them — and a log pane is not a terminal.
 */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')     // OSC (titles, links)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')               // CSI (colours, cursor)
    .replace(/\x1b[@-Z\\-_]/g, '')                         // two-byte escapes
    .replace(/\r(?!\n)/g, '\n');
}

// ---------------------------------------------------------------------------
// Running things inside the distro
// ---------------------------------------------------------------------------

/**
 * Arguments that make wsl.exe run `script` with bash in the distro.
 *
 * --exec, so wsl.exe starts bash directly instead of handing the joined
 * arguments to the user's login shell, which would re-split and re-expand
 * them. The script travels as base64 because it then contains nothing any
 * layer — Node's Windows quoting, wsl.exe's argument parsing, bash — can
 * reinterpret, and `source <(…)` leaves stdin free for the program being run
 * (the CLI's installer learned that one: a script piped into bash is eaten by
 * the first `read`).
 */
export function wslArgs(distro: string, user: string, script: string): string[] {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  // Windows caps a command line at 32,767 characters.
  if (b64.length > 30000) throw new Error('Command too long to pass to WSL');
  return ['-d', distro, '-u', user, '--cd', '~', '--exec', 'bash', '-c',
    `source <(printf %s ${b64} | base64 -d)`];
}

/** Single-quoted for bash. */
export function shq(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Is `distro` among the names `wsl -l -q` printed? */
export function distroListed(listOutput: string, distro: string): boolean {
  return listOutput.split(/\r?\n/).map((l) => l.trim()).some((l) => l.toLowerCase() === distro.toLowerCase());
}

/**
 * The Linux account for a Windows user. Lowercase, since that is what useradd
 * accepts, and anything else Windows allows in a name (spaces, dots, accents)
 * stripped rather than passed to a shell.
 */
export function linuxUserName(windowsUser: string | undefined): string {
  const cleaned = String(windowsUser || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const name = /^[a-z_]/.test(cleaned) ? cleaned : `u${cleaned}`;
  return name.length >= 2 ? name.slice(0, 32) : 'zeltro';
}

// ---------------------------------------------------------------------------
// Can this machine run WSL2?
// ---------------------------------------------------------------------------

export interface BuildCheck {
  ok: boolean;
  build: number;
  /** 'Windows 10' | 'Windows 11' */
  edition: string;
  /** A catalogue key when not ok. */
  reason?: 'wsl.check.tooOldForWsl2' | 'wsl.check.tooOldForInstall';
}

/** From os.release() on Windows: "10.0.<build>". */
export function windowsBuild(release: string): number {
  const parts = String(release).split('.');
  return Number(parts[2]) || 0;
}

export function assessBuild(build: number): BuildCheck {
  const edition = build >= 22000 ? 'Windows 11' : 'Windows 10';
  // 18362 = Windows 10 1903, the first build with WSL2 at all.
  if (build < 18362) return { ok: false, build, edition, reason: 'wsl.check.tooOldForWsl2' };
  // 19041 = Windows 10 2004, the first with `wsl --install` and `wsl --update`.
  // Refused before anything is touched: an older machine would otherwise
  // enable the features, reboot, and only then fail.
  if (build < 19041) return { ok: false, build, edition, reason: 'wsl.check.tooOldForInstall' };
  return { ok: true, build, edition };
}

export interface VirtualizationFacts {
  hypervisor: boolean;
  vtFirmware: boolean;
  slat: boolean;
}

export interface VirtualizationCheck {
  ok: boolean;
  reason?: 'wsl.check.vtDisabled';
  warning?: 'wsl.check.noSlat';
}

// A running hypervisor is taken as the capability check, and the CPU flags are
// only read when there is none. Once a hypervisor runs, Windows is itself
// virtualized and can no longer see VT-x or SLAT, so they read False on
// machines where WSL2 works — an earlier version of the CLI's installer refused
// exactly those machines. The cost: inside a VM without nested SLAT this
// passes, and the failure comes from `wsl --install` instead, which
// classifyInstallFailure names.
export function assessVirtualization(f: VirtualizationFacts): VirtualizationCheck {
  if (f.hypervisor) return { ok: true };
  if (!f.vtFirmware) return { ok: false, reason: 'wsl.check.vtDisabled' };
  // SLAT is a warning, not a refusal: the flag is unreliable enough that
  // refusing on it would block machines that work.
  return f.slat ? { ok: true } : { ok: true, warning: 'wsl.check.noSlat' };
}

/**
 * Why `wsl --install -d …` failed, when the reason is one worth naming. The raw
 * WSL error blames firmware virtualization, which sends people into their BIOS
 * when the real cause is often a VM without nested SLAT.
 */
export function classifyInstallFailure(output: string): 'wsl.error.hypervisor' | 'wsl.error.download' | 'wsl.error.distroNotFound' | null {
  if (/HCS_E_HYPERV_NOT_INSTALLED|Second Level Address Translation|virtualization is not enabled/i.test(output)) {
    return 'wsl.error.hypervisor';
  }
  // WinINet's "couldn't reach the server" family (name not resolved, can't
  // connect, timed out, TLS failed, connection reset), network unreachable,
  // and the Store's own service being off: the download, not this PC.
  if (/WININET_E_|0x80072e[e-f][0-9a-f]|0x80072f[0-9a-f]{2}|0x800704cf|0x80070422/i.test(output)) {
    return 'wsl.error.download';
  }
  // The name isn't in the distro list this WSL reads. Microsoft's list has an
  // old half, which older WSL reads and which no longer names Ubuntu-24.04, and
  // a new half that current WSL reads: updating WSL fixes it (Oct 2026).
  if (/WSL_E_DISTRO_NOT_FOUND/i.test(output)) {
    return 'wsl.error.distroNotFound';
  }
  return null;
}

/**
 * Why WSL setup stopped, as a short label the usage report accepts: dots for
 * slashes ("Wsl/InstallDistro/0x80370102" → "Wsl.InstallDistro.0x80370102"),
 * nothing but letters, digits and ._+-, at most 40 characters.
 */
export function wslReason(code: string): string {
  return String(code || 'unknown').replace(/\//g, '.').replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 40) || 'unknown';
}

/** UAC declined, as Start-Process reports it. */
export function uacDeclined(output: string): boolean {
  return /canceled by the user|cancelled by the user|0x800704C7/i.test(output);
}

// ---------------------------------------------------------------------------
// Remembering where setup got to
// ---------------------------------------------------------------------------

// Enabling the Windows features needs a reboot, and setup continues on the
// next launch of the app. A file in the app's own settings folder rather than
// the CLI's RunOnce key: nothing to clean up if it is abandoned, and it resumes
// inside the app where the rest of setup is shown.

export interface WslHostRecord {
  distro: string;
  user: string;
  zeltroPath?: string | undefined;
}

export interface WslSetupState {
  /** 'reboot': features enabled, waiting on a restart. */
  stage: 'reboot';
  distro: string;
  user: string;
  gitName?: string;
  gitEmail?: string;
  /** When Windows last booted, as of the request (ms since epoch). */
  bootedAt: number;
}

export interface WslFiles {
  host: string;
  setup: string;
}

export function wslFiles(userData: string): WslFiles {
  return { host: path.join(userData, 'wsl-host.json'), setup: path.join(userData, 'wsl-setup.json') };
}

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function readWslHost(files: WslFiles): WslHostRecord | null {
  const h = readJson(files.host);
  return h && typeof h.distro === 'string' && typeof h.user === 'string' ? h : null;
}

export function writeWslHost(files: WslFiles, host: WslHostRecord | null): void {
  if (host) fs.writeFileSync(files.host, JSON.stringify(host, null, 2), { mode: 0o600 });
  else fs.rmSync(files.host, { force: true });
}

export function readSetupState(files: WslFiles): WslSetupState | null {
  const s = readJson(files.setup);
  return s && s.stage === 'reboot' && typeof s.distro === 'string' ? s : null;
}

export function writeSetupState(files: WslFiles, state: WslSetupState | null): void {
  if (state) fs.writeFileSync(files.setup, JSON.stringify(state, null, 2), { mode: 0o600 });
  else fs.rmSync(files.setup, { force: true });
}

/**
 * Has Windows restarted since `state` was written? Boot time is derived from
 * uptime, which drifts by a second or two between readings, so anything within
 * a minute counts as the same boot.
 */
export function rebootedSince(state: WslSetupState, bootedAtNow: number): boolean {
  return bootedAtNow - state.bootedAt > 60_000;
}

// --- What the installer already did -----------------------------------------
//
// The Windows installer is per-machine, so it runs as administrator, and on a
// fresh install it does the admin-only part of setup (packaging/
// windows-prepare.ps1): the two Windows features and the WSL runtime. It leaves
// what it found in resources/windows-prepare.json, read here.

export interface WindowsPrepare {
  /** When the installer ran (ms since epoch). */
  at: number;
  virtualization: 'on' | 'off' | 'hypervisor' | 'unknown';
  features: 'already' | 'enabled' | 'failed';
  /** Turning the features on needs a Windows restart. */
  restart: boolean;
  wslUpdate: 'current' | 'updated' | 'failed';
  /** An error code only, e.g. 0x800F0922 or Wsl/…; '' when none. */
  error: string;
}

const PREPARE_VALUES: Record<string, string[]> = {
  virtualization: ['on', 'off', 'hypervisor', 'unknown'],
  features: ['already', 'enabled', 'failed'],
  wslUpdate: ['current', 'updated', 'failed']
};

export function parseWindowsPrepare(text: string): WindowsPrepare | null {
  let p: any;
  try { p = JSON.parse(String(text).replace(/^﻿/, '')); } catch { return null; }
  if (!p || typeof p.at !== 'number') return null;
  const pick = (key: string) => (PREPARE_VALUES[key]!.includes(p[key]) ? p[key] : key === 'virtualization' ? 'unknown' : 'failed');
  return {
    at: p.at,
    virtualization: pick('virtualization'),
    features: pick('features'),
    restart: p.restart === true,
    wslUpdate: pick('wslUpdate'),
    error: typeof p.error === 'string' ? p.error.slice(0, 80) : ''
  } as WindowsPrepare;
}

/**
 * What the installer leaves the app to do. `prepared`: the admin-only part is
 * done, so setup needs no administrator permission. `restartPending`: it turned
 * the features on and Windows hasn't restarted since.
 */
export function prepareStatus(prep: WindowsPrepare | null, bootedAtNow: number): { prepared: boolean; restartPending: boolean } {
  if (!prep) return { prepared: false, restartPending: false };
  return {
    prepared: prep.features !== 'failed' && prep.wslUpdate !== 'failed',
    restartPending: prep.restart && bootedAtNow <= prep.at
  };
}
