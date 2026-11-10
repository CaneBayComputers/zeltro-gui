import { CLI_BIN, PRODUCT, CLI_CONFIG_DIR } from './branding';
import { t, setLanguage, getLanguage, isLanguage, matchLanguage, intlLocale, LANGUAGES } from './i18n';
import { prepareUserData } from './userdata';
import { loadServices, Services } from './services';
import {
  looksLikeKey, normaliseKey, verifyAnswer, licenseState, dueForCheck, SignedAnswer, LicenseState
} from './license';
import { pickerScript, cancelPickScript, clearMarkScript, PickerLabels, PickedElement } from './element-picker';
import { scrub, errorEnvelope, parseDsn, usageEvent, ErrorInfo, ReportContext } from './telemetry';
import {
  WSL_HOST_ID, DEFAULT_DISTRO, CLI_INSTALLER_URL, WslHostRecord, WslFiles, WslStreamDecoder,
  wslExe, wslArgs, shq, stripAnsi, decodeWslOutput, distroListed, linuxUserName, windowsBuild,
  assessBuild, assessVirtualization, classifyInstallFailure, uacDeclined, wslReason, wslFiles, readWslHost,
  writeWslHost, readSetupState, writeSetupState, rebootedSince, parseWindowsPrepare, prepareStatus,
  WindowsPrepare
} from './wsl';
import {
  newPkce, authUrl, readCallback, exchangeBody, keyFromExchange, OPENROUTER_KEYS_URL, SIGN_IN_TIMEOUT_MS
} from './openrouter';
import { parseGhAuthJson, parseGhAuthText } from './github';
import { app, BrowserWindow, ipcMain, dialog, IpcMainInvokeEvent, Menu, shell, safeStorage, webContents, clipboard } from 'electron';
import * as path from 'path';
import { spawn, spawnSync, ChildProcess, execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';

// One settings folder, whichever way Zeltro was installed — see userdata.ts.
// The test suite passes its own --user-data-dir, which is left alone.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const { dir } = prepareUserData(app.getPath('appData'), fs);
  app.setPath('userData', dir);
}

// Windows groups taskbar buttons and matches pinned shortcuts by this id. The
// installer's shortcuts carry the appId; without the same id here, a running
// Zeltro showed as a second, separate taskbar icon beside its own pin.
if (process.platform === 'win32') app.setAppUserModelId('com.canebaycomputers.zeltro');

// Debug log file path
const debugLogPath: string = path.join(os.tmpdir(), 'zeltro-gui-debug.log');

// Debug logging function
function debugLog(message: string, data: any = null): void {
  const timestamp: string = new Date().toISOString();
  const logEntry: string = `[${timestamp}] ${message}${data ? '\n' + JSON.stringify(data, null, 2) : ''}\n`;
  
  // Console log for immediate viewing
  console.log(message, data || '');
  
  // Only write to file if in debug mode (--dev flag)
  if (process.argv.includes('--dev')) {
    try {
      // Overwrite file each time (not append)
      if (!fs.existsSync(debugLogPath)) {
        fs.writeFileSync(debugLogPath, '=== ZELTRO GUI DEBUG LOG ===\n');
      }
      fs.appendFileSync(debugLogPath, logEntry);
    } catch (error) {
      console.error('Failed to write debug log:', error);
    }
  }
}

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  // Clear debug log at startup
  if (process.argv.includes('--dev')) {
    try {
      fs.writeFileSync(debugLogPath, '=== ZELTRO GUI DEBUG LOG ===\n');
      debugLog('Debug logging initialized', { logPath: debugLogPath });
    } catch (error) {
      console.error('Failed to initialize debug log:', error);
    }
  }

  // --no-focus: open without stealing focus, and try to come up behind whatever
  // the user is working in. Meant for automated/background launches (the e2e
  // harness passes it) so a test run does not grab the keyboard mid-sentence.
  // A normal double-click launch still focuses, which is what people expect.
  const noFocus: boolean = process.argv.includes('--no-focus');

  mainWindow = new BrowserWindow({
    width: 2000,
    height: 1200,
    // Render offscreen first, then decide how to present it.
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      // The app preview above each session's terminal (renderer.ts). Locked
      // down by the will-attach-webview handler below.
      webviewTag: true,
      additionalArguments: process.argv.includes('--dev') ? ['--debug-mode'] : []
    },
    icon: path.join(__dirname, '../assets/icon.png'),
    title: 'Zeltro',
    // Electron's default window background is WHITE, and it shows through on
    // any frame the page has not painted. That is what the splash animation was
    // exposing: six images changing opacity forces enough compositing that
    // Chromium occasionally presents the window before the page, and the whole
    // screen flashes white.
    //
    // I first blamed mix-blend-mode and removing it helped — fewer layers, so
    // fewer dropped frames — but it was treating the symptom. The window has
    // always been able to flash; the animation only made it frequent enough to
    // notice.
    //
    // Matches the default theme's --bg-primary so the base colour is never a
    // colour the app does not use.
    backgroundColor: '#0f0f23'
  });

  // The dock in its own window (renderer.ts, openPopout): the only window the
  // page may open. Anything else it tries to open goes to the real browser.
  mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === 'zeltro-dock' && (url === '' || url === 'about:blank')) {
      return { action: 'allow', overrideBrowserWindowOptions: {
        width: 640, height: 900, autoHideMenuBar: true, title: 'Zeltro', backgroundColor: '#0f0f23',
        icon: path.join(__dirname, '../assets/icon.png')
      } };
    }
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // It goes when the main window does, so the app doesn't stay open behind it.
  mainWindow.on('closed', () => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.close();
  });

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;

    if (!noFocus) {
      mainWindow.show();
      return;
    }

    // showInactive presents the window without activating it — no focus steal.
    mainWindow.showInactive();
    mainWindow.blur();

    // Stacking order is the window manager's call and Electron has no
    // "send to back", so on X11 ask the WM directly. Best-effort by design:
    // if neither tool is installed the window simply stays where it is,
    // unfocused, which is the part that actually matters.
    //
    // The `below` state has to be added and then REMOVED. Adding it drops the
    // window to the bottom; leaving it set makes that permanent, so the window
    // stays behind everything else even after the user clicks it — which is
    // worse than the problem being solved. Clearing the state afterwards keeps
    // the position without keeping the rule. `demands_attention` goes too:
    // that is the taskbar highlight, and a background launch should not be
    // asking for attention at all.
    if (process.platform === 'linux') {
      const title = 'Zeltro';
      const wm = (state: string) =>
        `xdotool search --name '${title}' set_window --urgency 0 2>/dev/null; ` +
        `wmctrl -r '${title}' -b ${state} 2>/dev/null`;

      setTimeout(() => {
        const lower = spawn('sh', ['-c', wm('add,below')], { stdio: 'ignore' });
        lower.on('error', () => { /* no wmctrl/xdotool; nothing to do */ });
      }, 120);

      // Clear the rule the moment the user actually clicks the window, not on
      // a timer. A timer either fires too early (the window drifts back up the
      // stack) or leaves the state set (the window is stuck behind everything
      // forever). Tying it to focus gives both halves: it opens underneath
      // everything and behaves like a normal window as soon as it is wanted.
      mainWindow.once('focus', () => {
        const clear = spawn('sh', ['-c', wm('remove,below,demands_attention')], { stdio: 'ignore' });
        clear.on('error', () => { /* as above */ });
      });
    }
  });

  buildAppMenu();

  // Ctrl+scroll anywhere the page did not claim it (the terminal claims it for
  // its own text size). Electron reports the request and applies nothing, so
  // it goes through the same setting as the menu.
  mainWindow.webContents.on('zoom-changed', (_e, direction) => sendUiZoom(direction === 'in' ? 1 : -1));

  // Check if Zeltro CLI is installed and configured
  const zeltroStatus: string = checkZeltroStatus();
  debugLog('Zeltro status check result', { status: zeltroStatus, platform: process.platform });

  // Windows has no native Zeltro: it is Docker plus bash scripts. This
  // installer page installs and configures a CLI on THIS machine, which cannot
  // succeed there, so Windows goes straight to the dashboard. Zeltro on the PC
  // itself runs in WSL2, set up from the dashboard as the "This PC (WSL)" host
  // (see wsl.ts); other machines are added as SSH hosts.
  if (process.platform === 'win32') {
    debugLog('Loading index.html - Windows runs Zeltro in WSL or on SSH hosts, not natively');
    mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  } else if (zeltroStatus === 'not-installed') {
    debugLog('Loading installer.html - Zeltro not installed');
    mainWindow.loadFile(path.join(__dirname, '..', 'src', 'installer.html'));
  } else if (zeltroStatus === 'not-configured') {
    debugLog('Loading installer.html - Zeltro not configured');
    mainWindow.loadFile(path.join(__dirname, '..', 'src', 'installer.html'));
  } else {
    debugLog('Loading index.html - Zeltro ready');
    mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  }

  // Open DevTools in development
  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }
}

type ZeltroStatus = 'configured' | 'not-configured' | 'not-installed';

// Zeltro's machine-wide config. Written by `zeltro configure`; the CLI reads it
// from this fixed path, so there is nothing to search for.
// The CLI's configuration, written by `zeltro configure`.
function zeltroEnvPath(): string {
  return '/etc/zeltro-cli/.env';
}

// Installed location of the CLI itself. Only used as a fallback when `zeltro`
// is not on PATH (a .desktop launch, say). Whichever directory exists is the
// real one.
const ZELTRO_CLI_DIR_CANDIDATES = [
  '/usr/local/share/zeltro-cli',
  '/opt/zeltro-cli'
];

function zeltroCliDir(): string {
  return ZELTRO_CLI_DIR_CANDIDATES.find((d) => fs.existsSync(d)) || ZELTRO_CLI_DIR_CANDIDATES[0]!;
}

const ZELTRO_CLI_DIR = zeltroCliDir();

// Where `zeltro` actually is, as an argv pair.
//
// Bare spawn(CLI_BIN) only works when the launching environment has the CLI on
// PATH. A shell has it; a .desktop launcher started by the panel does not, and
// a packaged install therefore failed with "spawn zeltro ENOENT" for every
// command while working perfectly from a terminal. Resolving it here means each
// call site gets the same answer instead of one of them having a fallback.
//
// Deliberately not cached. It is a handful of stat calls at human frequency,
// and a cache would make the resolution untestable — the first call would fix
// the answer before any test could vary the environment.
// Find an executable without trusting PATH.
//
// A .desktop launch on Linux has no /usr/local/bin, and a macOS app launched
// from Finder has no /opt/homebrew/bin — Homebrew adds that in ~/.zprofile,
// which a GUI launch never sources. Both are silent: the command simply is not
// found, and whatever depended on it degrades without saying why.
function resolveBinary(name: string): string | null {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [
    // PATH first, so a dev or user-installed copy wins the way it would in a
    // shell, then the locations a GUI launch cannot see.
    ...pathDirs.map((dir) => path.join(dir, name)),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    `/opt/homebrew/bin/${name}`
  ];

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not there, or not executable — keep looking.
    }
  }
  return null;
}

function resolveZeltro(): { command: string; prefix: string[] } {
  const found = resolveBinary(CLI_BIN);
  if (found) return { command: found, prefix: [] };

  // Last resort: the CLI's own entry script, run through bash so it does not
  // need its executable bit.
  // Re-read the directory rather than trusting the value captured at load: an
  // install can flip while the app is running, which is precisely what happened
  // here.
  for (const dir of ZELTRO_CLI_DIR_CANDIDATES) {
    const shipped = path.join(dir, 'src', CLI_BIN);
    if (fs.existsSync(shipped)) {
      return { command: 'bash', prefix: [shipped] };
    }
  }

  // Nothing found. Return the bare name so the failure is the familiar ENOENT
  // rather than something invented here.
  return { command: CLI_BIN, prefix: [] };
}

// Terminal emulators that can be told "run this command", in the order worth
// trying. Each entry is the flag that precedes the command, because they do not
// agree: -e takes a command, --  takes the rest of the argv, and gnome-terminal
// wants both. Ordered so a desktop's own terminal wins over a stray xterm.
const TERMINAL_EMULATORS: Array<{ bin: string; args: (cmd: string[]) => string[] }> = [
  { bin: 'x-terminal-emulator', args: (c) => ['-e', ...c] },
  { bin: 'gnome-terminal',      args: (c) => ['--', ...c] },
  { bin: 'konsole',             args: (c) => ['-e', ...c] },
  { bin: 'xfce4-terminal',      args: (c) => ['-e', c.join(' ')] },
  { bin: 'mate-terminal',       args: (c) => ['--', ...c] },
  { bin: 'kitty',               args: (c) => [...c] },
  { bin: 'alacritty',           args: (c) => ['-e', ...c] },
  { bin: 'xterm',               args: (c) => ['-e', ...c] }
];

// Hand a command to the user's own terminal emulator.
//
// The shell keeps running after the command exits (`exec bash` style) so a
// finished agent does not take its output with it — the whole reason someone
// picks a system terminal is to keep the scrollback.
ipcMain.handle('open-system-terminal', async (
  _event: IpcMainInvokeEvent,
  cwd: string,
  command: string,
  args: string[] = []
): Promise<{ ok: boolean; error?: string }> => {
  const resolved = resolveIfZeltro(command, args);
  const quoted = [resolved.command, ...resolved.args]
    .map((part) => `'${part.replace(/'/g, `'\\''`)}'`)
    .join(' ');
  const inner = ['bash', '-lc', `cd ${JSON.stringify(cwd)} && ${quoted}; exec bash`];

  if (process.platform === 'darwin') {
    try {
      const script = `tell application "Terminal" to do script ${JSON.stringify(`cd ${cwd} && ${quoted}`)}`;
      spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' }).unref();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }

  for (const emulator of TERMINAL_EMULATORS) {
    const found = resolveOnPath(emulator.bin);
    if (!found) continue;

    try {
      const child = spawn(found, emulator.args(inner), { detached: true, stdio: 'ignore' });
      child.unref();
      debugLog('Opened system terminal', { emulator: found, cwd, command, args });
      return { ok: true };
    } catch (error) {
      debugLog('System terminal failed to start', { emulator: found, error });
      // Installed but unusable — keep going rather than giving up on the rest.
    }
  }

  return { ok: false, error: 'no terminal emulator found' };
});

function resolveOnPath(bin: string): string | null {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Next directory.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// SSH host profiles
//
// A Zeltro installation on another machine. Stored in the main process rather
// than localStorage because the executor lives here — the renderer only edits
// them.
//
// No secrets are stored: a profile holds a PATH to a private key, never a key
// or a password. Anything requiring a passphrase or a password is out of scope
// deliberately; key-based auth is what the executor will use.
// ---------------------------------------------------------------------------

// A credential: who to log in as and how. Separate from the host so one set of
// details can serve several machines — which is the common case here, where the
// same account and key reach every box.
interface SshCredential {
  id: string;
  label: string;
  user: string;
  authType: 'key' | 'password';
  /** Absolute path, chosen with a file picker rather than typed. */
  keyPath?: string;
  /**
   * safeStorage ciphertext, base64. Never the password itself, and never sent
   * back to the renderer once saved — the UI shows whether one is set, not what
   * it is.
   */
  secret?: string;
}

interface SshProfile {
  id: string;
  label: string;
  host: string;
  port: number;
  /** Which credential to log in with. */
  credentialId?: string;
  // Kept for profiles written before credentials existed. Migrated on read;
  // never written again.
  user?: string;
  keyPath?: string;
  // Resolved by the connection test, editable in the form. Not a fixed path,
  // because it genuinely varies: the four script installers put zeltro at
  // /usr/local/bin -> /usr/local/share/zeltro-cli, while the .deb puts it at
  // /usr/bin -> /opt/zeltro-cli, deliberately so the two can coexist. Hardcoding
  // one would make a .deb install report "command not found", which — given a
  // non-interactive PATH — is indistinguishable from "Zeltro is not installed".
  zeltroPath?: string;
}

function sshProfilesPath(): string {
  return path.join(app.getPath('userData'), 'ssh-hosts.json');
}

interface SshStore {
  credentials: SshCredential[];
  hosts: SshProfile[];
}

// Read the store, migrating the old shape if that is what is on disk.
//
// The original format was a bare array of hosts, each carrying its own user and
// keyPath. Those become one credential per distinct (user, keyPath) pair, so two
// hosts sharing an account end up sharing a credential rather than duplicating
// it. Migration happens on read and is written back on the next save, so an
// existing setup keeps working without anyone re-entering anything.
function readSshStore(): SshStore {
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(sshProfilesPath(), 'utf8'));
  } catch {
    // Absent or unreadable: nothing configured is a normal state, not an error.
    return { credentials: [], hosts: [] };
  }

  if (parsed && Array.isArray(parsed.hosts)) {
    return {
      credentials: Array.isArray(parsed.credentials) ? parsed.credentials : [],
      hosts: parsed.hosts
    };
  }

  if (!Array.isArray(parsed)) return { credentials: [], hosts: [] };

  const credentials: SshCredential[] = [];
  const hosts: SshProfile[] = parsed.map((old: any) => {
    const user = old.user || '';
    const keyPath = old.keyPath || '';
    let cred = credentials.find((c) => c.user === user && c.keyPath === keyPath);
    if (!cred) {
      cred = {
        id: `cred-${credentials.length + 1}`,
        label: keyPath ? `${user} (key)` : user,
        user,
        authType: 'key',
        keyPath
      };
      credentials.push(cred);
    }
    return {
      id: old.id, label: old.label, host: old.host, port: old.port,
      credentialId: cred.id, zeltroPath: old.zeltroPath
    };
  });
  debugLog('Migrated SSH hosts to the credential model',
    { hosts: hosts.length, credentials: credentials.length });
  return { credentials, hosts };
}

/** Hosts only. Most callers want these and do not care about credentials. */
function readSshProfiles(): SshProfile[] {
  return readSshStore().hosts;
}

/** The credential a host logs in with, or null if it names one that is gone. */
function credentialFor(profile: SshProfile): SshCredential | null {
  const store = readSshStore();
  return store.credentials.find((c) => c.id === profile.credentialId) || null;
}

// Build the ssh2 connection options for a host.
//
// Shared by the connection test and the executor. Two auth paths existing in two
// places is how one of them ends up supporting passwords and the other not.
function connectOptionsFor(profile: SshProfile): {
  options?: any; error?: string; stage?: string;
} {
  const cred = credentialFor(profile);
  if (!cred) {
    return { error: t('sys.ssh.noCredential'), stage: 'credential' };
  }

  const base = {
    host: profile.host,
    port: profile.port || 22,
    username: cred.user,
    readyTimeout: 10000,
    keepaliveInterval: 20000
  };

  if (cred.authType === 'password') {
    const password = decryptSecret(cred.secret);
    if (!password) {
      // A credential set to password auth with nothing stored would otherwise
      // fail as a rejected login, sending someone to check the wrong thing.
      return { error: t('sys.ssh.noPassword', { label: cred.label }), stage: 'credential' };
    }
    return { options: { ...base, password } };
  }

  if (!cred.keyPath) {
    return { error: t('sys.ssh.noKey', { label: cred.label }), stage: 'credential' };
  }
  try {
    const privateKey = fs.readFileSync(cred.keyPath.replace(/^~/, os.homedir()));
    const passphrase = decryptSecret(cred.secret);
    return { options: passphrase ? { ...base, privateKey, passphrase } : { ...base, privateKey } };
  } catch (error) {
    // Distinguished from a connection failure: the fix is a different path, not
    // a different host.
    return { error: t('sys.ssh.cannotReadKey', { detail: (error as Error).message }), stage: 'key' };
  }
}

// Store a secret using the OS credential store where there is one, and plainly
// where there is not.
//
// safeStorage.encryptString THROWS when encryption is unavailable — it does not
// return something weaker. Measured on this workstation: isEncryptionAvailable()
// is false and the backend is basic_text even with --password-store forced, so
// saving a password failed outright with "Encryption is not available".
//
// Refusing to save would be worse than saving plainly. The file is already mode
// 0600 in the user's home, which is exactly the protection an unencrypted
// private key in ~/.ssh has — and that is how most people already store the
// credential this replaces. The UI says which of the two it got.
//
// Marked with a prefix so reading knows how it was written, rather than
// guessing from whether decryption happens to fail.
function encryptSecret(plain: string): string {
  if (!plain) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64');
    }
  } catch {
    // Fall through: a store that claims to be available can still refuse.
  }
  return 'plain:' + Buffer.from(plain, 'utf8').toString('base64');
}

function decryptSecret(secret: string | undefined): string {
  if (!secret) return '';
  try {
    if (secret.startsWith('plain:')) {
      return Buffer.from(secret.slice(6), 'base64').toString('utf8');
    }
    const body = secret.startsWith('enc:') ? secret.slice(4) : secret;
    return safeStorage.decryptString(Buffer.from(body, 'base64'));
  } catch {
    return '';
  }
}

// --- AI profiles -------------------------------------------------------------
//
// Named agent setups the renderer lets people pick per session. Stored here,
// not in the renderer, because a profile can carry an API key: it is encrypted
// on disk like SSH secrets and never sent back to the page. At launch it is
// turned into environment variables on whichever host runs the session.
//
// "host-default" is not stored — it is the absence of a profile, meaning the
// host's own `zeltro ai-set` configuration.

// The application menu, in the current language. Rebuilt whenever the
// language changes, since a menu cannot relabel itself. Role items get explicit
// labels: Electron's own are English on Linux and Windows.
function buildAppMenu(): void {
  const L = (key: string) => t(`menu.${key}`);
  const template: any[] = [
    {
      label: L('file'),
      submenu: [
        { label: L('newProject'), accelerator: 'CmdOrCtrl+N',
          click: () => { mainWindow?.webContents.executeJavaScript('createNewProject()'); } },
        { label: L('cloneProject'), accelerator: 'CmdOrCtrl+Shift+N',
          click: () => { mainWindow?.webContents.executeJavaScript('cloneProject()'); } },
        { type: 'separator' },
        { label: L('quit'), accelerator: process.platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Q',
          click: () => { app.quit(); } }
      ]
    },
    {
      label: L('edit'),
      submenu: [
        { role: 'undo', label: L('undo') },
        { role: 'redo', label: L('redo') },
        { type: 'separator' },
        { role: 'cut', label: L('cut') },
        { role: 'copy', label: L('copy') },
        { role: 'paste', label: L('paste') },
        { role: 'selectall', label: L('selectAll') }
      ]
    },
    {
      label: L('view'),
      submenu: [
        { role: 'reload', label: L('reload') },
        { role: 'forceReload', label: L('forceReload') },
        { role: 'toggleDevTools', label: L('toggleDevTools') },
        { type: 'separator' },
        // Interface size, not Chromium's own zoom roles. The page owns the
        // setting — it remembers it and shows it in Appearance — so the menu
        // asks the page to change it rather than changing it underneath.
        { label: L('actualSize'), accelerator: 'CmdOrCtrl+0', click: () => sendUiZoom(0) },
        { label: L('zoomIn'), accelerator: 'CmdOrCtrl+=', click: () => sendUiZoom(1) },
        // The same, for keyboards where + is its own key or needs Shift.
        { label: L('zoomIn'), accelerator: 'CmdOrCtrl+Plus', visible: false, click: () => sendUiZoom(1) },
        { label: L('zoomOut'), accelerator: 'CmdOrCtrl+-', click: () => sendUiZoom(-1) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: L('toggleFullScreen') }
      ]
    },
    {
      label: L('window'),
      submenu: [
        { role: 'minimize', label: L('minimize') },
        { role: 'close', label: L('close') }
      ]
    },
    {
      label: L('help'),
      submenu: [
        { label: L('about'), click: () => { mainWindow?.webContents.executeJavaScript('openAboutModal()'); } },
        { label: L('reportProblem'), click: () => { mainWindow?.webContents.executeJavaScript('showReportProblem()'); } },
        { type: 'separator' },
        { label: L('buyLicense'), click: () => { mainWindow?.webContents.executeJavaScript('showBuyLicense()'); } },
        { label: L('enterKey'), click: () => { mainWindow?.webContents.executeJavaScript("showSettings('license')"); } },
        { type: 'separator' },
        { label: L('terms'), click: () => { shell.openExternal(TERMS_URL); } },
        { label: L('privacy'), click: () => { shell.openExternal(PRIVACY_URL); } }
      ]
    }
  ];

  // macOS specific menu adjustments
  if (process.platform === 'darwin') {
    template.unshift({
      label: app.getName(),
      submenu: [
        { role: 'about', label: L('about') },
        { type: 'separator' },
        { role: 'services', label: L('services'), submenu: [] },
        { type: 'separator' },
        { role: 'hide', label: L('hide') },
        { role: 'hideothers', label: L('hideOthers') },
        { role: 'unhide', label: L('showAll') },
        { type: 'separator' },
        { role: 'quit', label: L('quit') }
      ]
    });

    // Window menu
    template[5].submenu = [
      { role: 'close', label: L('close') },
      { role: 'minimize', label: L('minimize') },
      { role: 'zoom', label: L('zoom') },
      { type: 'separator' },
      { role: 'front', label: L('bringAllToFront') }
    ];
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- Interface language ------------------------------------------------------
//
// Stored here rather than in the page's localStorage because the main process
// needs it too — for the menu, and for the error messages it sends up — and it
// has to be known before either page paints. `chosen` records that someone
// actually picked it, so the first-run question is asked exactly once.

interface UiSettings {
  language?: string; languageChosen?: boolean; agentLanguage?: boolean;
  /** Which version of the terms was accepted; asked again when TERMS_VERSION moves. */
  termsAccepted?: string;
  /** Keep this computer's own Zeltro CLI updated at startup. Unset: on for the
   *  installed app, off when running from source (a dev checkout). */
  autoUpdateLocalCli?: boolean;
  /** Restarted into the firmware settings to turn on virtualization; WSL setup
   *  checks again by itself on the next launch. */
  wslAfterFirmware?: boolean;
  /** The optional first-run AI setup has been offered (or a profile made). */
  aiSetupAsked?: boolean;
  /** The first run's "connect GitHub" step was shown (or wasn't needed). */
  githubSetupAsked?: boolean;
  /** The FIRST_RUN_VERSION this install last walked through the first run for. */
  firstRunVersion?: string;
  /** This computer's free starter credit was claimed, used up or ran out: don't offer it again. */
  starterDone?: boolean;
  /** "Zeltro's key is used up" was shown (once per computer). */
  starterOutNotified?: boolean;
  /** The installer's WSL step (windows-prepare.json `at`) has been counted. */
  prepareReported?: number;
}

function uiSettingsPath(): string {
  return path.join(app.getPath('userData'), 'ui-settings.json');
}

function readUiSettings(): UiSettings {
  try { return JSON.parse(fs.readFileSync(uiSettingsPath(), 'utf8')) || {}; } catch { return {}; }
}

function writeUiSettings(patch: UiSettings): UiSettings {
  const next = { ...readUiSettings(), ...patch };
  try {
    fs.mkdirSync(path.dirname(uiSettingsPath()), { recursive: true });
    fs.writeFileSync(uiSettingsPath(), JSON.stringify(next, null, 2));
  } catch (error) {
    debugLog('Could not save UI settings', { error: (error as Error).message });
  }
  return next;
}

// What the OS is set to, as our closest language. Only a suggestion: the
// first-run screen pre-selects it and asks.
function suggestedLanguage(): string {
  const fromInstaller = installerLanguage();
  if (fromInstaller) return fromInstaller;
  try { return matchLanguage(app.getPreferredSystemLanguages?.()[0] || app.getLocale()); } catch { return 'en'; }
}

// The language picked in the Windows installer, if this copy came from it
// (packaging/installer.nsh writes the Windows language id next to resources).
const WINDOWS_LANGUAGE_IDS: Record<number, string> = {
  1033: 'en', 2057: 'en', 3082: 'es', 1034: 'es', 2058: 'es', 1046: 'pt', 2070: 'pt',
  1036: 'fr', 3084: 'fr', 1031: 'de', 3079: 'de', 2052: 'zh-Hans', 4100: 'zh-Hans', 1041: 'ja'
};

function installerLanguage(): string {
  if (!app.isPackaged) return '';
  try {
    const id = Number(fs.readFileSync(path.join(process.resourcesPath, 'installer-language.txt'), 'utf8').trim());
    return WINDOWS_LANGUAGE_IDS[id] || '';
  } catch {
    return '';
  }
}

function applyStoredLanguage(): void {
  const stored = readUiSettings();
  setLanguage(isLanguage(stored.language) ? stored.language : suggestedLanguage());
}

// Synchronous on purpose: each page asks before it first paints, so it never
// shows a frame of English and then switches.
ipcMain.on('i18n-state', (event) => {
  const stored = readUiSettings();
  event.returnValue = {
    language: getLanguage(),
    chosen: stored.languageChosen === true,
    suggested: suggestedLanguage(),
    agentLanguage: stored.agentLanguage !== false,
    languages: LANGUAGES
  };
});

ipcMain.handle('i18n-set-language', async (_event, code: string) => {
  if (!isLanguage(code)) return { ok: false };
  setLanguage(code);
  writeUiSettings({ language: code, languageChosen: true });
  buildAppMenu();
  return { ok: true, language: code };
});

// Where dictation's speech models are kept: writable, per person, and
// surviving updates and reinstalls (the installer keeps the settings folder).
ipcMain.handle('get-models-dir', async () => {
  const dir = path.join(app.getPath('userData'), 'models');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
});

ipcMain.handle('i18n-set-agent-language', async (_event, on: boolean) => {
  writeUiSettings({ agentLanguage: !!on });
  return { ok: true };
});

function sendUiZoom(direction: -1 | 0 | 1): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ui-zoom', direction);
}

// Kept only to recognise what older versions stored: the app no longer has a
// "Host default" (Shawn, Oct 2026). Every AI session runs as a profile.
const HOST_DEFAULT_PROFILE = 'host-default';
const AI_AGENTS = ['claude', 'codex', 'agy', 'qwen', 'aider', 'opencode', 'hermes', 'gemini'];

/** How a profile's agent signs in: its own subscription login, a provider key, or a custom endpoint. */
type AiAuth = 'subscription' | 'api_key' | 'endpoint';
const AI_AUTHS: AiAuth[] = ['subscription', 'api_key', 'endpoint'];

interface StoredAiProfile {
  id: string;
  name: string;
  agent: string;
  auth: AiAuth;
  model: string;
  apiBase: string;
  /** encryptSecret() output, or '' for none. */
  apiKey: string;
}

interface AiProfileStore {
  /** A profile's id, or '' when there are none: Zeltro works without AI. */
  defaultId: string;
  profiles: StoredAiProfile[];
  /** "host:project" -> the profile that project's AI uses. Unset: the default. */
  projects: Record<string, string>;
  /** "host:project" -> false when its AI asks before each step. Unset: it doesn't (Shawn, Nov 2026). */
  unattended?: Record<string, boolean>;
}

function aiProfilesPath(): string {
  return path.join(app.getPath('userData'), 'ai-profiles.json');
}

function readAiProfiles(): AiProfileStore {
  try {
    const raw = JSON.parse(fs.readFileSync(aiProfilesPath(), 'utf8'));
    const profiles: StoredAiProfile[] = (Array.isArray(raw.profiles) ? raw.profiles : [])
      .filter((p: any) => p && typeof p.id === 'string' && AI_AGENTS.includes(p.agent))
      .map((p: any) => ({
        id: p.id, name: String(p.name || p.agent), agent: p.agent,
        // Profiles from before sign-in types: an endpoint says endpoint, a key
        // says key, and otherwise the agent signs in on its own.
        auth: AI_AUTHS.includes(p.auth) ? p.auth : p.apiBase ? 'endpoint' : p.apiKey ? 'api_key' : 'subscription',
        model: String(p.model || ''), apiBase: String(p.apiBase || ''), apiKey: String(p.apiKey || '')
      }));
    const defaultId = profiles.some((p) => p.id === raw.defaultId) ? raw.defaultId : (profiles[0]?.id || '');
    const projects: Record<string, string> = {};
    for (const [key, id] of Object.entries(raw.projects && typeof raw.projects === 'object' ? raw.projects : {})) {
      if (typeof id === 'string' && profiles.some((p) => p.id === id)) projects[key] = id;
    }
    // Only "off" is stored; on is the default.
    const unattended: Record<string, boolean> = {};
    for (const [key, on] of Object.entries(raw.unattended && typeof raw.unattended === 'object' ? raw.unattended : {})) {
      if (on === false) unattended[key] = false;
    }
    return { defaultId, profiles, projects, unattended };
  } catch {
    return { defaultId: '', profiles: [], projects: {} };
  }
}

function writeAiProfiles(store: AiProfileStore): void {
  fs.writeFileSync(aiProfilesPath(), JSON.stringify(store, null, 2), { mode: 0o600 });
}

ipcMain.handle('get-ai-profiles', async () => {
  const store = readAiProfiles();
  return {
    defaultId: store.defaultId,
    // hasKey, never the key.
    profiles: store.profiles.map(({ apiKey, ...rest }) => ({ ...rest, hasKey: !!apiKey })),
    projects: store.projects,
    unattended: store.unattended || {}
  };
});

// Whether a project's AI works without asking before each step: per
// project, on unless turned off (Shawn, Nov 2026). Passed to each session as
// ZELTRO_AI_UNATTENDED (zeltro-cli afe9ca1), which wins over the agent's own
// global setting for that run.
ipcMain.handle('set-project-unattended', async (_event: IpcMainInvokeEvent, hostId: string, project: string, on: boolean) => {
  const store = readAiProfiles();
  const key = `${hostId}:${project}`;
  store.unattended = store.unattended || {};
  if (on) delete store.unattended[key]; else store.unattended[key] = false;
  writeAiProfiles(store);
  return { ok: true };
});

// Which profile a project's AI runs as. '' clears it, back to the default.
ipcMain.handle('set-project-profile', async (_event: IpcMainInvokeEvent, hostId: string, project: string, profileId: string) => {
  const store = readAiProfiles();
  const key = `${hostId}:${project}`;
  if (profileId && !store.profiles.some((p) => p.id === profileId)) return { ok: false };
  if (profileId) store.projects[key] = profileId; else delete store.projects[key];
  writeAiProfiles(store);
  return { ok: true };
});

ipcMain.handle('save-ai-profile', async (_event: IpcMainInvokeEvent, input: {
  id?: string; name: string; agent: string; auth?: AiAuth; model?: string; apiBase?: string;
  apiKey?: string; clearKey?: boolean; makeDefault?: boolean;
}): Promise<{ ok: boolean; id?: string; error?: string }> => {
  const name = String(input?.name || '').trim();
  if (!name) return { ok: false, error: t('sys.profiles.nameRequired') };
  if (!AI_AGENTS.includes(input.agent)) return { ok: false, error: t('sys.profiles.unknownAgent', { agent: input.agent }) };
  const auth: AiAuth = AI_AUTHS.includes(input.auth as AiAuth) ? input.auth as AiAuth : 'subscription';

  const store = readAiProfiles();
  const existing = input.id ? store.profiles.find((p) => p.id === input.id) : undefined;
  if (input.id && !existing) return { ok: false, error: t('sys.profiles.gone') };
  if (store.profiles.some((p) => p.name.toLowerCase() === name.toLowerCase() && p.id !== input.id)) {
    return { ok: false, error: t('sys.profiles.duplicateName', { name }) };
  }

  // The key field is write-only, like the settings panel's: blank keeps what
  // is stored, and clearing has to be asked for.
  // A subscription signs in on its own, so it keeps no key; only an endpoint
  // has an address.
  const apiKey = auth === 'subscription' ? ''
    : input.apiKey ? encryptSecret(input.apiKey)
    : input.clearKey ? '' : (existing?.apiKey || '');
  const apiBase = auth === 'endpoint' ? String(input.apiBase || '').trim() : '';
  if (auth === 'api_key' && !apiKey) return { ok: false, error: t('sys.profiles.keyRequired') };
  if (auth === 'endpoint' && !apiBase) return { ok: false, error: t('sys.profiles.endpointRequired') };

  const profile: StoredAiProfile = {
    id: existing?.id || crypto.randomUUID(),
    name, agent: input.agent, auth,
    model: String(input.model || '').trim(),
    apiBase,
    apiKey
  };
  store.profiles = existing
    ? store.profiles.map((p) => (p.id === profile.id ? profile : p))
    : [...store.profiles, profile];
  // The first profile, or one asked to be, is the default.
  if (input.makeDefault || !store.defaultId) store.defaultId = profile.id;
  writeAiProfiles(store);
  return { ok: true, id: profile.id };
});

ipcMain.handle('delete-ai-profile', async (_event: IpcMainInvokeEvent, id: string) => {
  const store = readAiProfiles();
  store.profiles = store.profiles.filter((p) => p.id !== id);
  // Deleting the default makes the next profile the default (or none is left);
  // projects that used the deleted one go back to the default.
  if (store.defaultId === id) store.defaultId = store.profiles[0]?.id || '';
  for (const [key, pid] of Object.entries(store.projects)) if (pid === id) delete store.projects[key];
  writeAiProfiles(store);
  return { ok: true };
});

ipcMain.handle('set-default-ai-profile', async (_event: IpcMainInvokeEvent, id: string) => {
  const store = readAiProfiles();
  if (!store.profiles.some((p) => p.id === id)) return { ok: false };
  store.defaultId = id;
  writeAiProfiles(store);
  return { ok: true };
});

// The per-session override contract with the CLI — zeltro-cli#75 (da4cb6c).
// Unset means "use the host's .env"; set-but-empty means "none for this run",
// which is how a profile with no key avoids inheriting the host's key for a
// different provider. A key FILE, when non-empty, wins over the key variable.
const AI_OVERRIDE_ENV = {
  agent: 'ZELTRO_AI_AGENT',
  model: 'ZELTRO_AI_MODEL',
  apiBase: 'ZELTRO_AI_API_BASE',
  apiKey: 'ZELTRO_AI_API_KEY',
  apiKeyFile: 'ZELTRO_AI_API_KEY_FILE'
} as const;

interface ProfileLaunch {
  env: CommandEnv;
  /** Removes anything written to the host for this launch. Safe to call twice. */
  cleanup: () => Promise<void>;
}

// Everything a command needs to run as a profile on a host.
//
// Locally the key rides in the child's environment, which only this user can
// read. Over SSH the command line is visible in the host's process list, so the
// key goes into a 0600 file and only its path is on the command line. The CLI
// re-reads that file for nested `zeltro` calls an agent makes, so it has to
// outlive the launch — cleanup is called when the session ENDS, not when it
// starts.
// The language to ask an agent to reply in, as a per-session variable. Sent
// with every launch, profile or not. Harmless to a CLI that predates it: an
// unknown variable is just ignored, unlike the agent overrides, which an old
// CLI ignores by running the WRONG agent. English sends nothing, since that is
// what the agents do anyway.
function agentLanguageEnv(): CommandEnv {
  const code = getLanguage();
  if (readUiSettings().agentLanguage === false || code === 'en') return {};
  const language = LANGUAGES.find((l) => l.code === code);
  return language ? { ZELTRO_AI_LANGUAGE: language.agentName } : {};
}

async function profileLaunch(hostId: string, profileId: string): Promise<ProfileLaunch> {
  const none: ProfileLaunch = { env: agentLanguageEnv(), cleanup: async () => { /* nothing written */ } };
  if (!profileId || profileId === HOST_DEFAULT_PROFILE) return none;

  const profile = readAiProfiles().profiles.find((p) => p.id === profileId);
  if (!profile) throw new Error(t('sys.profiles.aiProfileGone'));

  const env: CommandEnv = {
    ...agentLanguageEnv(),
    [AI_OVERRIDE_ENV.agent]: profile.agent,
    [AI_OVERRIDE_ENV.model]: profile.model,
    [AI_OVERRIDE_ENV.apiBase]: profile.apiBase,
    [AI_OVERRIDE_ENV.apiKey]: ''
  };
  const key = decryptSecret(profile.apiKey);
  if (!key) return { env, cleanup: none.cleanup };

  if (hostId === 'local') {
    env[AI_OVERRIDE_ENV.apiKey] = key;
    return { env, cleanup: none.cleanup };
  }

  const executor = executorFor(hostId) as any;
  if (typeof executor.writeSecretFile !== 'function') {
    throw new Error(t('sys.profiles.cannotHandKey', { host: hostId }));
  }
  const file: string = await executor.writeSecretFile(key);
  env[AI_OVERRIDE_ENV.apiKeyFile] = file;
  let removed = false;
  const cleanup = async () => {
    if (removed) return;
    removed = true;
    liveKeyFiles.delete(cleanup);
    try { await executor.removeFile(file); } catch { /* host gone; the file is 0600 */ }
  };
  liveKeyFiles.add(cleanup);
  return { env, cleanup };
}

// Key files still on some host. Removed on quit as well as at session end, so a
// normal exit never leaves one behind.
const liveKeyFiles = new Set<() => Promise<void>>();
app.on('before-quit', () => { for (const cleanup of [...liveKeyFiles]) void cleanup(); });

// What a host's CLI can do with profiles and the agent bus.
//
// Read-only on a current CLI. On an older one `ai-set --json-output` is not —
// it rewrote the .env — but that is exactly what get-ai-agent has always run,
// so asking changes nothing it did not already do.
// Which hosts' CLIs understand `zeltro gui` (gui_actions). Remembered here so a
// session is only given ZELTRO_GUI_SESSION where something will read it.
const hostGuiActions = new Map<string, boolean>();

// --- Agent readiness: installed and signed in on a host (zeltro-cli#125) -----

// The last JSON object line in some output (progress lines may come first).
function parseJsonLine(text: string): any {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]!); } catch { /* not this one */ }
  }
  return null;
}

// `zeltro ai-status`. Only `installed` and the subscription sign-in matter
// here: a key or endpoint profile brings its own credentials to every run.
// `supported: false` is a CLI too old to have the command, which the app then
// treats as it always has (the session itself says what is wrong).
ipcMain.handle('agent-status', async (_event: IpcMainInvokeEvent, hostId: string, agent: string) => {
  const result = await executorFor(hostId).exec(['ai-status', '--agent', agent, '--json-output']);
  const out = parseJsonLine(result.stdout);
  if (out?.action !== 'ai_status') return { supported: false, reachable: result.code === 0 || !!result.stdout };
  return { supported: true, ...out };
});

// Autonomy is per host (Shawn, Oct 2026): one switch for every agent installed
// there, through `zeltro ai-unattended` (zeltro-cli ca3ac92), which writes the
// agent's own approval setting and nothing else. `set` omitted reads it.
// `supported: false` is a CLI without the command: the switch is not shown.
async function agentAutonomy(hostId: string, agent: string, set?: boolean) {
  const mode = set === undefined ? 'status' : set ? 'on' : 'off';
  const result = await executorFor(hostId).exec(['ai-unattended', '--agent', agent, mode, '--json-output']);
  const out = parseJsonLine(result.stdout);
  return {
    agent,
    supported: out?.action === 'ai_unattended',
    unattended: String(out?.unattended || 'unknown'),
    error: out?.status === 'error' ? String(out.message || out.error || '') : ''
  };
}

ipcMain.handle('host-autonomy', async (_event: IpcMainInvokeEvent, hostId: string, set?: boolean) => {
  const caps = await aiCapsOf(hostId);
  const agents: string[] = caps.installed || [];
  // In parallel: each is its own zeltro run, and seven in a row took seconds.
  const results = await Promise.all(agents.map((agent) => agentAutonomy(hostId, agent, set)));
  return { reachable: caps.reachable !== false, supported: results.every((r) => r.supported), agents: results };
});

ipcMain.handle('agent-autonomy', async (_event: IpcMainInvokeEvent, hostId: string, agent: string, set: boolean) =>
  agentAutonomy(hostId, agent, set));

ipcMain.handle('agent-install', async (event: IpcMainInvokeEvent, hostId: string, agent: string) => {
  return executorFor(hostId).execStream(['ai-install', '--agent', agent], (chunk) => {
    if (!event.sender.isDestroyed()) event.sender.send('agent-install-data', chunk);
  });
});

// `zeltro ai-login`: the agent's own sign-in, run on the host, its JSON-line
// events passed to the window (open / need_code / done / error) and the code
// the user pastes written back to it. One at a time per window is plenty.
const agentLogins = new Map<string, LiveProcess>();

ipcMain.handle('agent-login-start', async (event: IpcMainInvokeEvent, hostId: string, agent: string, localBrowser = false) => {
  const executor = executorFor(hostId);
  if (!executor.live) return { ok: false, error: t('sys.ssh.unknownHost', { host: hostId }) };
  const id = crypto.randomUUID();
  const proc = executor.live(['ai-login', '--agent', agent, '--json-output', ...(localBrowser ? ['--local-browser'] : [])]);
  agentLogins.set(id, proc);
  const send = (ev: any) => { if (!event.sender.isDestroyed()) event.sender.send('agent-login-event', { id, ...ev }); };
  let buffered = '';
  let tail = '';
  let finished = false;
  proc.onData((chunk) => {
    buffered += chunk;
    let nl: number;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      const ev = line.startsWith('{') ? parseJsonLine(line) : null;
      if (ev?.event) {
        if (ev.event === 'done' || ev.event === 'error') finished = true;
        send(ev);
      } else if (line) {
        tail = (tail + '\n' + stripAnsi(line)).slice(-600);
      }
    }
  });
  void proc.done.then((code) => {
    agentLogins.delete(id);
    // Ended without saying how: an old CLI, a dropped connection or a kill.
    if (!finished) send({ event: 'error', message: tail.trim() || t('sys.agentLogin.ended', { code }), exit: code });
  });
  return { ok: true, id };
});

ipcMain.handle('agent-login-code', async (_event: IpcMainInvokeEvent, id: string, code: string) => {
  const proc = agentLogins.get(id);
  if (!proc) return { ok: false };
  // One line: a pasted code with a stray newline in it must not answer twice.
  proc.write(String(code).replace(/[\r\n]+/g, '').trim() + '\n');
  return { ok: true };
});

ipcMain.handle('agent-login-cancel', async (_event: IpcMainInvokeEvent, id: string) => {
  const proc = agentLogins.get(id);
  agentLogins.delete(id);
  proc?.kill();
  return { ok: true };
});

app.on('before-quit', () => { for (const proc of agentLogins.values()) proc.kill(); });

ipcMain.handle('get-ai-caps', async (_event: IpcMainInvokeEvent, hostId: string = 'local') => aiCapsOf(hostId));

async function aiCapsOf(hostId: string) {
  const result = await executorFor(hostId).exec(['ai-set', '--json-output']);
  // reachable: the host's CLI answered at all. Without it, "too old" would be
  // the wrong thing to tell anyone: there may be no Zeltro there.
  const fallback = { reachable: false, overrides: false, installed: null as string[] | null, agent: '', bus: false,
    gui: false, guiEventAgents: [] as string[] };
  if (result.code !== 0) return fallback;
  try {
    const parsed = JSON.parse(result.stdout);
    const gui = Number(parsed.gui_actions) >= 1;
    hostGuiActions.set(hostId, gui);
    return {
      reachable: true,
      overrides: parsed.session_overrides === true,
      installed: Array.isArray(parsed.installed_agents) ? parsed.installed_agents : null,
      agent: parsed.agent || '',
      bus: Number(parsed.agent_bus) >= 1,
      gui,
      // The agents whose own hooks report turn-done and needs-input. For the
      // rest, the app watches the terminal instead.
      guiEventAgents: Array.isArray(parsed.gui_event_agents) ? parsed.gui_event_agents : []
    };
  } catch {
    return fallback;
  }
}

ipcMain.handle('get-ssh-profiles', async (): Promise<SshProfile[]> => readSshProfiles());

// The store as the renderer is allowed to see it: a stored secret becomes a
// boolean. The password itself has no reason to travel back, and a renderer
// with nodeIntegration is the last place to put one.
ipcMain.handle('get-ssh-store', async (): Promise<{
  credentials: Array<Omit<SshCredential, 'secret'> & { hasSecret: boolean }>;
  hosts: SshProfile[];
  encryption: { available: boolean; backend: string };
}> => {
  const store = readSshStore();
  return {
    credentials: store.credentials.map(({ secret, ...rest }) => ({
      ...rest, hasSecret: Boolean(secret)
    })),
    hosts: store.hosts,
    encryption: {
      available: safeStorage.isEncryptionAvailable(),
      backend: (safeStorage as any).getSelectedStorageBackend?.() ?? 'unknown'
    }
  };
});

// Save credentials and hosts together.
//
// A credential arrives with `secret` set to a new plaintext password, or absent
// to keep whatever is stored. That distinction is what lets the UI show "a
// password is set" without ever holding the password.
ipcMain.handle('save-ssh-store', async (
  _event: IpcMainInvokeEvent,
  incoming: { credentials: any[]; hosts: SshProfile[] }
): Promise<{ success: boolean; error?: string }> => {
  try {
    disposeExecutors();
    const existing = readSshStore();


    const credentials: SshCredential[] = (incoming.credentials || []).map((c) => {
      const prior = existing.credentials.find((p) => p.id === c.id);
      const out: SshCredential = {
        id: c.id, label: c.label, user: c.user,
        authType: c.authType === 'password' ? 'password' : 'key',
        keyPath: c.keyPath || ''
      };
      if (typeof c.newSecret === 'string' && c.newSecret !== '') {
        out.secret = encryptSecret(c.newSecret);
      } else if (c.clearSecret) {
        // Explicitly removed rather than merely absent.
      } else if (prior?.secret) {
        out.secret = prior.secret;
      }
      return out;
    });

    const store: SshStore = { credentials, hosts: incoming.hosts || [] };
    // Keep the last non-empty version beside the live one.
    //
    // Losing every host and credential to a bug is unrecoverable otherwise —
    // there is nothing to re-derive them from, and the write reports success.
    // Cheap insurance: one extra file, only rewritten when the store is about
    // to go from something to nothing.
    if ((existing.hosts.length > 0 || existing.credentials.length > 0)
        && store.hosts.length === 0 && store.credentials.length === 0) {
      try {
        fs.writeFileSync(sshProfilesPath() + '.last', JSON.stringify(existing, null, 2), { mode: 0o600 });
        debugLog('SSH store emptied; previous contents kept alongside', {
          had: { hosts: existing.hosts.length, credentials: existing.credentials.length },
          stack: new Error().stack
        });
      } catch { /* the backup failing must not block the save */ }
    }

    fs.writeFileSync(sshProfilesPath(), JSON.stringify(store, null, 2), { mode: 0o600 });
    // Re-applied on every write: an existing file keeps its old mode, so a
    // file created before this was set would stay world-readable forever.
    fs.chmodSync(sshProfilesPath(), 0o600);
    return { success: true };
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
});

// Browse for a private key rather than typing a path.
//
// Defaults to ~/.ssh, and filters nothing: keys have no consistent extension —
// id_rsa, id_ed25519, something.pem — so an extension filter would hide most of
// them.
ipcMain.handle('browse-for-key', async (): Promise<string> => {
  const result = await dialog.showOpenDialog({
    title: t('sys.dialogs.selectKey'),
    defaultPath: path.join(os.homedir(), '.ssh'),
    properties: ['openFile', 'showHiddenFiles'],
    buttonLabel: t('sys.dialogs.useThisKey')
  });
  return result.canceled ? '' : (result.filePaths[0] || '');
});

const REMOTE_ZELTRO_CANDIDATES = ['/usr/local/bin/zeltro', '/usr/bin/zeltro'];

// "A or B" in the interface language — the joining word is translated text too.
function listOr(items: string[]): string {
  try {
    return new Intl.ListFormat(intlLocale(), { type: 'disjunction' }).format(items);
  } catch {
    return items.join(' or ');
  }
}

// Zeltro's own scripts shell out to docker, git and sed. A non-interactive ssh
// command inherits a PATH those are not on - verified on the Mac rig, where
// `/usr/local/bin/zeltro status` ran and then died on
// "status.sh: line 137: docker: command not found" while
// /usr/local/bin/docker existed the whole time.
//
// So resolving zeltro absolutely is necessary but NOT sufficient: the child
// processes it spawns need a usable PATH too. Prepending rather than replacing,
// so a host with its own additions keeps them.
const REMOTE_PATH_PREFIX = 'PATH=/usr/local/bin:/opt/homebrew/bin:$PATH';

// `save-ssh-profiles` is deliberately absent. It wrote a bare array, which is
// the pre-credential shape — calling it now would silently discard every
// credential and leave each host pointing at an id that no longer exists. Use
// `save-ssh-store`, which writes both halves together.

ipcMain.handle('test-ssh-profile', async (
  _event: IpcMainInvokeEvent,
  profile: SshProfile
): Promise<{ ok: boolean; stage: string; detail: string; zeltroPath?: string; missing?: boolean }> => {
  const { Client } = require('ssh2');

  return new Promise((resolve) => {
    let settled = false;
    let resolvedPath = '';
    let missing = false;
    const done = (ok: boolean, stage: string, detail: string) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch { /* already closed */ }
      // Hand the resolved path back so the profile can remember it and the
      // form can show it, rather than probing on every call.
      resolve({ ok, stage, detail, zeltroPath: resolvedPath, missing });
    };

    const built = connectOptionsFor(profile);
    if (!built.options) {
      return resolve({ ok: false, stage: built.stage || 'key', detail: built.error || t('sys.ssh.cannotConnect') });
    }

    const conn = new Client();

    // A host that is off does not refuse, it goes silent — without this the
    // dialog sits on "Testing..." indefinitely.
    const timer = setTimeout(() => done(false, 'connect', t('sys.ssh.timedOut', { seconds: 12 })), 12000);

    conn.on('ready', () => {
      // Probe absolute paths rather than `command -v zeltro`, which needs a
      // login shell to have a usable PATH — and a login shell sources rc files,
      // putting the user's aliases and version-manager chatter into a stream
      // being parsed as JSON.
      // Probe for the binary AND for configuration, in one round trip.
      //
      // Locally these are separate states — checkZeltroStatus returns
      // not-installed, not-configured or configured, and the GUI shows the
      // installer for the middle one. A remote host has the same three states,
      // and without this an installed-but-unconfigured host reports either
      // "0 projects" or an unparseable-output error, neither of which tells
      // anyone to run `zeltro configure`.
      //
      // `zeltro configure` writes PROJECTS_DIR into that file, and every project
      // command depends on it — same file path on macOS as on Linux.
      const probe = REMOTE_ZELTRO_CANDIDATES.map((c) => `test -x ${c} && echo BIN=${c}`).join('; ')
        + '; grep -qs "^PROJECTS_DIR=" /etc/zeltro-cli/.env'
        + ' && echo CONFIGURED';

      conn.exec(probe, (probeErr: any, probeStream: any) => {
        if (probeErr) return done(false, 'exec', probeErr.message);

        let found = '';
        probeStream.on('data', (d: Buffer) => { found += d.toString(); });
        probeStream.on('close', () => {
          const lines = found.split('\n').map((l) => l.trim()).filter(Boolean);
          const bin = lines.find((l) => l.startsWith('BIN='))?.slice(4);
          const configured = lines.includes('CONFIGURED');

          if (!bin) {
            // Reachable, just without Zeltro: the app can install it there.
            missing = true;
            return done(false, 'zeltro',
              t('sys.ssh.zeltroNotFound', { paths: listOr(REMOTE_ZELTRO_CANDIDATES) }));
          }
          if (!configured) {
            // Distinct from "not installed": the fix is a command on that host,
            // not an install, and saying so is the whole value of the message.
            return done(false, 'configure',
              t('sys.ssh.notConfigured'));
          }
          resolvedPath = bin;
          runStatus(bin);
        });
      });

      const runStatus = (bin: string) => {
      conn.exec(`${REMOTE_PATH_PREFIX} ${bin} status --all --json-output`, (err: any, stream: any) => {
        if (err) return done(false, 'exec', err.message);

        let out = '';
        let errOut = '';
        stream.on('data', (d: Buffer) => { out += d.toString(); });
        stream.stderr.on('data', (d: Buffer) => { errOut += d.toString(); });
        stream.on('close', (code: number) => {
          clearTimeout(timer);
          if (code !== 0) {
            return done(false, 'zeltro', errOut.trim() || t('sys.ssh.zeltroExited', { code }));
          }
          // Parse it, rather than trusting exit 0. The executor will parse this
          // exact output, so a host that connects but returns something
          // unparseable is not a working host.
          try {
            const parsed = JSON.parse(out);
            const projects = Array.isArray(parsed.projects) ? parsed.projects.length : 0;
            done(true, 'ok', t('sys.ssh.ok', { count: projects, path: resolvedPath }));
          } catch {
            done(false, 'parse', t('sys.ssh.notJson'));
          }
        });
      });
      };
    });

    conn.on('error', (err: any) => {
      clearTimeout(timer);
      done(false, 'connect', err.message);
    });

    conn.connect(built.options);
  });
});

// Exposed so the resolution can be exercised against a stripped PATH — the
// exact condition that broke every packaged menu launch.
ipcMain.handle('get-zeltro-command', async (): Promise<{ command: string; prefix: string[] }> =>
  resolveZeltro());

// Same, for the install check. It is a separate handler because it exercises a
// separate code path: `resolveZeltro` was already PATH-independent while
// checkZeltroStatus still ran a bare `zeltro`, so testing the first said
// nothing about the second.
ipcMain.handle('get-zeltro-status', async (): Promise<string> => checkZeltroStatus());

// Whether this machine can run Zeltro locally at all. The dashboard uses it to
// decide whether "local" is an option when creating a project, and to explain
// an empty project list on a machine with no hosts configured yet.
// --- Updates ---------------------------------------------------------------
//
// Both Zeltro repos are source checkouts, so an update is a git pull. This
// reports where each one stands relative to its remote, and can pull them.
//
// Read-only by default: checking must never modify a working tree. `git fetch`
// is the only network call, and it touches remote refs, not the checkout.

function repoPaths(): Array<{ id: string; label: string; dir: string }> {
  const repos: Array<{ id: string; label: string; dir: string }> = [];

  // The GUI is running from its own checkout, so find it relative to this file
  // rather than guessing a path.
  const guiDir = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(guiDir, '.git'))) {
    repos.push({ id: 'gui', label: 'Zeltro GUI', dir: guiDir });
  }

  // The CLI is wherever `zeltro` resolves to. The binary is a symlink into the
  // install, so follow it rather than assuming /usr/local/share or /opt.
  try {
    const zeltro = resolveZeltro().command;
    const real = fs.realpathSync(zeltro);           // <install>/src/zeltro
    const cliDir = path.resolve(path.dirname(real), '..');
    if (fs.existsSync(path.join(cliDir, '.git'))) {
      repos.push({ id: 'cli', label: 'Zeltro CLI', dir: cliDir });
    }
  } catch {
    // No zeltro on PATH, or not a checkout — normal on Windows.
  }
  return repos;
}

// npm, spelled the way the platform spells it. On Windows the executable is
// npm.cmd; spawning a bare `npm` there fails with ENOENT, which is the same
// trap that produced issue #64.
function runNpm(dir: string, args: string[]): { code: number; out: string } {
  const bin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const out = execSync(`${bin} ${args.join(' ')}`, {
      cwd: dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 180000
    });
    return { code: 0, out: out.trim() };
  } catch (error: any) {
    return { code: error.status ?? 1, out: ((error.stdout || '') + (error.stderr || '')).trim() };
  }
}

function git(dir: string, args: string[]): { code: number; out: string } {
  try {
    const out = execSync(`git ${args.join(' ')}`, {
      cwd: dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000
    });
    return { code: 0, out: out.trim() };
  } catch (error: any) {
    return { code: error.status ?? 1, out: ((error.stdout || '') + (error.stderr || '')).trim() };
  }
}

interface RepoStatus {
  id: string; label: string; dir: string;
  branch: string; local: string; remote: string;
  behind: number; ahead: number;
  dirty: boolean;
  error?: string;
  /** 'app' is an installed copy updated from GitHub Releases, not a checkout. */
  kind?: 'app';
  /** For kind 'app': where the update has got to. */
  appState?: 'available' | 'downloading' | 'ready';
  percent?: number;
}

// --- Updating an installed copy (the Windows installer) -----------------------
//
// A checkout updates itself with git. An installed copy has no checkout: it
// updates from this repo's GitHub Releases through electron-updater, which the
// installer's latest.yml there describes. Download on request, install on
// restart — never silently mid-session, since restarting ends every terminal.
//
// Windows here; Linux and macOS have their own paths below.

let appUpdater: any = null;
let appUpdate: { state: 'none' | 'available' | 'downloading' | 'ready'; version: string; percent: number; error: string } =
  { state: 'none', version: '', percent: 0, error: '' };

function updaterFor(sender?: Electron.WebContents): any {
  if (appUpdater) return appUpdater;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  // If someone downloads an update and then quits instead of restarting, it
  // still goes in on the way out.
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('download-progress', (p: { percent: number }) => {
    appUpdate = { ...appUpdate, state: 'downloading', percent: Math.round(p.percent) };
    if (sender && !sender.isDestroyed()) sender.send('app-update-progress', appUpdate);
  });
  autoUpdater.on('update-downloaded', () => {
    appUpdate = { ...appUpdate, state: 'ready', percent: 100 };
    if (sender && !sender.isDestroyed()) sender.send('app-update-progress', appUpdate);
  });
  autoUpdater.on('error', (e: Error) => { appUpdate = { ...appUpdate, error: e.message }; });
  appUpdater = autoUpdater;
  return appUpdater;
}

function updatesFromReleases(): boolean {
  return app.isPackaged && ['win32', 'linux', 'darwin'].includes(process.platform);
}

// --- Linux packages ----------------------------------------------------------------
//
// electron-updater's Linux support is marked beta and writes its update files
// after the first package is already built, so the Linux packages update
// themselves here instead. It mirrors the public installer (zeltro-releases'
// install.sh): the newest version is read from the release's latest.yml, the
// fixed-name package for this distro is downloaded and checked against
// SHA256SUMS.txt, and the system's package manager installs it through pkexec,
// which asks for the administrator password the way the desktop does.

const RELEASES_LATEST = 'https://github.com/CaneBayComputers/zeltro-releases/releases/latest/download';
let linuxUpdateFile = '';

interface LinuxPackage { file: string; install: (pkg: string) => string[] }

function linuxPackage(): LinuxPackage | null {
  let ids = '';
  try {
    const osr = fs.readFileSync('/etc/os-release', 'utf8');
    ids = ` ${(osr.match(/^ID=(.*)$/m)?.[1] || '')} ${(osr.match(/^ID_LIKE=(.*)$/m)?.[1] || '')} `.replace(/"/g, '');
  } catch { return null; }
  if (/ (ubuntu|debian) /.test(ids)) return { file: 'zeltro-gui_amd64.deb', install: (p) => ['apt-get', 'install', '-y', p] };
  if (/ (fedora|rhel|centos) /.test(ids)) return { file: 'zeltro-gui.x86_64.rpm', install: (p) => ['dnf', 'install', '-y', p] };
  if (/ arch /.test(ids)) return { file: 'zeltro-gui-x86_64.pkg.tar.zst', install: (p) => ['pacman', '-U', '--noconfirm', p] };
  return null;
}

// GET with redirects (GitHub hands downloads to its storage host), to memory or
// to a file with progress.
function fetchUrl(url: string, opts: { toFile?: string; onProgress?: (pct: number) => void } = {}, hops = 0):
    Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': `ZeltroGUI/${appVersion()}` }, timeout: 30000 }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location && hops < 6) {
        res.resume();
        resolve(fetchUrl(new URL(res.headers.location, url).toString(), opts, hops + 1));
        return;
      }
      if (!opts.toFile || status !== 200) {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve({ status, body }));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0;
      const out = fs.createWriteStream(opts.toFile);
      res.on('data', (d: Buffer) => { got += d.length; if (total) opts.onProgress?.(Math.round((got / total) * 100)); });
      res.pipe(out);
      out.on('finish', () => resolve({ status, body: '' }));
      out.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timed out')));
  });
}

/** -1, 0 or 1. Understands 1.0.0-beta.5 style pre-releases. */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = String(v).replace(/^v/, '').split('-');
    return { nums: core!.split('.').map((n) => Number(n) || 0), pre: pre.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) };
  };
  const x = parse(a); const y = parse(b);
  for (let i = 0; i < 3; i++) if ((x.nums[i] || 0) !== (y.nums[i] || 0)) return (x.nums[i] || 0) > (y.nums[i] || 0) ? 1 : -1;
  const xp = x.pre.filter((p) => p !== ''); const yp = y.pre.filter((p) => p !== '');
  if (!xp.length || !yp.length) return xp.length === yp.length ? 0 : (xp.length ? -1 : 1);
  for (let i = 0; i < Math.max(xp.length, yp.length); i++) {
    const p = xp[i]; const q = yp[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p !== q) return (typeof p === 'number' && typeof q === 'number') ? (p > q ? 1 : -1) : (String(p) > String(q) ? 1 : -1);
  }
  return 0;
}

async function latestReleasedVersion(): Promise<string> {
  const res = await fetchUrl(`${RELEASES_LATEST}/latest.yml`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const v = res.body.match(/^version:\s*(\S+)/m)?.[1];
  if (!v) throw new Error('no version in latest.yml');
  return v;
}

async function downloadLinuxUpdate(sender: Electron.WebContents): Promise<void> {
  const pkg = linuxPackage();
  if (!pkg) throw new Error(t('sys.update.linuxUnsupported'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeltro-update-'));
  fs.chmodSync(dir, 0o755);   // the package manager reads it as root or its own user
  const file = path.join(dir, pkg.file);
  const send = () => { if (!sender.isDestroyed()) sender.send('app-update-progress', appUpdate); };
  await fetchUrl(`${RELEASES_LATEST}/${pkg.file}`, { toFile: file, onProgress: (pct) => {
    if (pct !== appUpdate.percent) { appUpdate = { ...appUpdate, state: 'downloading', percent: pct }; send(); }
  } });
  const sums = await fetchUrl(`${RELEASES_LATEST}/SHA256SUMS.txt`);
  const want = sums.body.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === pkg.file)?.[0];
  const have = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (!want || want !== have) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(t('sys.update.checksum'));
  }
  linuxUpdateFile = file;
  appUpdate = { ...appUpdate, state: 'ready', percent: 100 };
  send();
}

async function installLinuxUpdate(): Promise<{ ok: boolean; error?: string }> {
  const pkg = linuxPackage();
  if (!pkg || !linuxUpdateFile) return { ok: false, error: t('sys.update.linuxUnsupported') };
  // sudo first, without a prompt (-n): where it needs no password, nothing is
  // asked. pkexec goes through polkit, which ignores sudo's NOPASSWD and asked
  // for the password every time (Shawn, Oct 2026). It is the fallback only
  // when sudo wants a password (or is missing), never after a real failure,
  // which would just run the install twice.
  let result = await collect(spawn('sudo', ['-n', ...pkg.install(linuxUpdateFile)], { stdio: ['ignore', 'pipe', 'pipe'] }));
  if (result.code !== 0 && /password is required|a terminal is required|must have a tty|not in the sudoers|not allowed to execute|ENOENT|not found/i.test(result.stderr)) {
    result = await collect(spawn('pkexec', pkg.install(linuxUpdateFile), { stdio: ['ignore', 'pipe', 'pipe'] }));
  }
  if (result.code !== 0) {
    // 126/127: the password prompt was dismissed or pkexec is missing.
    return { ok: false, error: result.code === 126 ? t('sys.update.cancelled')
      : (result.stderr.trim().split('\n').pop() || t('sys.update.installFailed', { code: result.code })) };
  }
  restartLinuxApp();
  return { ok: true };
}

// Start a fresh Zeltro once this one has quit. Not app.relaunch(): on Linux
// Electron restarts through a helper with "no new privileges" set, the new
// copy inherits it, and sudo and pkexec can then never run in it. After an
// update, creating a project failed with "Could not authenticate for the hosts
// file change" until Zeltro was started by hand (Shawn, Oct 2026). A copy
// started from this process has this process's privileges.
function restartLinuxApp(): void {
  const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; exec "$0" "$@"`;
  spawn('/bin/sh', ['-c', script, process.execPath, ...process.argv.slice(1)], { detached: true, stdio: 'ignore' }).unref();
  app.exit(0);
}

// --- macOS ---------------------------------------------------------------------------
//
// The Mac app is not signed, and electron-updater's Mac updater (Squirrel)
// refuses an unsigned app. It is installed from our Homebrew tap, so it updates
// the same way: `brew upgrade` replaces the app bundle, and a restart runs the
// new one. A copy not installed through brew (a zip unpacked by hand) is
// replaced directly: the release's zip for this Mac's architecture is
// downloaded, checked against SHA256SUMS.txt, unpacked, and swapped in for the
// running bundle once Zeltro has quit. Downloaded here with Node, so it carries
// no quarantine flag and opens without Gatekeeper's unsigned-app block.

const MAC_CASK = 'canebaycomputers/zeltro/zeltro';
let macUpdateBundle = '';
// brew's path, when the update is a `brew upgrade` waiting for Zeltro to quit.
let macBrewPending = '';

function macBrew(): string | null {
  for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

/** The running app's bundle, e.g. /Applications/Zeltro.app. */
function macAppBundle(): string {
  return path.resolve(process.execPath, '..', '..', '..');
}

function macZipName(): string {
  return `Zeltro-mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}.zip`;
}

async function downloadMacUpdate(sender: Electron.WebContents): Promise<void> {
  const send = () => { if (!sender.isDestroyed()) sender.send('app-update-progress', appUpdate); };
  const brew = macBrew();
  if (brew && spawnSync(brew, ['list', '--cask', 'zeltro'], { stdio: 'ignore' }).status === 0) {
    // brew replaces the bundle when it upgrades, so it runs once this Zeltro
    // has quit (installMacUpdate), not now: updates download in the background
    // since Oct 2026, and the running app must not be swapped out under it.
    macUpdateBundle = '';
    macBrewPending = brew;
    appUpdate = { ...appUpdate, state: 'ready', percent: 100 };
    send();
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeltro-update-'));
  const file = path.join(dir, macZipName());
  await fetchUrl(`${RELEASES_LATEST}/${macZipName()}`, { toFile: file, onProgress: (pct) => {
    if (pct !== appUpdate.percent) { appUpdate = { ...appUpdate, state: 'downloading', percent: pct }; send(); }
  } });
  const sums = await fetchUrl(`${RELEASES_LATEST}/SHA256SUMS.txt`);
  const want = sums.body.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === macZipName())?.[0];
  const have = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (!want || want !== have) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(t('sys.update.checksum'));
  }
  const unpacked = path.join(dir, 'app');
  const unzip = await collect(spawn('/usr/bin/ditto', ['-x', '-k', file, unpacked], { stdio: ['ignore', 'pipe', 'pipe'] }));
  if (unzip.code !== 0 || !fs.existsSync(path.join(unpacked, 'Zeltro.app'))) throw new Error(unzip.stderr || 'unzip failed');
  macUpdateBundle = path.join(unpacked, 'Zeltro.app');
  appUpdate = { ...appUpdate, state: 'ready', percent: 100 };
  send();
}

function installMacUpdate(): { ok: boolean; error?: string } {
  if (macUpdateBundle) {
    // Swapped in once this process has gone, then opened: a running bundle is
    // not replaced from inside itself.
    const target = macAppBundle();
    const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; `
      + `rm -rf ${JSON.stringify(target)} && mv ${JSON.stringify(macUpdateBundle)} ${JSON.stringify(target)} && open ${JSON.stringify(target)}`;
    spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
    app.exit(0);
    return { ok: true };
  }
  if (macBrewPending) {
    // Upgraded once this process has gone, then opened again; if brew fails,
    // the old version opens, which still works. Its output is kept for a look.
    const target = macAppBundle();
    const log = path.join(os.tmpdir(), 'zeltro-brew-upgrade.log');
    const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; `
      + `HOMEBREW_NO_ENV_HINTS=1 ${JSON.stringify(macBrewPending)} upgrade --cask ${MAC_CASK} > ${JSON.stringify(log)} 2>&1; `
      + `open ${JSON.stringify(target)}`;
    spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
    app.exit(0);
    return { ok: true };
  }
  app.relaunch();
  app.exit(0);
  return { ok: true };
}

async function appUpdateStatus(sender: Electron.WebContents): Promise<RepoStatus> {
  const version = appVersion();
  const base: RepoStatus = {
    id: 'app', kind: 'app', label: PRODUCT, dir: '', branch: '', local: version, remote: version,
    behind: 0, ahead: 0, dirty: false
  };
  // A download in flight or finished is the answer; checking again would only
  // lose track of it.
  if (appUpdate.state === 'downloading' || appUpdate.state === 'ready') {
    return { ...base, remote: appUpdate.version, behind: 1, appState: appUpdate.state, percent: appUpdate.percent };
  }
  if (process.platform === 'linux' || process.platform === 'darwin') {
    try {
      const latest = await latestReleasedVersion();
      const newer = compareVersions(latest, version) > 0;
      appUpdate = { state: newer ? 'available' : 'none', version: latest, percent: 0, error: '' };
      return newer ? { ...base, remote: latest, behind: 1, appState: 'available' } : { ...base, remote: latest };
    } catch (error) {
      return { ...base, error: t('sys.update.unreachable', { detail: String((error as Error).message).split('\n')[0] }) };
    }
  }
  try {
    const result = await updaterFor(sender).checkForUpdates();
    const latest = result?.updateInfo?.version || version;
    const newer = latest !== version && result?.isUpdateAvailable !== false;
    appUpdate = { state: newer ? 'available' : 'none', version: latest, percent: 0, error: '' };
    return newer ? { ...base, remote: latest, behind: 1, appState: 'available' } : { ...base, remote: latest };
  } catch (error) {
    const message = String((error as Error).message);
    // Before the first release there is nothing to compare against, which is
    // not a failure: this copy is simply the newest there is.
    if (/No published versions/i.test(message)) return base;
    return { ...base, error: t('sys.update.unreachable', { detail: message.split('\n')[0] }) };
  }
}

ipcMain.handle('download-app-update', async (event: IpcMainInvokeEvent) => {
  if (!updatesFromReleases()) return { ok: false };
  try {
    appUpdate = { ...appUpdate, state: 'downloading', percent: 0 };
    if (process.platform === 'linux') {
      await downloadLinuxUpdate(event.sender);
      return { ok: true };
    }
    if (process.platform === 'darwin') {
      await downloadMacUpdate(event.sender);
      return { ok: true };
    }
    await updaterFor(event.sender).downloadUpdate();
    return { ok: true };
  } catch (error) {
    appUpdate = { ...appUpdate, state: 'available' };
    return { ok: false, error: (error as Error).message };
  }
});

ipcMain.handle('install-app-update', async () => {
  if (!updatesFromReleases() || appUpdate.state !== 'ready') return { ok: false };
  if (process.platform === 'linux') return installLinuxUpdate();
  if (process.platform === 'darwin') return installMacUpdate();
  // isSilent: the installer runs without its pages; forceRunAfter: Zeltro comes
  // back up when it is done.
  setImmediate(() => updaterFor().quitAndInstall(true, true));
  return { ok: true };
});

// --- Zeltro CLI on each host ------------------------------------------------------
//
// Script installs of the CLI are a git checkout (/usr/local/share/zeltro-cli),
// updated by `zeltro update`: a fast-forward pull that leaves running projects
// alone. So a host is "behind" when its checkout is behind its upstream, which
// is asked of the host itself, over whatever reaches it. A package install
// (/opt/zeltro-cli) updates through the system's package manager instead and
// is only reported.

// The installers clone the CLI with sudo, so on WSL and most remote hosts its
// checkout belongs to root. git then refuses to touch it as the user ("dubious
// ownership"), and couldn't write a fetch into it anyway: the check used to
// report "fetch failed" there, so those CLIs were never updated automatically.
// Now it reads with safe.directory for that one checkout, and asks the remote
// directly when it can't fetch. That can say "behind", but not by how much.
// (`zeltro update` itself pulls with sudo when it has to.)
const CLI_STATUS_SCRIPT = [
  'z=$(command -v zeltro || echo /usr/local/bin/zeltro)',
  'd=$(dirname "$(dirname "$(readlink -f "$z")")")',
  'if [ ! -d "$d/.git" ]; then echo KIND=package; exit 0; fi',
  'echo KIND=git',
  'g() { git -c safe.directory="$d" -C "$d" "$@"; }',
  'echo "LOCAL=$(g rev-parse --short HEAD 2>/dev/null)"',
  // core.fileMode=false: a file that only gained the executable bit (the
  // installers chmod +x every script) isn't an edit, and must not block updates.
  'echo "DIRTY=$(g -c core.fileMode=false status --porcelain --untracked-files=no 2>/dev/null | head -1 | wc -l)"',
  'if [ -w "$d/.git" ]; then',
  '  g fetch --quiet origin 2>/dev/null || echo FETCH=failed',
  '  echo "REMOTE=$(g rev-parse --short @{u} 2>/dev/null)"',
  '  echo "BEHIND=$(g rev-list --count HEAD..@{u} 2>/dev/null)"',
  '  echo "AHEAD=$(g rev-list --count @{u}..HEAD 2>/dev/null)"',
  'else',
  '  u=$(g rev-parse --abbrev-ref --symbolic-full-name @{u} 2>/dev/null)',
  '  r=$(g ls-remote origin "refs/heads/${u#*/}" 2>/dev/null | cut -f1)',
  '  if [ -z "$r" ]; then echo FETCH=failed',
  '  else',
  '    echo "REMOTE=$(printf %.7s "$r")"',
  '    if [ "$r" = "$(g rev-parse HEAD 2>/dev/null)" ] || g merge-base --is-ancestor "$r" HEAD 2>/dev/null; then echo BEHIND=0',
  '    else echo BEHIND=1; echo BEHIND_UNKNOWN=1; fi',
  '  fi',
  'fi'
].join('\n');

interface CliHostStatus {
  hostId: string;
  kind: 'git' | 'package' | 'unknown';
  local: string;
  remote: string;
  behind: number;
  /** Behind, by a count only a fetch could give. */
  behindUnknown?: boolean;
  dirty: boolean;
  /** Commits here that aren't upstream: a checkout someone works in. Never auto-updated. */
  ahead?: number;
  error?: string;
}

ipcMain.handle('cli-host-status', async (_event: IpcMainInvokeEvent, hostId: string): Promise<CliHostStatus> => {
  const base: CliHostStatus = { hostId, kind: 'unknown', local: '', remote: '', behind: 0, dirty: false };
  const result = await ghOn(hostId, CLI_STATUS_SCRIPT);
  const out = `${result.stdout}\n`;
  const field = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() || '';
  if (!field('KIND')) return { ...base, error: (result.stderr || '').split('\n')[0] || t('sys.update.hostUnreachable') };
  if (field('KIND') === 'package') return { ...base, kind: 'package' };
  if (field('FETCH') === 'failed') return { ...base, kind: 'git', local: field('LOCAL'), error: t('sys.update.fetchFailed') };
  return { ...base, kind: 'git', local: field('LOCAL'), remote: field('REMOTE'),
    behind: Number(field('BEHIND')) || 0, behindUnknown: field('BEHIND_UNKNOWN') === '1', dirty: field('DIRTY') === '1',
    ahead: Number(field('AHEAD')) || 0 };
});

// The installers chmod +x every script, and one (classify.sh) is committed
// without the bit, so every installed checkout shows it as changed. git then
// refuses any pull that touches that file, and older `zeltro update`s can't get
// past it. When file modes are the ONLY difference, putting them back to what's
// committed loses nothing, so it's done before every update. Real edits are
// left alone (the status check reports them).
const CLI_RESET_MODES_SCRIPT = [
  'z=$(command -v zeltro || echo /usr/local/bin/zeltro)',
  'd=$(dirname "$(dirname "$(readlink -f "$z")")")',
  '[ -d "$d/.git" ] || exit 0',
  'g() { git -c safe.directory="$d" -C "$d" "$@"; }',
  '[ -z "$(g -c core.fileMode=false status --porcelain --untracked-files=no 2>/dev/null)" ] || exit 0',
  'files=$(g diff --summary 2>/dev/null | sed -n "s/^ mode change [0-7]* => [0-7]* //p")',
  '[ -n "$files" ] || exit 0',
  'if [ -w "$d/.git" ]; then s=""; else s="sudo -n"; fi',
  'printf "%s\\n" "$files" | while IFS= read -r f; do $s git -c safe.directory="$d" -C "$d" checkout -- "$f"; done'
].join('\n');

// `zeltro update` without --full: the pull only. --full re-runs the platform
// installer and re-pulls images, which stops projects — never done unasked.
ipcMain.handle('cli-host-update', async (_event: IpcMainInvokeEvent, hostId: string) => {
  await ghOn(hostId, CLI_RESET_MODES_SCRIPT);
  const result = await executorFor(hostId).exec(['update', '--no-colors']);
  return { ok: result.code === 0, output: `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-3).join('\n') };
});

ipcMain.handle('check-updates', async (event: IpcMainInvokeEvent): Promise<RepoStatus[]> => {
  const installed = updatesFromReleases() ? [await appUpdateStatus(event.sender)] : [];
  return installed.concat(repoPaths().map(({ id, label, dir }) => {
    const branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
    const base: RepoStatus = {
      id, label, dir, branch, local: '', remote: '', behind: 0, ahead: 0, dirty: false
    };

    // Fetch touches remote-tracking refs only; the working tree is untouched.
    const fetched = git(dir, ['fetch', '--quiet', 'origin', branch]);
    if (fetched.code !== 0) {
      return { ...base, error: t('sys.update.unreachable', { detail: fetched.out.split('\n')[0] }) };
    }

    const local = git(dir, ['rev-parse', '--short', 'HEAD']).out;
    const remote = git(dir, ['rev-parse', '--short', `origin/${branch}`]).out;
    // Counted both ways: being ahead is not a problem to fix by pulling, and
    // saying "out of date" to someone with unpushed work would be wrong.
    const counts = git(dir, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`]).out;
    const [ahead, behind] = counts.split(/\s+/).map((n) => parseInt(n, 10) || 0);
    const dirty = git(dir, ['status', '--porcelain']).out !== '';

    return { ...base, local, remote, ahead: ahead || 0, behind: behind || 0, dirty };
  }));
});

// The GUI's own code as this run started. When the checkout's HEAD moves
// (an update here, or a sync from another machine), what's running is no
// longer what's on disk, and only a restart puts the new code in (Shawn, Nov
// 2026: say that, not "Review").
let startedGuiHead: string | null = null;
function guiHead(): string {
  const gui = repoPaths().find((r) => r.id === 'gui');
  return gui ? git(gui.dir, ['rev-parse', 'HEAD']).out.trim() : '';
}
app.whenReady().then(() => { startedGuiHead = guiHead(); });

ipcMain.handle('gui-code-changed', async () => {
  if (!startedGuiHead) return false;
  const now = guiHead();
  return !!now && now !== startedGuiHead;
});

// Start again, into the code on disk now.
ipcMain.handle('restart-app', async () => {
  if (process.platform === 'linux') { restartLinuxApp(); return; }
  app.relaunch();
  app.exit(0);
});

// Pull one repo. Refuses rather than risking someone's uncommitted work.
ipcMain.handle('update-repo', async (
  _event: IpcMainInvokeEvent,
  repoId: string
): Promise<{ ok: boolean; detail: string }> => {
  const repo = repoPaths().find((r) => r.id === repoId);
  if (!repo) return { ok: false, detail: t('sys.update.noCheckout', { repo: repoId }) };

  // A dirty tree is the case where a pull can destroy work, and it is also the
  // case where the fix is a human decision — commit, stash or discard — not
  // something to guess at.
  if (git(repo.dir, ['status', '--porcelain']).out !== '') {
    return { ok: false, detail: t('sys.update.uncommitted', { repo: repo.label }) };
  }

  const branch = git(repo.dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
  // --ff-only so a divergent history stops instead of producing a merge commit
  // or a conflicted tree that the person then has to unpick by hand.
  const pulled = git(repo.dir, ['pull', '--ff-only', 'origin', branch]);
  if (pulled.code !== 0) {
    return { ok: false, detail: pulled.out.split('\n').slice(0, 4).join(' ') || t('sys.update.pullFailed') };
  }

  // The GUI is TypeScript and dist/ is gitignored, so a pull on its own changes
  // nothing that actually runs.
  if (repoId === 'gui') {
    const built = runNpm(repo.dir, ['run', 'build-ts']);
    if (built.code !== 0) {
      return { ok: false, detail:
        t('sys.update.buildFailed', { detail: built.out.split('\n').slice(0, 3).join(' ') }) };
    }

  }
  return { ok: true, detail: pulled.out.split('\n')[0] || t('sys.update.updated') };
});

// --- GitHub ----------------------------------------------------------------
//
// Creating a repo during `zeltro new` needs `gh` authenticated ON THE HOST that
// runs the command, since that is where the git operations happen. So this is
// per host, like services and the AI agent.

interface GithubStatus {
  installed: boolean;
  version?: string;
  loggedIn: boolean;
  login?: string;
  scopes?: string[];
  /** Scopes `zeltro new --github` needs that the token does not have. */
  missingScopes?: string[];
  error?: string;
}

// What creating a repository actually requires. `repo` alone covers a personal
// repo; `admin:org` is only needed for one under an organisation, so it is
// reported rather than demanded.
const GH_REQUIRED_SCOPES = ['repo'];

async function ghOn(hostId: string, command: string): Promise<CommandResult> {
  const exec = executorFor(hostId) as any;
  if (hostId === 'local') {
    return new Promise((resolve) => {
      const child = spawn('sh', ['-c', command], { env: { ...process.env, NO_COLOR: '1' } });
      let out = ''; let err = '';
      child.stdout?.on('data', (d) => { out += d.toString(); });
      child.stderr?.on('data', (d) => { err += d.toString(); });
      child.on('close', (code) => resolve({ code: code ?? 1, stdout: out.trim(), stderr: err.trim() }));
      child.on('error', (e) => resolve({ code: 1, stdout: '', stderr: e.message }));
    });
  }
  if (typeof exec.execRaw !== 'function') {
    return { code: 1, stdout: '', stderr: t('sys.github.cannotRun', { host: hostId }) };
  }
  return exec.execRaw(`${REMOTE_PATH_PREFIX} ${command}`);
}

ipcMain.handle('get-github-status', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<GithubStatus> => {
  // Both at once: each is a round trip to the host (seconds under WSL).
  // JSON rather than the human output: the prose form is a formatted block with
  // ticks and indentation that changes between releases, and it goes to stderr.
  const [version, status] = await Promise.all([ghOn(hostId, 'gh --version'),
    ghOn(hostId, 'gh auth status --json hosts 2>/dev/null')]);
  if (version.code !== 0) {
    return { installed: false, loggedIn: false };
  }

  const versionLine = version.stdout.split('\n')[0] || 'gh';
  // An older gh has no --json here: its human output instead.
  let account = status.code === 0 ? parseGhAuthJson(status.stdout) : null;
  if (!account) {
    const text = await ghOn(hostId, 'gh auth status --hostname github.com 2>&1');
    account = parseGhAuthText(`${text.stdout}\n${text.stderr}`);
  }
  if (!account.loggedIn) return { installed: true, version: versionLine, loggedIn: false };
  return {
    installed: true,
    version: versionLine,
    loggedIn: true,
    login: account.login,
    scopes: account.scopes,
    missingScopes: GH_REQUIRED_SCOPES.filter((need) => !account!.scopes.includes(need))
  };
});

// Authenticate with a token the user pastes in.
//
// `--with-token` reads from stdin and is the only non-interactive way in. The
// browser flow needs a terminal to show a code in and a browser on the machine
// running it — neither of which exists over SSH.
//
// The token is piped straight through and never stored here: gh writes it to
// its own config on that host, which is where anything else would look for it.
ipcMain.handle('github-login', async (
  _event: IpcMainInvokeEvent,
  hostId: string,
  token: string
): Promise<{ ok: boolean; detail: string }> => {
  if (!/^gh[pousr]_[A-Za-z0-9]{20,}$/.test(token.trim())) {
    // Checked before it is sent anywhere, so a pasted password or a truncated
    // copy fails here rather than as an opaque gh error.
    return { ok: false, detail: t('sys.github.notAToken') };
  }

  const exec = executorFor(hostId) as any;
  const command = 'gh auth login --with-token';

  if (hostId === 'local') {
    return new Promise((resolve) => {
      const child = spawn('sh', ['-c', command], { env: { ...process.env, NO_COLOR: '1' } });
      let err = '';
      child.stderr?.on('data', (d) => { err += d.toString(); });
      child.on('close', (code) => resolve(code === 0
        ? { ok: true, detail: t('sys.github.signedIn') }
        : { ok: false, detail: err.trim().split('\n')[0] || t('sys.github.ghExited', { code }) }));
      child.on('error', (e) => resolve({ ok: false, detail: e.message }));
      child.stdin?.end(token.trim() + '\n');
    });
  }

  if (typeof exec.execRawWithInput !== 'function') {
    return { ok: false, detail: t('sys.github.cannotSignIn', { host: hostId }) };
  }
  const result = await exec.execRawWithInput(`${REMOTE_PATH_PREFIX} ${command}`, token.trim() + '\n');
  return result.code === 0
    ? { ok: true, detail: t('sys.github.signedIn') }
    : { ok: false, detail: (result.stderr || result.stdout).split('\n')[0] || t('sys.github.refusedToken') };
});

// Connecting GitHub in one click (Shawn, Nov 2026: "easy, like Lovable"): gh's
// own browser sign-in, run on the host. Without a terminal gh doesn't wait for
// Enter or open a browser itself; it prints a one-time code and the address,
// then waits for the approval. The app copies the code, opens GitHub's page
// here, and shows the code in case the copy didn't take. That works the same
// over SSH and WSL, where the old reason for a pasted token (no terminal to
// show the code in, no browser beside gh) no longer applies.
const githubLogins = new Map<string, LiveProcess>();
const GITHUB_DEVICE_URL = 'https://github.com/login/device';

ipcMain.handle('github-web-login-start', async (event: IpcMainInvokeEvent, hostId: string) => {
  const executor = executorFor(hostId);
  if (!executor.liveShell) return { ok: false, error: t('sys.github.cannotSignIn', { host: hostId }) };
  for (const [id, old] of githubLogins) { old.kill(); githubLogins.delete(id); }
  const id = crypto.randomUUID();
  // workflow on top of gh's defaults (repo, read:org, gist): a project brought
  // over from elsewhere often has a .github/workflows folder, and pushing one
  // without it is refused. BROWSER=true keeps a desktop host from opening a
  // second browser tab of its own.
  const proc = executor.liveShell(`${REMOTE_PATH_PREFIX} NO_COLOR=1 GH_PROMPT_DISABLED=1 BROWSER=true exec gh auth login --web `
    + '--hostname github.com --git-protocol https --scopes workflow');
  githubLogins.set(id, proc);
  const send = (ev: any) => { if (!event.sender.isDestroyed()) event.sender.send('github-login-event', { id, ...ev }); };
  let seen = '';
  let coded = false;
  proc.onData((chunk) => {
    seen = (seen + stripAnsi(chunk)).slice(-4000);
    const m = !coded && seen.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i);
    if (m) {
      coded = true;
      const code = m[1]!.toUpperCase();
      try { clipboard.writeText(code); } catch { /* shown on screen anyway */ }
      void shell.openExternal(GITHUB_DEVICE_URL);
      send({ event: 'code', code, url: GITHUB_DEVICE_URL });
    }
  });
  void proc.done.then(async (code) => {
    if (githubLogins.get(id) !== proc) return;
    githubLogins.delete(id);
    if (code === 0) {
      // So git itself (clone, push over https) uses the same sign-in.
      await ghOn(hostId, 'gh auth setup-git --hostname github.com').catch(() => null);
      send({ event: 'done' });
      return;
    }
    const lines = seen.split('\n').map((l) => l.trim()).filter((l) => l && !/one-time code|login\/device/i.test(l));
    send({ event: 'error', message: lines.slice(-2).join(' ') || t('sys.github.ghExited', { code }) });
  });
  return { ok: true, id };
});

ipcMain.handle('github-web-login-cancel', async () => {
  for (const proc of githubLogins.values()) proc.kill();
  githubLogins.clear();
  return { ok: true };
});

app.on('before-quit', () => { for (const proc of githubLogins.values()) proc.kill(); });

// The repositories Import lists: everything the signed-in account can reach
// (its own, its organisations', and ones it collaborates on), most recently
// pushed first. gh's jq keeps what crosses the wire to what the list shows.
ipcMain.handle('github-repos', async (_event: IpcMainInvokeEvent, hostId: string) => {
  const jq = '[.[] | {f: .full_name, n: .name, o: .owner.login, p: .private, d: (.description // ""), u: .clone_url, t: .pushed_at}]';
  const r = await ghOn(hostId, `gh api 'user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member' --jq '${jq}'`);
  if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout).split('\n')[0] || t('sys.github.refused') };
  try {
    const list = JSON.parse(r.stdout || '[]') as any[];
    return { ok: true, repos: list.map((x) => ({ fullName: String(x.f || ''), name: String(x.n || ''), owner: String(x.o || ''),
      private: !!x.p, description: String(x.d || ''), url: String(x.u || ''), updated: String(x.t || '') })).filter((x) => x.url) };
  } catch {
    return { ok: false, error: t('sys.github.statusUnreadable') };
  }
});

ipcMain.handle('github-setup-asked', async (_event: IpcMainInvokeEvent, mark = false) => {
  if (mark) writeUiSettings({ githubSetupAsked: true });
  return readUiSettings().githubSetupAsked === true;
});

ipcMain.handle('github-logout', async (
  _event: IpcMainInvokeEvent,
  hostId: string
): Promise<{ ok: boolean; detail: string }> => {
  const r = await ghOn(hostId, 'gh auth logout --hostname github.com');
  return r.code === 0
    ? { ok: true, detail: t('sys.github.signedOut') }
    : { ok: false, detail: (r.stderr || r.stdout).split('\n')[0] || t('sys.github.refused') };
});

// --- Attaching files to a project ------------------------------------------
//
// Files land in <project>/uploads/ and the agent is told the path. Deliberately
// no extraction here: Claude, Codex and Gemini all read PDFs, images and
// documents themselves, and far better than a bundled parser would. Building a
// pipeline to describe a PDF would duplicate — worse — something the thing on
// the other end already does. Transport and a path is the whole job.
//
// Works for remote projects over sftp, because the file has to be next to the
// code the agent is editing, and that code is on the host.

// Dot-prefixed and Zeltro-named on purpose. A bare `uploads/` collides with
// directories projects already have — WordPress has wp-content/uploads, Laravel
// has storage/app/public/uploads — and a name that might be the project's own is
// a name someone will eventually commit, deploy or delete by mistake.
const UPLOAD_DIR = '.zeltro-uploads';

// The folder is Zeltro's, not the project's: listed in the repository's own
// .git/info/exclude (never its .gitignore, which is the project's), so it is
// never committed. A Lovable repo syncs both ways, and a committed
// .zeltro-uploads/ would have turned up in the user's Lovable project (Oct
// 2026). Quiet when the project is not a git repository.
const EXCLUDE_UPLOADS_SCRIPT = (projectDir: string) =>
  `d=${JSON.stringify(projectDir)}; [ -d "$d/.git" ] || exit 0; f="$d/.git/info/exclude"; `
  + `mkdir -p "$d/.git/info"; grep -qxF '/${UPLOAD_DIR}/' "$f" 2>/dev/null || printf '%s\n' '/${UPLOAD_DIR}/' >> "$f"`;

// Keep the name, drop the path and anything that could climb out of the folder.
function safeUploadName(original: string): string {
  const base = path.basename(original).replace(/[/\\]/g, '');
  return base.replace(/^\.+/, '').replace(/[\x00-\x1f]/g, '') || 'upload';
}

ipcMain.handle('attach-files', async (
  _event: IpcMainInvokeEvent,
  hostId: string,
  projectName: string,
  filePaths: string[]
): Promise<{ ok: boolean; attached: string[]; error?: string }> => {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { ok: false, attached: [], error: t('sys.attach.noFiles') };
  }

  try {
    if (hostId === 'local') {
      const dir = path.join(getProjectsDir(), projectName, UPLOAD_DIR);
      fs.mkdirSync(dir, { recursive: true });
      spawnSync('/bin/sh', ['-c', EXCLUDE_UPLOADS_SCRIPT(path.dirname(dir))], { stdio: 'ignore' });
      const attached: string[] = [];
      for (const src of filePaths) {
        const name = safeUploadName(src);
        fs.copyFileSync(src, path.join(dir, name));
        attached.push(`${UPLOAD_DIR}/${name}`);
      }
      return { ok: true, attached };
    }

    // Remote: the projects directory is whatever THAT host's config says.
    const executor = executorFor(hostId) as any;
    const dirResult = await executor.exec(['projects-dir']);
    const projectsDir = (dirResult.stdout || '').trim();
    if (dirResult.code !== 0 || !projectsDir) {
      return { ok: false, attached: [], error: t('sys.attach.noProjectsDir', { host: hostId }) };
    }

    const remoteDir = `${projectsDir}/${projectName}/${UPLOAD_DIR}`;
    const mk = await executor.execRaw(`mkdir -p ${JSON.stringify(remoteDir)} && { ${EXCLUDE_UPLOADS_SCRIPT(`${projectsDir}/${projectName}`)}; } || true`);
    if (mk.code !== 0) {
      return { ok: false, attached: [], error: t('sys.attach.cannotCreate', { dir: remoteDir, detail: mk.stderr }) };
    }

    if (typeof executor.putFile === 'function') {
      const attached: string[] = [];
      for (const src of filePaths) {
        const name = safeUploadName(src);
        await executor.putFile(src, `${remoteDir}/${name}`);
        attached.push(`${UPLOAD_DIR}/${name}`);
      }
      return { ok: true, attached };
    }

    const conn = await executor.connect();
    const attached = await new Promise<string[]>((resolve, reject) => {
      conn.sftp((err: any, sftp: any) => {
        if (err) return reject(err);
        const done: string[] = [];
        const next = (i: number): void => {
          if (i >= filePaths.length) { resolve(done); return; }
          const name = safeUploadName(filePaths[i]!);
          sftp.fastPut(filePaths[i], `${remoteDir}/${name}`, (putErr: any) => {
            if (putErr) return reject(putErr);
            done.push(`${UPLOAD_DIR}/${name}`);
            next(i + 1);
          });
        };
        next(0);
      });
    });
    return { ok: true, attached };
  } catch (error) {
    return { ok: false, attached: [], error: (error as Error).message };
  }
});

// Pick files to attach. Multi-select, no extension filter: the agent decides
// what it can make sense of, and a filter here would only be a guess at that.
ipcMain.handle('choose-files', async (): Promise<string[]> => {
  const result = await dialog.showOpenDialog({
    title: t('sys.dialogs.attachFiles'),
    properties: ['openFile', 'multiSelections'],
    buttonLabel: t('sys.dialogs.attach')
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('get-platform-capabilities', async (): Promise<{
  platform: string; localZeltro: boolean; remoteOnly: boolean; wslSupported: boolean; wsl: boolean;
}> => ({
  platform: process.platform,
  localZeltro: process.platform !== 'win32' && checkZeltroStatus() === 'configured',
  remoteOnly: process.platform === 'win32',
  // Windows can run Zeltro in WSL2 once setup has made a distro for it.
  wslSupported: wslSupported(),
  wsl: wslSupported() && readWslHost(wslStateFiles()) !== null
}));

// --- Installing Zeltro (CLI and Docker) on a host ------------------------------
//
// The app puts Zeltro on this computer (Linux or macOS) or on an SSH host
// itself, so a downloaded package, or a bare server, needs nothing else. The
// CLI's own platform installer does the work, Docker included; it runs without
// a terminal, but calls sudo, which nothing here could answer. So when sudo
// needs a password, the person types it once in the app, and it's used for a
// short-lived passwordless-sudo grant (/etc/sudoers.d/zeltro-install-<user>)
// that is removed as soon as install and configure are done, and removes
// itself after two hours whatever happens. The password is only ever written
// to sudo's stdin: never logged, stored or put on a command line.
// (Windows has its own path: the WSL setup, which installs the same way.)
const CLI_INSTALLER_BASE = 'https://raw.githubusercontent.com/CaneBayComputers/zeltro-cli/master';
const CLI_INSTALLERS: Record<string, string> = {
  ubuntu: 'install-ubuntu.sh', fedora: 'install-fedora.sh', arch: 'install-arch.sh', mac: 'install-mac.sh'
};

const DETECT_PLATFORM_SCRIPT = [
  'if [ "$(uname -s)" = Darwin ]; then echo PLATFORM=mac; exit 0; fi',
  '. /etc/os-release 2>/dev/null',
  'for id in $ID $ID_LIKE; do case "$id" in',
  '  ubuntu|debian) echo PLATFORM=ubuntu; exit 0 ;;',
  '  fedora|rhel|centos|rocky|almalinux) echo PLATFORM=fedora; exit 0 ;;',
  '  arch|manjaro|endeavouros|garuda) echo PLATFORM=arch; exit 0 ;;',
  'esac; done',
  'echo "PLATFORM=unsupported:${PRETTY_NAME:-$(uname -s)}"'
].join('\n');

const SUDO_GRANT_SCRIPT = [
  'u=$(id -un)',
  "g=$(cat <<'GRANT'",
  'n=$(printf %s "$1" | tr -c "A-Za-z0-9_-" _)',
  'f="/etc/sudoers.d/zeltro-install-$n"',
  'printf "%s ALL=(ALL) NOPASSWD: ALL\\n" "$1" > "$f" && chmod 440 "$f" || exit 2',
  'if command -v visudo >/dev/null 2>&1 && ! visudo -cf "$f" >/dev/null 2>&1; then rm -f "$f"; exit 3; fi',
  `nohup sh -c 'sleep 7200; rm -f "$0"' "$f" >/dev/null 2>&1 </dev/null &`,
  'GRANT',
  ')',
  `sudo -S -p '' sh -c "$g" _ "$u"`
].join('\n');

const SUDO_REVOKE_SCRIPT =
  'n=$(printf %s "$(id -un)" | tr -c "A-Za-z0-9_-" _); sudo -n rm -f "/etc/sudoers.d/zeltro-install-$n"';

const FIND_ZELTRO_SCRIPT = [
  ...REMOTE_ZELTRO_CANDIDATES.map((c) => `[ -x ${c} ] && { echo BIN=${c}; exit 0; }`),
  'c=$(command -v zeltro 2>/dev/null) && echo BIN=$c',
  'true'
].join('\n');

type HostRun = (script: string, opts?: { input?: string; onData?: (chunk: string) => void }) => Promise<CommandResult>;

function hostRunner(hostId: string): HostRun {
  if (hostId === 'local') {
    return (script, opts = {}) => new Promise((resolve) => {
      const child = spawn('bash', ['-c', script], {
        cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' }
      });
      let stdout = ''; let stderr = '';
      child.stdout?.on('data', (d: Buffer) => { const s = d.toString(); stdout += s; opts.onData?.(s); });
      child.stderr?.on('data', (d: Buffer) => { const s = d.toString(); stderr += s; opts.onData?.(s); });
      child.on('close', (code) => resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
      child.on('error', (e) => resolve({ code: 1, stdout: '', stderr: e.message }));
      child.stdin?.end(opts.input ?? '');
    });
  }
  const exec = executorFor(hostId) as any;
  if (typeof exec.execRawStream === 'function') {
    return (script, opts = {}) => exec.execRawStream(script, opts.onData || (() => { /* quiet */ }), opts.input);
  }
  return async () => ({ code: 1, stdout: '', stderr: t('sys.ssh.unknownHost', { host: hostId }) });
}

interface HostSetupOptions { password?: string; gitName?: string; gitEmail?: string; projectsDir?: string; }
interface HostSetupResult {
  ok: boolean;
  reason?: 'password' | 'wrongPassword' | 'unsupported' | 'install' | 'configure';
  detail?: string;
}

async function hostSetup(hostId: string, opts: HostSetupOptions, onData: (chunk: string) => void): Promise<HostSetupResult> {
  const run = hostRunner(hostId);
  const line = (text: string) => onData(`\n${text}\n`);

  const detected = (await run(DETECT_PLATFORM_SCRIPT)).stdout.match(/PLATFORM=(.*)/)?.[1]?.trim() || 'unsupported:';
  const installer = CLI_INSTALLERS[detected];
  if (!installer) {
    return { ok: false, reason: 'unsupported', detail: t('sys.hostSetup.unsupported', { os: detected.replace(/^unsupported:/, '') || '?' }) };
  }

  let granted = false;
  if ((await run('sudo -n true')).code !== 0) {
    if (!opts.password) return { ok: false, reason: 'password' };
    const grant = await run(SUDO_GRANT_SCRIPT, { input: `${opts.password}\n` });
    if (grant.code !== 0 || (await run('sudo -n true')).code !== 0) {
      return grant.code === 1
        ? { ok: false, reason: 'wrongPassword' }
        : { ok: false, reason: 'install', detail: t('sys.hostSetup.sudoFailed', { code: grant.code }) };
    }
    granted = true;
  }

  try {
    let bin = (await run(FIND_ZELTRO_SCRIPT)).stdout.match(/BIN=(.*)/)?.[1]?.trim() || '';
    if (!bin) {
      line(t('sys.hostSetup.installing'));
      const installed = await run([
        'set -e', 'cd ~',
        `curl -fsSL ${CLI_INSTALLER_BASE}/${installer} -o /tmp/zeltro-install.sh`,
        'bash /tmp/zeltro-install.sh < /dev/null'
      ].join('\n'), { onData });
      // Judged by looking, as the WSL setup does, not by the installer's words.
      bin = (await run(FIND_ZELTRO_SCRIPT)).stdout.match(/BIN=(.*)/)?.[1]?.trim() || '';
      if (!bin) {
        return { ok: false, reason: 'install', detail: t('sys.hostSetup.installFailed', { code: installed.code }) };
      }
    }

    const configured = (await run('grep -qs "^PROJECTS_DIR=" /etc/zeltro-cli/.env')).code === 0;
    if (!configured) {
      line(t('sys.hostSetup.configuring'));
      const args = ['configure', '--non-interactive'];
      if (opts.gitName) args.push('--git-name', opts.gitName);
      if (opts.gitEmail) args.push('--git-email', opts.gitEmail);
      if (opts.projectsDir) args.push('--projects-dir', opts.projectsDir);
      // A fresh login for this one command: the installer has just added the
      // user to the docker group, which this session doesn't have yet. sudo
      // -u re-reads the groups (on Linux; macOS's Docker has no such group).
      const command = `${REMOTE_PATH_PREFIX} NO_COLOR=1 ${shq(bin)} ${args.map(shq).join(' ')}`;
      const configure = await run(detected === 'mac'
        ? command
        : `sudo -n -u "$(id -un)" -H env PATH="$PATH" bash -c ${shq(command)}`, { onData });
      if (configure.code !== 0 || (await run('grep -qs "^PROJECTS_DIR=" /etc/zeltro-cli/.env')).code !== 0) {
        return { ok: false, reason: 'configure', detail: t('sys.hostSetup.configureFailed', { code: configure.code }) };
      }
    } else {
      // Configured already, as after a configure that wrote its settings and
      // then failed starting a service (a port an old install still held, on
      // Joe's laptop): setup isn't done until the shared services run.
      line(t('sys.hostSetup.startingServices'));
      const command = `${REMOTE_PATH_PREFIX} NO_COLOR=1 ${shq(bin)} start-services`;
      const started = await run(detected === 'mac'
        ? command
        : `sudo -n -u "$(id -un)" -H env PATH="$PATH" bash -c ${shq(command)}`, { onData });
      if (started.code !== 0) {
        return { ok: false, reason: 'configure', detail: t('sys.hostSetup.servicesFailed', { code: started.code }) };
      }
    }
    return { ok: true };
  } finally {
    if (granted) await run(SUDO_REVOKE_SCRIPT);
    // A new connection picks up the docker group, and the path to zeltro.
    if (hostId !== 'local') executors.delete(hostId);
  }
}

ipcMain.handle('host-setup', async (event: IpcMainInvokeEvent, hostId: string, opts: HostSetupOptions = {}) => {
  const send = (text: string) => { if (!event.sender.isDestroyed()) event.sender.send('host-setup-data', { hostId, text }); };
  try {
    return await hostSetup(hostId, opts || {}, send);
  } catch (error) {
    return { ok: false, reason: 'install', detail: (error as Error).message };
  }
});

// Whether a host's sudo needs a password, so the password field is shown only
// where it's needed.
ipcMain.handle('host-sudo-needs-password', async (_event: IpcMainInvokeEvent, hostId: string) =>
  (await hostRunner(hostId)('sudo -n true')).code !== 0);

// Run `zeltro configure` on a remote host.
//
// Offered when the connection test finds Zeltro installed but unconfigured.
// It needs sudo — it writes /etc/hosts and sets up Docker networks — and sudo
// over a non-interactive ssh session cannot answer a password prompt. Hosts with
// passwordless sudo succeed; the rest get told exactly that rather than a
// timeout, because the fix is a one-off on that machine and no amount of
// retrying from here will help.
ipcMain.handle('configure-ssh-host', async (
  _event: IpcMainInvokeEvent,
  profile: SshProfile
): Promise<{ ok: boolean; detail: string }> => {
  const exec = new SshExecutor(profile);
  try {
    // -n so sudo fails immediately rather than waiting on a prompt nobody can
    // answer. Without it this hangs until the ssh timeout, and the user is told
    // "timed out" for what is really "this host needs a password".
    const probe = await exec.execRaw('sudo -n true');
    if (probe.code !== 0) {
      return { ok: false, detail: t('sys.configure.sudoNeedsPassword') };
    }

    const result = await exec.exec(['configure', '--non-interactive', '--json-output']);
    if (result.code !== 0) {
      return { ok: false, detail: result.stderr || result.stdout || t('sys.configure.exited', { code: result.code }) };
    }
    return { ok: true, detail: t('sys.configure.done') };
  } finally {
    exec.dispose();
  }
});

// The renderer asks for commands by name. Rewrite the one command that is ours
// and leave everything else (docker, git) alone — those genuinely are expected
// to be on PATH, and silently rewriting them would hide a real misconfiguration.
function resolveIfZeltro(command: string, args: string[]): { command: string; args: string[] } {
  if (command === 'docker') return withDockerGroup(command, args);
  if (command !== 'zeltro') return { command, args };

  const zeltro = resolveZeltro();
  return withDockerGroup(zeltro.command, [...zeltro.prefix, ...args]);
}

// Installing Zeltro adds the user to the docker group, but group membership
// only applies from the next login: until then this app, and everything it
// starts, can't reach Docker ("permission denied on docker.sock"). Rather than
// telling people to log out, zeltro and docker run under `sg docker` for as
// long as that's the case. Read on every call: cheap, and it stops the moment
// they've logged in again.
function dockerGroupPending(): boolean {
  if (process.platform !== 'linux' || typeof process.getgroups !== 'function') return false;
  try {
    const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith('docker:'));
    if (!line) return false;
    const [, , gid, members = ''] = line.split(':');
    if (!members.split(',').map((m) => m.trim()).includes(os.userInfo().username)) return false;
    return !process.getgroups().includes(Number(gid));
  } catch {
    return false;
  }
}

function withDockerGroup(command: string, args: string[]): { command: string; args: string[] } {
  if (!dockerGroupPending() || !resolveBinary('sg')) return { command, args };
  return { command: 'sg', args: ['docker', '-c', [command, ...args].map(shq).join(' ')] };
}

// Read a single KEY=value out of Zeltro's config. Returns null when the file is
// absent, the key is missing, or the value is empty.
function readEnvValue(key: string): string | null {
  try {
    const envPath = zeltroEnvPath();
    if (!fs.existsSync(envPath)) return null;

    const match = fs.readFileSync(envPath, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
    const value = match?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';

    return value === '' ? null : value;
  } catch (error) {
    debugLog('Failed to read Zeltro config', { key, error: (error as Error).message });
    return null;
  }
}

function checkZeltroStatus(): ZeltroStatus {
  try {
    // Resolve rather than trusting PATH. This ran a bare `zeltro`, so on any
    // launch without /usr/local/bin on PATH — a .desktop entry, or a macOS app
    // opened from Finder — it threw and the app decided Zeltro was not
    // installed, showing the installer instead of the dashboard. It is the
    // first decision the app makes, so getting it wrong replaces the whole UI.
    const zeltro = resolveZeltro();
    execSync([...[zeltro.command, ...zeltro.prefix].map((part) => `'${part}'`), 'help', '--no-colors'].join(' '),
             { stdio: 'pipe' });

    // Installed. Configured means the env file exists AND names a projects
    // directory — `zeltro configure` writes PROJECTS_DIR, and every project
    // command depends on it.
    if (!fs.existsSync(zeltroEnvPath())) {
      return 'not-configured';
    }

    return readEnvValue('PROJECTS_DIR') !== null ? 'configured' : 'not-configured';
  } catch (error) {
    return 'not-installed';
  }
}

// Every install walks through the first run again, once, when this moves
// (Shawn, Nov 2026: the beta with the new first run shows it to everyone, not
// only to new installs). Only the answers that bring each step back are
// cleared: the language, the terms, and whether the AI and GitHub steps were
// asked. Projects, AI profiles, hosts, keys and the free credit's "used" mark
// all stay.
const FIRST_RUN_VERSION = '2026-11-09';
let firstRunForced = false;

function forceFirstRunOnce(): void {
  const settings = readUiSettings();
  if (settings.firstRunVersion === FIRST_RUN_VERSION) return;
  firstRunForced = true;
  writeUiSettings({ firstRunVersion: FIRST_RUN_VERSION, languageChosen: false, termsAccepted: '',
    aiSetupAsked: false, githubSetupAsked: false });
}

ipcMain.handle('first-run-forced', async () => firstRunForced);

// The language has to be known before the menu is built or a page paints.
app.whenReady().then(() => { forceFirstRunOnce(); applyStoredLanguage(); createWindow(); });

// The app preview is someone's project, i.e. any web page: it gets no Node, no
// preload and a sandbox, whatever the markup asked for, and only http(s). Links
// that open a new window go to the real browser instead of a bare Electron one.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (attach, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    if (params.src && !/^https?:\/\//i.test(params.src)) attach.preventDefault();
  });
  if (contents.getType() === 'webview') {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    watchPreviewPosts(contents.session);
    contents.once('destroyed', () => { previewPosted.delete(contents.id); previewLastGet.delete(contents.id); previewLoads.delete(contents.id); });
  }
});

// Previews whose page is the answer to a form POST. Electron cancels a reload
// of one without a word (Chromium's "Confirm form resubmission" has no dialog
// here), so after an agent's edit `zeltro gui preview` reloaded nothing, while
// --path / did (Bugsink ZELTRO-GUI-9, Oct 2026). The page the form was sent
// from is loaded again instead: sending the form again could repeat what it
// did, and its own address often answers only POST (a GET of a Laravel search
// route is a 405).
const previewPosted = new Set<number>();
const previewLastGet = new Map<number, string>();
const watchedSessions = new WeakSet<Electron.Session>();

// What each preview's last page load got: how the page itself answered, and
// every request of its own that failed (styles, scripts, images, fonts,
// data), for the check after the agent's turn (preview-health). Reset when a
// new page starts loading.
interface PreviewLoad { mainUrl: string; mainStatus: number; failed: Array<{ url: string; status: number; type: string; error?: string }>; }
const previewLoads = new Map<number, PreviewLoad>();

function watchPreviewPosts(ses: Electron.Session): void {
  if (watchedSessions.has(ses)) return;
  watchedSessions.add(ses);
  const loadOf = (id: number): PreviewLoad => {
    let l = previewLoads.get(id);
    if (!l) { l = { mainUrl: '', mainStatus: 0, failed: [] }; previewLoads.set(id, l); }
    return l;
  };
  ses.webRequest.onCompleted({ urls: ['http://*/*', 'https://*/*'] }, (details) => {
    if (!details.webContentsId) return;
    const l = loadOf(details.webContentsId);
    if (details.resourceType === 'mainFrame') { l.mainUrl = details.url; l.mainStatus = details.statusCode; return; }
    if (details.statusCode >= 400 && l.failed.length < 40) {
      l.failed.push({ url: details.url, status: details.statusCode, type: details.resourceType });
    }
  });
  ses.webRequest.onErrorOccurred({ urls: ['http://*/*', 'https://*/*'] }, (details) => {
    if (!details.webContentsId || details.resourceType === 'mainFrame') return;
    // Cut short by a navigation or blocked on purpose: not the app's fault.
    if (/ERR_ABORTED|ERR_BLOCKED/.test(details.error)) return;
    const l = loadOf(details.webContentsId);
    if (l.failed.length < 40) l.failed.push({ url: details.url, status: 0, type: details.resourceType, error: details.error });
  });
  ses.webRequest.onSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details) => {
    if (details.resourceType !== 'mainFrame' || !details.webContentsId) return;
    // A new page: what the last one got no longer counts.
    previewLoads.set(details.webContentsId, { mainUrl: details.url, mainStatus: 0, failed: [] });
    if (details.method === 'POST') {
      previewPosted.add(details.webContentsId);
    } else {
      previewPosted.delete(details.webContentsId);
      previewLastGet.set(details.webContentsId, details.url);
    }
  });
}

ipcMain.handle('preview-reload', async (event: IpcMainInvokeEvent, contentsId: number) => {
  const guest = previewGuest(event, contentsId);
  if (!guest) return;
  if (previewPosted.has(guest.id)) await guest.loadURL(previewLastGet.get(guest.id) || guest.getURL()).catch(() => null);
  else guest.reload();
});

// The check after the agent's turn (renderer.ts, checkPreviewHealth): what
// the page's load got, and what's on it, read in a world of its own so the
// page can't answer for itself.
ipcMain.handle('preview-health', async (event: IpcMainInvokeEvent, contentsId: number) => {
  const guest = previewGuest(event, contentsId);
  if (!guest) return null;
  const load = previewLoads.get(guest.id) || { mainUrl: guest.getURL(), mainStatus: 0, failed: [] };
  const page = await guest.executeJavaScriptInIsolatedWorld(PICKER_WORLD + 1, [{ code: `(() => {
    const b = document.body;
    const text = b ? (b.innerText || '').replace(/\\s+/g, ' ').trim() : '';
    const imgs = [...document.images];
    return {
      url: location.href, path: location.pathname, title: document.title,
      textLength: text.length, text: text.slice(0, 160),
      password: !!document.querySelector('input[type=password]'),
      brokenImages: imgs.filter((i) => i.complete && i.naturalWidth === 0 && i.getAttribute('src')).map((i) => i.currentSrc || i.src).slice(0, 5),
      media: imgs.length + document.querySelectorAll('canvas, svg, video').length,
      unstyled: document.styleSheets.length === 0 && !document.querySelector('[style]')
    };
  })()` }]).catch(() => null);
  return { ...load, page };
});

// "Chat about element" in the app preview (element-picker.ts). The script runs in a
// world of its own inside the page, so the page can't see it or answer for it,
// and only in a preview this window owns. A page that navigates away or goes
// mid-pick ends the pick with nothing, rather than leaving the button stuck.
const PICKER_WORLD = 1001;

function previewGuest(event: IpcMainInvokeEvent, contentsId: number): Electron.WebContents | null {
  const guest = webContents.fromId(contentsId);
  return guest && guest.getType() === 'webview' && guest.hostWebContents === event.sender ? guest : null;
}

ipcMain.handle('preview-pick', async (event: IpcMainInvokeEvent, contentsId: number, labels: PickerLabels) => {
  const guest = previewGuest(event, contentsId);
  if (!guest) return null;
  return new Promise<PickedElement | null>((resolve) => {
    let over = false;
    const done = (value: PickedElement | null) => {
      over = true;
      guest.off('destroyed', gone);
      guest.off('did-start-navigation', navigated);
      resolve(value);
    };
    const gone = () => done(null);
    // Electron 28 passes a details object first and the old positional
    // arguments after it.
    const navigated = (details: any, _url?: string, inPlace?: boolean, mainFrame?: boolean) => {
      if ((details?.isMainFrame ?? mainFrame) && !(details?.isSameDocument ?? inPlace)) done(null);
    };
    guest.once('destroyed', gone);
    guest.on('did-start-navigation', navigated);
    void pageSettled(guest, () => over)
      .then(() => (over ? null : guest.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: pickerScript(labels) }], true)))
      .then((value) => done(value || null), () => done(null));
  });
});

// Electron runs a script only once the page has finished loading, and a page
// waiting on something that never comes (a font host that doesn't answer, a dev
// server's client at an address this computer can't reach) never finishes.
// The picker then never started: the button showed it on, the click went to
// the page and pressed whatever was there, and the reload button spun for good
// (Oct 2026). A page that is up is stopped, as Esc does in a browser, so the
// picker starts; one whose document hasn't arrived yet is waited for first.
// `over`: the pick ended meanwhile (the page went), so nothing is stopped.
async function pageSettled(guest: Electron.WebContents, over: () => boolean): Promise<void> {
  if (!guest.isLoadingMainFrame()) return;
  // The page's own world, which Electron doesn't hold back while loading.
  const state = await guest.mainFrame.executeJavaScript('document.readyState').catch(() => 'loading');
  if (state === 'loading') await new Promise<void>((resolve) => guest.once('dom-ready', () => resolve()));
  if (!over() && !guest.isDestroyed() && guest.isLoadingMainFrame()) guest.stop();
}

ipcMain.handle('preview-pick-cancel', async (event: IpcMainInvokeEvent, contentsId: number) => {
  const guest = previewGuest(event, contentsId);
  if (guest) await guest.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: cancelPickScript }]).catch(() => null);
});

// The outline on the last pick, taken off once the message about it is sent.
ipcMain.handle('preview-pick-clear', async (event: IpcMainInvokeEvent, contentsId: number) => {
  const guest = previewGuest(event, contentsId);
  if (guest) await guest.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: clearMarkScript }]).catch(() => null);
});

app.on('window-all-closed', (): void => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', (): void => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// IPC handler for renderer console messages
ipcMain.handle('renderer-log', async (event: IpcMainInvokeEvent, ...args: any[]): Promise<void> => {
  console.log('🔥 RENDERER LOG:', ...args);
  debugLog('RENDERER LOG', args);
});

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

// IPC handlers for communicating with Zeltro CLI
ipcMain.handle('execute-zeltro-script', async (event: IpcMainInvokeEvent, scriptName: string, args: string[] = []): Promise<CommandResult> => {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(ZELTRO_CLI_DIR)) {
      reject(new Error('Zeltro CLI not found'));
      return;
    }

    // Scripts live under src/scripts/, not scripts/.
    const scriptPath: string = path.join(ZELTRO_CLI_DIR, 'src', 'scripts', scriptName);

    const childProcess: ChildProcess = spawn('bash', [scriptPath, ...args], {
      cwd: ZELTRO_CLI_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' }
    });

    let stdout: string = '';
    let stderr: string = '';

    childProcess.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    childProcess.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    childProcess.on('close', (code: number | null) => {
      resolve({
        code: code ?? 1,
        stdout,
        stderr
      });
    });

    childProcess.on('error', (error: Error) => {
      reject(error);
    });
  });
});

// New handler for zeltro command
// Function to refresh sudo timestamp for operations that need it
async function refreshSudoTimestamp(): Promise<boolean> {
  return new Promise((resolve) => {
    debugLog('Refreshing sudo timestamp for hosts file modification');
    
    const childProcess: ChildProcess = spawn('sudo', ['-v'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    
    childProcess.on('close', (code: number) => {
      if (code === 0) {
        debugLog('Sudo timestamp refreshed successfully');
        resolve(true);
      } else {
        debugLog('Failed to refresh sudo timestamp', { exitCode: code });
        resolve(false);
      }
    });
    
    childProcess.on('error', (error: Error) => {
      debugLog('Error refreshing sudo timestamp', error);
      resolve(false);
    });
  });
}

ipcMain.handle('execute-zeltro', async (event: IpcMainInvokeEvent, subcommand: string, args: string[] = []): Promise<CommandResult> => {
  return new Promise(async (resolve, reject) => {
    // Commands that modify hosts file need sudo timestamp. `install` runs
    // `zeltro setup` + `zeltro up` internally, so it needs one too.
    const sudoCommands = ['new', 'clone', 'setup', 'install'];
    if (sudoCommands.includes(subcommand)) {
      debugLog(`Command '${subcommand}' requires sudo, refreshing timestamp`);
      const sudoSuccess = await refreshSudoTimestamp();
      if (!sudoSuccess) {
        resolve({
          code: 1,
          stdout: '',
          stderr: t('sys.zeltro.sudoFailed')
        });
        return;
      }
    }
    
    // Callers own their flags. `--json-output` is NOT added here: it suppresses
    // all human-readable output including error text, so a command can fail with
    // an empty stdout. Only pass it where the caller actually parses JSON, and
    // always judge success by the exit code.
    const allArgs: string[] = [subcommand, ...args];

    // Collect a spawned process into a CommandResult. Listeners are attached to
    // the process that is actually running — the previous version re-assigned
    // the variable in the fallback path and left the listeners on the dead one,
    // so the fallback never resolved.
    const run = (command: string, commandArgs: string[]): ChildProcess => {
      const child: ChildProcess = spawn(command, commandArgs, {
        cwd: os.homedir(), // Run from user's home directory
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1' }
      });

      let stdout: string = '';
      let stderr: string = '';

      child.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      child.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      child.on('close', (code: number | null) => {
        debugLog('Zeltro command finished', { subcommand, args, code });
        resolve({ code: code ?? 1, stdout, stderr });
      });

      return child;
    };

    const zeltro = resolveZeltro();
    const child: ChildProcess = run(zeltro.command, [...zeltro.prefix, ...allArgs]);
    child.on('error', (error: Error) => reject(error));
  });
});

interface CatalogApp {
  slug: string;
  display: string;
  database: string;
  note: string;
}

// The app catalogue is generated by the CLI from its installers
// (src/scripts/build_catalog.sh), so it is read at runtime rather than
// duplicated here — a hardcoded copy would rot on every installer change.
ipcMain.handle('get-app-catalog', async (): Promise<{ apps: CatalogApp[]; error?: string }> => {
  const catalogPath = path.join(ZELTRO_CLI_DIR, 'src', 'catalog', 'apps.json');

  try {
    if (!fs.existsSync(catalogPath)) {
      return { apps: [], error: t('sys.catalog.appsMissing', { path: catalogPath }) };
    }

    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const apps: CatalogApp[] = (parsed.apps ?? []).map((app: any) => ({
      slug: app.slug ?? '',
      display: app.display ?? app.slug ?? '',
      // Empty database means the app manages its own storage internally.
      database: app.database ?? '',
      note: app.note ?? ''
    })).filter((app: CatalogApp) => app.slug !== '');

    debugLog('Loaded app catalogue', { count: apps.length });
    return { apps };
  } catch (error) {
    debugLog('Failed to read app catalogue', { error: (error as Error).message });
    return { apps: [], error: (error as Error).message };
  }
});

// MinIO and Meilisearch are OPTIONAL shared services, off unless enabled per
// machine with `zeltro enable-service`. `zeltro status` reports them as
// "stopped" either way, which in the UI reads as "a service is down" rather
// than "you never turned this on" — so the GUI filters them by what is actually
// enabled in OPTIONAL_SERVICES.
interface CatalogFramework {
  slug: string;
  display: string;
  runtime: string;
  databases: string[];
  note: string;
}

// Read at runtime for the same reason as the app catalogue: frameworks.json is
// the CLI's authority on which engines each framework ACTUALLY works with, and
// a copy here would drift. The GUI previously hardcoded three of the thirteen
// and sent `--database mysql` for all of them.
// Shared by the local and remote paths so the two cannot shape the same data
// differently — a remote framework list that quietly lost its `databases` array
// would offer engines the host does not support.
function normaliseFrameworks(parsed: any): CatalogFramework[] {
  return (parsed.frameworks ?? []).map((fw: any) => ({
    slug: fw.slug ?? '',
    display: fw.display ?? fw.slug ?? '',
    runtime: fw.runtime ?? '',
    // An empty/absent list means every engine is fine.
    databases: Array.isArray(fw.databases) ? fw.databases : [],
    note: fw.note ?? ''
  })).filter((fw: CatalogFramework) => fw.slug !== '');
}

// Read a catalogue file from whichever host will run the command.
//
// Frameworks and apps come from the CLI install, so a remote host's list is
// whatever ITS CLI ships — not this machine's. Reading the local copy and
// offering it for a remote create would present frameworks that host may not
// have, and the failure would arrive at creation time.
//
// The install directory is derived from the zeltro symlink rather than assumed:
// script installs put it under /usr/local/share/zeltro-cli, the .deb under
// /opt/zeltro-cli, and `readlink -f` on the binary resolves either.
async function readRemoteCatalog(hostId: string, file: string): Promise<string | null> {
  const exec = executorFor(hostId) as any;
  if (typeof exec.execRaw !== 'function') return null;

  const result = await exec.execRaw(
    `d=$(dirname "$(dirname "$(readlink -f /usr/local/bin/zeltro 2>/dev/null || readlink -f /usr/bin/zeltro)")")`
    + `; cat "$d/src/catalog/${file}" 2>/dev/null || cat "$d/catalog/${file}" 2>/dev/null`);

  return result.code === 0 && result.stdout.trim().startsWith('{') ? result.stdout : null;
}

ipcMain.handle('get-framework-catalog', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<{ frameworks: CatalogFramework[]; error?: string }> => {
  if (hostId !== 'local') {
    const raw = await readRemoteCatalog(hostId, 'frameworks.json');
    if (!raw) {
      return { frameworks: [], error: t('sys.catalog.frameworksUnreadable', { host: hostId }) };
    }
    try {
      const parsed = JSON.parse(raw);
      return { frameworks: normaliseFrameworks(parsed) };
    } catch (error) {
      return { frameworks: [], error: t('sys.catalog.frameworksUnparsable', { host: hostId }) };
    }
  }

  const catalogPath = path.join(ZELTRO_CLI_DIR, 'src', 'catalog', 'frameworks.json');

  try {
    if (!fs.existsSync(catalogPath)) {
      return { frameworks: [], error: t('sys.catalog.frameworksMissing', { path: catalogPath }) };
    }

    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const frameworks = normaliseFrameworks(parsed);

    debugLog('Loaded framework catalogue', { count: frameworks.length });
    return { frameworks };
  } catch (error) {
    debugLog('Failed to read framework catalogue', { error: (error as Error).message });
    return { frameworks: [], error: (error as Error).message };
  }
});

// What the INSTALLED CLI actually supports, probed once.
//
// The cheap-models work lives on zeltro-cli `dev` and is not on its `master`,
// so a current install has no qwen and stores `--api-base none` as a literal
// string. Offering qwen there produces an agent the CLI rejects. Rather than
// couple the GUI's release to the CLI's, ask the CLI what it can do.
let cliCapabilities: { qwen: boolean; opencode: boolean; hermes: boolean; clearableEndpoint: boolean; unattended: boolean } | null = null;

ipcMain.handle('get-cli-capabilities', async (): Promise<{
  qwen: boolean; opencode: boolean; hermes: boolean; clearableEndpoint: boolean; unattended: boolean }> => {
  if (cliCapabilities) return cliCapabilities;

  const help = await runZeltro(['ai-set', '--help']);
  const text = help.stdout + help.stderr;

  cliCapabilities = {
    qwen: /\bqwen\b/.test(text),
    opencode: /\bopencode\b/.test(text),
    hermes: /\bhermes\b/.test(text),
    // Same commit added both, so qwen is a reliable proxy for "endpoint clearing
    // works" — on older CLIs `none` is stored verbatim.
    clearableEndpoint: /\bqwen\b/.test(text),
    // Offering a control the installed CLI cannot honour would silently do
    // nothing — worse here than elsewhere, since the user would believe they
    // had changed how much the agent is allowed to do on its own.
    unattended: /--allow-unattended/.test(text)
  };

  debugLog('CLI capabilities', cliCapabilities);
  return cliCapabilities;
});

// Does a freshly installed project actually serve anything?
//
// `zeltro install` exits 0 even when its readiness retries are exhausted — it
// prints "returned HTTP 000 — it may still be initializing" and gives up, which
// is the right call for a CLI that cannot wait forever. The GUI was reading only
// the exit code, so a crash-looping app produced a green "installed" toast and a
// URL that had never served a request. Ask the app directly instead.
// Two callers with genuinely different patience, so the timeout is a parameter
// rather than a constant:
//
//   install verification — slow is expected and worth waiting for
//   a clicked link       — the user is waiting, and fast-wrong beats frozen
//
// The failure that makes this matter is a dropped SYN with no RST, which is what
// a cloud security group does. Measured: an unroutable address errors in 7ms and
// bad DNS in 11ms, but a security-group-blocked port runs the timeout out in
// full. Only the blocked case is slow, and it is the common one for a cloud host.
//
// `address` is a hostname for a local project and host:port for a remote one.
ipcMain.handle('check-project-url', async (
  _event: IpcMainInvokeEvent,
  address: string,
  timeoutMs: number = 6000
): Promise<{ code: number; timedOut?: boolean }> => {
  return new Promise((resolve) => {
    const request = http.get(`http://${address}/`, { timeout: timeoutMs }, (res) => {
      // Any response at all is the answer; the body is irrelevant.
      res.resume();
      resolve({ code: res.statusCode ?? 0 });
    });

    // 0 mirrors curl's "no response" convention, which is what the CLI prints.
    request.on('error', () => resolve({ code: 0 }));
    // Distinguished from a refusal on purpose. "Nothing answered in 2.5s" and
    // "the network said no" are different facts, and only one of them justifies
    // telling someone their security group needs a rule.
    request.on('timeout', () => {
      request.destroy();
      resolve({ code: 0, timedOut: true });
    });
  });
});

// Ollama exposes what the user has actually pulled. Turning the hardest step of
// a local setup — "type the exact model tag" — into a picker is most of the value
// of the local presets. Fails quietly to free text when Ollama is not running.
// "Sign in with OpenRouter" (openrouter.ts): the browser signs in on
// openrouter.ai and comes back to a one-off server on localhost with a code,
// which is swapped for a key on the person's own OpenRouter account. One
// sign-in at a time; a second click replaces the first.
let openRouterSignIn: { cancel: () => void } | null = null;

ipcMain.handle('openrouter-sign-in', async (): Promise<{ ok: boolean; key?: string; reason?: string }> => {
  openRouterSignIn?.cancel();
  const pkce = newPkce();
  return await new Promise((resolve) => {
    let finished = false;
    const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
      <body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5">
      <h2>${title}</h2><p>${body}</p></body>`;
    const server = http.createServer((req, res) => {
      const got = readCallback(req.url || '', pkce.state);
      if ('error' in got && got.error === 'not_callback') { res.writeHead(404); res.end(); return; }
      if ('error' in got) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page(t('openrouter.page.failedTitle'), t('openrouter.page.failedBody')));
        if (got.error === 'no_code') finish({ ok: false, reason: 'declined' });
        return;
      }
      void postJson(OPENROUTER_KEYS_URL, exchangeBody(got.code, pkce), {}, 15000).then(({ status, body }) => {
        const key = keyFromExchange(status, body);
        res.writeHead(key ? 200 : 502, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(key ? page(t('openrouter.page.doneTitle'), t('openrouter.page.doneBody'))
          : page(t('openrouter.page.failedTitle'), t('openrouter.page.failedBody')));
        finish(key ? { ok: true, key } : { ok: false, reason: status ? `exchange_${status}` : 'network' });
      });
    });
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), SIGN_IN_TIMEOUT_MS);
    function finish(result: { ok: boolean; key?: string; reason?: string }): void {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      server.close();
      if (openRouterSignIn === current) openRouterSignIn = null;
      if (result.ok && mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
      resolve(result);
    }
    const current = { cancel: () => finish({ ok: false, reason: 'replaced' }) };
    openRouterSignIn = current;
    server.on('error', () => finish({ ok: false, reason: 'server' }));
    // Loopback only: nothing else on the network can reach the callback.
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      void shell.openExternal(authUrl(port, pkce)).catch(() => finish({ ok: false, reason: 'browser' }));
    });
  });
});

ipcMain.handle('openrouter-sign-in-cancel', async () => { openRouterSignIn?.cancel(); });

// What models an endpoint offers.
//
// Generalised from an Ollama-only lookup, which could not reach anything else:
// it spoke only /api/tags and used the http module, so every https endpoint
// failed silently and the field fell back to free text.
//
// Two shapes cover nearly everything:
//   /api/tags    Ollama's own, no key
//   /v1/models   the OpenAI-compatible shape, which OpenRouter, LM Studio,
//                vLLM, llama.cpp, Groq, Together and OpenAI itself all serve
//
// Measured: OpenRouter answers /v1/models with 414 models and NO key, so a
// custom-endpoint setup gets a real list without anyone pasting a secret.
// api.anthropic.com returns 401 without one, which is why the key is sent when
// there is one to send.
function fetchJson(url: string, headers: Record<string, string>, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve) => {
    let mod: typeof http | typeof https;
    try {
      mod = new URL(url).protocol === 'https:' ? https : http;
    } catch {
      return resolve(null);      // not a URL at all
    }

    const request = mod.get(url, { timeout: timeoutMs, headers }, (res: any) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    request.on('error', () => resolve(null));
    request.on('timeout', () => { request.destroy(); resolve(null); });
  });
}

ipcMain.handle('list-models', async (
  _event: IpcMainInvokeEvent,
  baseUrl: string,
  apiKey: string = ''
): Promise<{ models: string[]; source: string }> => {
  const base = (baseUrl || 'http://localhost:11434').replace(/\/+$/, '');
  // The agent endpoint is .../v1; Ollama's tags API sits at the host root.
  const root = base.replace(/\/v1$/, '');

  // Ollama first: it is the only one that needs no key and no guessing.
  const tags = await fetchJson(`${root}/api/tags`, {}, 1500);
  if (tags && Array.isArray(tags.models)) {
    const models = tags.models
      .map((m: any) => m.name)
      .filter((n: any) => typeof n === 'string' && n !== '');
    if (models.length > 0) return { models, source: 'ollama' };
  }

  // Anthropic authenticates with x-api-key and a version header rather than a
  // bearer token, so sending Authorization would just 401.
  const isAnthropic = /anthropic\.com/.test(base);
  const headers: Record<string, string> = {};
  if (apiKey) {
    if (isAnthropic) {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
  }

  const v1 = base.endsWith('/v1') ? `${base}/models` : `${root}/v1/models`;
  const listed = await fetchJson(v1, headers);
  if (listed && Array.isArray(listed.data)) {
    const models = listed.data
      .map((m: any) => m.id)
      .filter((n: any) => typeof n === 'string' && n !== '')
      .sort();
    if (models.length > 0) return { models, source: 'openai-compatible' };
  }

  return { models: [], source: 'none' };
});

// Qwen Code wants Node 22+. It installs on 20 with an EBADENGINE warning, which
// is unsupported — and the GUI's own installers pin 20 as the floor, so the app
// can end up offering an agent this machine cannot properly run.
ipcMain.handle('get-node-major', async (): Promise<number> => {
  try {
    // Bare `node` fails on a macOS GUI launch when node came from Homebrew:
    // /opt/homebrew/bin is added by ~/.zprofile, which Finder does not source.
    // It failed quietly, returning 0, which silently suppressed the Node
    // version warning for qwen rather than showing a wrong one.
    const nodeBin = resolveBinary('node');
    if (!nodeBin) return 0;
    const out = execSync(`'${nodeBin}' -v`, { encoding: 'utf8' }).trim();
    return parseInt(out.replace(/^v/, '').split('.')[0] || '0', 10);
  } catch (error) {
    return 0;
  }
});

// CLI version, for the lock-step check. A dedicated command rather than reading
// it off `status`, which touches Docker and can be slow — this is just a string.
// Returns 'unknown' on an older CLI that has no version command at all, which is
// distinguishable from a real version and means "too old to say".
ipcMain.handle('get-cli-version', async (): Promise<string> => {
  const result = await runZeltro(['version', '--json-output']);
  if (result.code !== 0) return 'unknown';

  try {
    return JSON.parse(result.stdout).version || 'unknown';
  } catch (error) {
    return 'unknown';
  }
});

// `app.getVersion()` only returns the app's own version when the app is
// packaged. Run unpackaged — which is every `npm run dev` and every e2e run —
// Electron returns *its* version instead, so the lock-step check compared
// "1.0.0-beta.1" against "28.3.3" and showed a mismatch banner permanently.
// package.json is the single source of truth for the version, so read it.
function appVersion(): string {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    if (version) return version;
  } catch {
    // Packaged builds resolve it fine through Electron.
  }
  return app.getVersion();
}

ipcMain.handle('get-gui-version', async (): Promise<string> => appVersion());

ipcMain.handle('get-projects-dir', async (): Promise<string> => getProjectsDir());

ipcMain.handle('get-optional-services', async (): Promise<string[]> => {
  const raw = readEnvValue('OPTIONAL_SERVICES');
  if (!raw) return [];

  return raw
    .split(/[\s,]+/)
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== '');
});

// The CLI's own service listing, which it generates from the same catalogue it
// validates against. Replaces a copy that lived in the GUI: the copy existed
// only because `enable-service` had no machine-readable output, and it drifted
// the moment the CLI grew from two services to nine.
ipcMain.handle('get-service-catalog', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<{
  always_on: string[];
  services: Array<{ slug: string; group: string; description: string; address: string; state: string }>;
  error?: string;
}> => {
  // From the host being managed. A remote CLI may support a different set, and
  // rendering this machine's list for another machine would offer services it
  // does not have — the failure arriving at enable time.
  const result = await executorFor(hostId).exec(['enable-service', '--json-output']);

  try {
    const parsed = JSON.parse(result.stdout || '{}');
    if (!Array.isArray(parsed.services)) {
      // An older CLI prints usage text here rather than JSON. Say so instead of
      // rendering an empty manager that looks like "no services exist".
      return { always_on: [], services: [], error: t('sys.services.noListing') };
    }
    return { always_on: parsed.always_on || [], services: parsed.services };
  } catch (error) {
    return { always_on: [], services: [], error: t('sys.services.listingUnreadable') };
  }
});

// Does this text name the host somewhere other than a comment?
//
// Found for real on a remote box: a compose comment reading "still resolved
// zeltro-mariadb ... by name" made the guard report a project as depending on
// MariaDB, which would have blocked disabling a service nothing used.
function mentionedOutsideAComment(body: string, host: string): boolean {
  return body.split('\n').some((line) => {
    const at = line.indexOf(host);
    if (at === -1) return false;
    const hash = line.indexOf('#');
    return hash === -1 || at < hash;
  });
}

// The service hostnames a project's compose file would name if it used them.
// Shared by the local scan and the remote grep so the two cannot disagree about
// what "in use" means.
// The container prefix is the CLI's SERVICE_PREFIX, not assumed: a machine's
// shared containers are named by it, and every project's .env names them the
// same way (DB_HOST=<prefix>-mariadb). A guard that looked for the wrong prefix
// would match no project and let someone disable a database they all depend on.
function serviceHostnames(service: string): string[] {
  const bare = SERVICE_HOSTNAMES[service];
  if (!bare) return [];
  const prefixes = new Set(['zeltro', (readEnvValue('SERVICE_PREFIX') || 'zeltro').trim()]);
  return [...prefixes].map((prefix) => `${prefix}-${bare}`);
}

const SERVICE_HOSTNAMES: Record<string, string> = {
  mysql: 'mariadb',
  postgres: 'postgres',
  mongo: 'mongo',
  minio: 'minio',
  meilisearch: 'meilisearch'
};

// Same question as the local scan, asked over SSH. One grep per service across
// the remote projects directory rather than a round trip per project — the
// dashboard polls, and per-project round trips would multiply by project count.
async function servicesInUseRemote(hostId: string): Promise<Record<string, string[]>> {
  const exec = executorFor(hostId) as any;
  if (typeof exec.execRaw !== 'function') return {};

  const dirResult = await exec.exec(['projects-dir']);
  const dir = (dirResult.stdout || '').trim();
  if (dirResult.code !== 0 || !dir) return {};

  const inUse: Record<string, string[]> = {};
  for (const [service, hostname] of Object.entries(SERVICE_HOSTNAMES)) {
    // `^[^#]*` refuses to cross a #, so a hostname mentioned in a comment does
    // not count. Found for real: a compose file whose comment reads "still
    // resolved zeltro-mariadb ... by name" was reported as a project depending
    // on MariaDB, which would have blocked disabling a service nothing used.
    const alternation = serviceHostnames(service).join('|');
    const r = await exec.execRaw(
      `grep -rlE '^[^#]*(${alternation})' '${dir}'/*/.env '${dir}'/*/docker-compose.y*ml 2>/dev/null | head -50`);
    if (r.code !== 0 || !r.stdout.trim()) continue;
    const names: string[] = r.stdout.trim().split('\n')
      .map((line: string) => line.split('/').slice(-2)[0] || '')
      .filter((n: string) => n !== '');
    // .env and docker-compose.yaml both match for the same project.
    inUse[service] = Array.from(new Set(names));
  }
  return inUse;
}

// Which shared services a project actually depends on.
//
// Disabling a database a project is using leaves it unable to connect, and
// nothing in the CLI stops that today. The compose files name the service
// hostnames directly (DB_HOST: zeltro-mariadb and friends), so ask them rather
// than inferring from the framework or trusting metadata.
ipcMain.handle('get-services-in-use', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<Record<string, string[]>> => {
  // Which projects depend on which service, on the host being managed.
  //
  // Remote hosts are asked over SSH rather than scanned locally: the projects
  // that matter are the ones on THAT machine, and reading this machine's
  // compose files would guard the wrong set — potentially letting someone
  // disable a database a remote project is using while blocking one nothing
  // uses.
  if (hostId !== 'local') return servicesInUseRemote(hostId);

  const inUse: Record<string, string[]> = {};
  const hosts = SERVICE_HOSTNAMES;

  try {
    const dir = getProjectsDir();
    if (!fs.existsSync(dir)) return inUse;

    for (const project of fs.readdirSync(dir)) {
      const compose = composePathFor(project);
      if (!compose) continue;

      // Read .env as well as the compose file. A Laravel project names its
      // database in .env (DB_HOST=zeltro-mariadb) and not in compose at all, so
      // scanning compose alone found nothing on this machine — 12 of 15 local
      // projects declare DB_HOST there and every one was missed.
      let body = '';
      for (const file of [compose, path.join(path.dirname(compose), '.env')]) {
        try { body += fs.readFileSync(file, 'utf8') + '\n'; } catch { /* absent is fine */ }
      }
      if (!body) continue;

      for (const service of Object.keys(hosts)) {
        if (serviceHostnames(service).some((h) => mentionedOutsideAComment(body, h))) {
          (inUse[service] ||= []).push(project);
        }
      }
    }
  } catch (error) {
    debugLog('Could not scan projects for service use', error);
  }

  return inUse;
});

// ---------------------------------------------------------------------------
// Embedded terminal (phase 3 of create)
//
// The build hand-off is a genuinely interactive agent session — it asks
// clarifying questions and expects answers. Streaming a one-off would lose
// that, so the GUI hosts a real pty and lets `zeltro ai` run in it exactly as
// it would in a terminal.
// ---------------------------------------------------------------------------

const ptySessions = new Map<string, any>();

// Per-session teardown beyond killing the process — today, removing the key
// file a profile launch wrote to a remote host.
const ptyCleanups = new Map<string, () => Promise<void>>();

function finishPty(sessionId: string): void {
  ptySessions.delete(sessionId);
  const cleanup = ptyCleanups.get(sessionId);
  ptyCleanups.delete(sessionId);
  if (cleanup) void cleanup();
}

function startLocalPty(event: IpcMainInvokeEvent, sessionId: string, cwd: string, command: string,
                       args: string[], env: CommandEnv, cols: number, rows: number): { ok: boolean; error?: string } {
  try {
    assertEnvNames(env);
    // Required lazily: node-pty is a native module, and a machine where the
    // rebuild did not run should degrade to "open a terminal yourself" rather
    // than taking the whole app down at startup.
    const pty = require('node-pty');

    if (ptySessions.has(sessionId)) {
      ptySessions.get(sessionId).kill();
      ptySessions.delete(sessionId);
    }

    const resolved = resolveIfZeltro(command, args);
    const shell = pty.spawn(resolved.command, resolved.args, {
      name: 'xterm-color',
      cols,
      rows,
      cwd: fs.existsSync(cwd) ? cwd : os.homedir(),
      env: { ...process.env, TERM: 'xterm-256color', ...env }
    });

    shell.onData((data: string) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('pty-data', { sessionId, data });
      }
    });

    shell.onExit(({ exitCode }: { exitCode: number }) => {
      finishPty(sessionId);
      if (!event.sender.isDestroyed()) {
        event.sender.send('pty-exit', { sessionId, exitCode });
      }
    });

    ptySessions.set(sessionId, shell);
    // Never the env: it can hold an API key.
    debugLog('Started pty session', { sessionId, command, args, cwd, overrides: Object.keys(env) });
    return { ok: true };
  } catch (error) {
    debugLog('Failed to start pty', { sessionId, error: (error as Error).message });
    return { ok: false, error: (error as Error).message };
  }
}

ipcMain.handle('pty-start', async (
  event: IpcMainInvokeEvent,
  sessionId: string,
  cwd: string,
  command: string,
  args: string[] = []
): Promise<{ ok: boolean; error?: string }> => startLocalPty(event, sessionId, cwd, command, args, {}, 100, 28));

ipcMain.handle('pty-start-on', async (
  event: IpcMainInvokeEvent,
  hostId: string,
  sessionId: string,
  cwd: string,
  command: string,
  args: string[] = [],
  profileId: string = '',
  cols: number = 100,
  rows: number = 28,
  unattended: boolean | null = null
): Promise<{ ok: boolean; error?: string }> => {
  // Sized from what the workspace measured, clamped so a bad measurement can
  // never ask a pty for zero or ten thousand columns.
  const c = Math.min(500, Math.max(20, Math.floor(cols) || 100));
  const r = Math.min(200, Math.max(5, Math.floor(rows) || 28));

  let launch: ProfileLaunch;
  try {
    launch = await profileLaunch(hostId, profileId);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  // How `zeltro gui` says which session asked, so a reply or a notification
  // lands on the right terminal. Only where the CLI knows the command, which
  // is asked now if nothing has asked yet: a session opened before the first
  // check came back went without it, so its agent could not screenshot, ask
  // or report a turn, and said "not a session the Zeltro app started".
  if (!hostGuiActions.has(hostId)) await aiCapsOf(hostId).catch(() => null);
  if (hostGuiActions.get(hostId)) launch.env.ZELTRO_GUI_SESSION = sessionId;
  // The project's "works without asking", for this run (an older CLI ignores it).
  if (unattended !== null) launch.env.ZELTRO_AI_UNATTENDED = unattended ? '1' : '0';

  if (hostId === 'local') {
    const started = startLocalPty(event, sessionId, cwd, command, args, launch.env, c, r);
    if (started.ok) ptyCleanups.set(sessionId, launch.cleanup);
    else await launch.cleanup();
    return started;
  }

  const executor = executorFor(hostId) as any;
  if (typeof executor.openPty !== 'function') {
    await launch.cleanup();
    return { ok: false, error: t('sys.terminal.cannotOpen', { host: hostId }) };
  }

  try {
    const stream = await executor.openPty(cwd, command, args, launch.env, c, r);
    ptyCleanups.set(sessionId, launch.cleanup);

    stream.on('data', (d: Buffer) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('pty-data', { sessionId, data: d.toString() });
      }
    });
    stream.on('close', (code: number) => {
      finishPty(sessionId);
      if (!event.sender.isDestroyed()) {
        event.sender.send('pty-exit', { sessionId, exitCode: code ?? 0 });
      }
    });

    // Adapted to the same shape node-pty exposes, so pty-input, pty-resize and
    // pty-kill work on either kind without knowing the difference.
    ptySessions.set(sessionId, {
      write: (data: string) => stream.write(data),
      resize: (cols: number, rows: number) => stream.setWindow(rows, cols, 0, 0),
      kill: () => { try { stream.signal('KILL'); } catch { /* best effort */ } stream.end(); }
    });

    debugLog('Started remote pty session', { sessionId, hostId, command, args, cwd,
      overrides: Object.keys(launch.env) });
    return { ok: true };
  } catch (error) {
    await launch.cleanup();
    return { ok: false, error: (error as Error).message };
  }
});

// --- Agent bus ---------------------------------------------------------------
//
// Lets the AI sessions in different projects message each other, one to one or
// one to many. The CLI side is zeltro-cli#76 (86e6397): agents run
// `zeltro peers` and `zeltro send`, which read peers.json and drop a file in
// the outbox under ~/.zeltro/bus on whatever host they are on.
//
// This is the transport: publish peers.json to every host with a session, keep
// it fresh (the CLI calls the app "not running" after 90s), and collect outbox
// files. Routing and delivery live in the renderer, because it owns the
// terminals and knows whether a program wants bracketed paste.

interface BusSession {
  project: string;
  hostId: string;
  agent: string;
  profile: string;
  started_at: string;
}

let busSessions: BusSession[] = [];
// Hosts with a live session. Not the same as the hosts in busSessions: with
// project messaging off, peers.json still has to be kept fresh on them (it is
// how `zeltro gui` knows the app is running) while listing nobody.
let busLiveHosts: string[] = [];
let busMessaging = true;
let guiActionsOn = true;
// Hosts that have been sent a peers.json, so a host whose last session ended
// still gets one final write with the current list rather than a stale one.
const busPublished = new Set<string>();
const busHostNameCache = new Map<string, string>();
const busPolling = new Set<string>();
let busPollTimer: NodeJS.Timeout | null = null;
let busHeartbeatTimer: NodeJS.Timeout | null = null;

function localBusDir(): string {
  // ZELTRO_BUS_DIR is the CLI's own test override; honouring it here means the
  // suite can run both ends against a scratch directory.
  return process.env.ZELTRO_BUS_DIR || path.join(os.homedir(), '.zeltro', 'bus');
}

// The name agents use for a host in `project@host`. The CLI falls back to the
// short hostname when peers.json has no this_host, so using the same thing
// here means an address an agent reads is an address it can send to.
async function busHostName(hostId: string): Promise<string> {
  const cached = busHostNameCache.get(hostId);
  if (cached) return cached;

  let name = '';
  if (hostId === 'local') {
    name = os.hostname().split('.')[0] || '';
  } else {
    const executor = executorFor(hostId) as any;
    if (typeof executor.execRaw === 'function') {
      const result = await executor.execRaw('hostname -s 2>/dev/null || hostname');
      name = (result.stdout || '').trim().split('.')[0];
    }
  }
  // Only cache a real answer: an unreachable host should be asked again later.
  if (!name) return hostId;
  busHostNameCache.set(hostId, name);
  return name;
}

ipcMain.handle('bus-host-names', async (_event: IpcMainInvokeEvent, hostIds: string[] = []) => {
  const names: Record<string, string> = {};
  for (const id of hostIds) names[id] = await busHostName(id);
  return names;
});

async function writePeers(hostId: string): Promise<void> {
  const sessions = [];
  for (const s of busSessions) {
    sessions.push({ project: s.project, host: await busHostName(s.hostId),
      agent: s.agent, profile: s.profile, started_at: s.started_at });
  }
  const body = JSON.stringify({
    version: 1,
    updated_at: new Date().toISOString(),
    this_host: await busHostName(hostId),
    sessions
  }, null, 2);

  if (hostId === 'local') {
    const dir = localBusDir();
    fs.mkdirSync(path.join(dir, 'outbox'), { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `peers.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    // Renamed into place so `zeltro peers` never reads half a file.
    fs.renameSync(tmp, path.join(dir, 'peers.json'));
    return;
  }

  const executor = executorFor(hostId) as any;
  if (typeof executor.execRawWithInput !== 'function') return;
  // $$ makes the temporary file this write's own. A shared name let two
  // overlapping writes interleave into one file, which then renamed into place
  // as invalid JSON — seen when several sessions closed at once.
  await executor.execRawWithInput(
    'd="${ZELTRO_BUS_DIR:-$HOME/.zeltro/bus}" && umask 077 && mkdir -p "$d/outbox" '
    + '&& cat > "$d/peers.json.$$.tmp" && mv -f "$d/peers.json.$$.tmp" "$d/peers.json"',
    body);
}

// Publishes run one at a time, each writing the state as it is when that
// publish STARTS. Overlapping ones could finish out of order and leave an older
// session list in place; queued, the last change always lands last.
let publishChain: Promise<void> = Promise.resolve();

function publishPeers(): Promise<void> {
  publishChain = publishChain.then(publishPeersNow, publishPeersNow);
  return publishChain;
}

async function publishPeersNow(): Promise<void> {
  const live = new Set([...busLiveHosts, ...busSessions.map((s) => s.hostId)]);
  const targets = new Set([...live, ...busPublished]);
  for (const hostId of targets) {
    try {
      await writePeers(hostId);
    } catch (error) {
      debugLog('Could not publish peers', { hostId, error: (error as Error).message });
    }
    if (live.has(hostId)) busPublished.add(hostId); else busPublished.delete(hostId);
  }
}

interface BusMessage {
  version: number;
  id: string;
  from: { project: string; host: string };
  to: string[];
  body: string;
  sent_at: string;
}

function parseBusMessage(raw: string): BusMessage | null {
  try {
    const m = JSON.parse(raw);
    if (m?.version !== 1 || typeof m.id !== 'string' || typeof m.body !== 'string') return null;
    if (typeof m.from?.project !== 'string' || typeof m.from?.host !== 'string') return null;
    if (!Array.isArray(m.to) || !m.to.every((t: any) => typeof t === 'string')) return null;
    return m;
  } catch {
    return null;
  }
}

// Collect and REMOVE everything in a host's outbox. Removal is part of
// collection, so a message is handed over at most once; if it cannot be
// delivered the renderer tells the sender rather than it being retried forever.
async function drainOutbox(hostId: string): Promise<string[]> {
  if (hostId === 'local') {
    const outbox = path.join(localBusDir(), 'outbox');
    let names: string[] = [];
    try { names = fs.readdirSync(outbox); } catch { return []; }
    const found: string[] = [];
    // .tmp files are still being written; the CLI renames them when done.
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const file = path.join(outbox, name);
      try {
        found.push(fs.readFileSync(file, 'utf8'));
        fs.unlinkSync(file);
      } catch { /* taken by another reader, or gone */ }
    }
    return found;
  }

  const executor = executorFor(hostId) as any;
  if (typeof executor.execRaw !== 'function') return [];
  // One round trip for the whole outbox. \036 (record separator) between files,
  // since a message body can contain any printable text including newlines.
  const result = await executor.execRaw(
    'd="${ZELTRO_BUS_DIR:-$HOME/.zeltro/bus}/outbox"; [ -d "$d" ] || exit 0; '
    + 'for f in "$d"/*.json; do [ -f "$f" ] || continue; cat "$f" && printf \'\\036\' && rm -f "$f"; done');
  if (result.code !== 0 || !result.stdout) return [];
  return result.stdout.split('\x1e').map((x: string) => x.trim()).filter(Boolean);
}

async function pollBus(sender: Electron.WebContents): Promise<void> {
  for (const hostId of new Set(busLiveHosts)) {
    // A slow host must not have polls pile up behind each other.
    if (busPolling.has(hostId)) continue;
    busPolling.add(hostId);
    try {
      if (busMessaging) {
        for (const raw of await drainOutbox(hostId)) {
          const message = parseBusMessage(raw);
          if (!message) { debugLog('Discarded an unreadable bus message', { hostId }); continue; }
          if (!sender.isDestroyed()) sender.send('bus-message', { hostId, message });
        }
      }
      for (const raw of await drainGuiRequests(hostId)) {
        const request = parseGuiRequest(raw);
        if (!request) { debugLog('Discarded an unreadable gui request', { hostId }); continue; }
        // Switched off: refused straight away, so the agent is not left waiting
        // out its timeout for an answer nobody will give.
        if (!guiActionsOn) {
          // English: the agent reads it, the way it reads bus messages.
          await writeGuiReply(hostId, { version: 1, id: request.id, status: 'refused',
            error: 'The Zeltro app has agent requests turned off (Settings → General).' });
          continue;
        }
        if (!sender.isDestroyed()) sender.send('gui-request', { hostId, request });
      }
      while (guiCancelled.length) {
        const c = guiCancelled.shift()!;
        if (!sender.isDestroyed()) sender.send('gui-cancel', c);
      }
    } catch (error) {
      debugLog('Bus poll failed', { hostId, error: (error as Error).message });
    } finally {
      busPolling.delete(hostId);
    }
  }
}

// --- Agents asking the app (`zeltro gui`) ---------------------------------------
//
// The CLI side is `zeltro gui <action>`: it drops a request in <bus>/gui/requests
// and, for the actions that answer, waits for <bus>/gui/replies/<id>.json. The
// same bus, on the same hosts and the same timer as project messaging, so it
// works wherever a session runs: here, over SSH, or in WSL. What each action
// does is up to the renderer, which owns the windows it opens.

interface GuiRequest {
  version: number;
  id: string;
  action: string;
  args: Record<string, any>;
  from: { project: string; host: string; session?: string };
  sent_at: string;
}

function parseGuiRequest(raw: string): GuiRequest | null {
  try {
    const r = JSON.parse(raw);
    if (r?.version !== 1 || typeof r.id !== 'string' || typeof r.action !== 'string') return null;
    // The id names the reply file, so it must be a plain file name.
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(r.id)) return null;
    if (typeof r.from?.project !== 'string') return null;
    return { ...r, args: r.args && typeof r.args === 'object' ? r.args : {} };
  } catch {
    return null;
  }
}

let guiSweepAt = 0;

// Requests an agent withdrew (the CLI timed out or was interrupted after the
// app had already picked the request up). Collected with the requests and
// handed over separately, so the renderer can close the matching dialog.
const guiCancelled: Array<{ hostId: string; id: string }> = [];

async function drainGuiRequests(hostId: string): Promise<string[]> {
  // Anything left over ten minutes is from a CLI that gave up waiting, or a
  // reply nobody collected. Swept at most once a minute per poll round.
  const sweep = Date.now() - guiSweepAt > 60_000;
  if (sweep) guiSweepAt = Date.now();

  if (hostId === 'local') {
    const dir = path.join(localBusDir(), 'gui');
    if (sweep) {
      for (const sub of ['requests', 'replies', 'cancel']) {
        let names: string[] = [];
        try { names = fs.readdirSync(path.join(dir, sub)); } catch { continue; }
        for (const n of names) {
          const f = path.join(dir, sub, n);
          try { if (Date.now() - fs.statSync(f).mtimeMs > 600_000) fs.unlinkSync(f); } catch { /* gone */ }
        }
      }
    }
    try {
      for (const n of fs.readdirSync(path.join(dir, 'cancel'))) {
        try { fs.unlinkSync(path.join(dir, 'cancel', n)); } catch { /* taken */ }
        guiCancelled.push({ hostId, id: n });
      }
    } catch { /* no cancel dir */ }
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, 'requests')); } catch { return []; }
    const found: string[] = [];
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const file = path.join(dir, 'requests', name);
      try {
        found.push(fs.readFileSync(file, 'utf8'));
        fs.unlinkSync(file);
      } catch { /* taken, or gone */ }
    }
    return found;
  }

  const executor = executorFor(hostId) as any;
  if (typeof executor.execRaw !== 'function') return [];
  // Cancel markers first, each as \035<id>, then the requests separated by \036.
  const result = await executor.execRaw(
    'd="${ZELTRO_BUS_DIR:-$HOME/.zeltro/bus}/gui"; [ -d "$d/requests" ] || exit 0; '
    + (sweep ? 'find "$d/requests" "$d/replies" "$d/cancel" -type f -mmin +10 -delete 2>/dev/null; ' : '')
    + 'for f in "$d/cancel"/*; do [ -f "$f" ] || continue; printf \'\\035%s\' "${f##*/}"; rm -f "$f"; done; '
    + 'for f in "$d/requests"/*.json; do [ -f "$f" ] || continue; cat "$f" && printf \'\\036\' && rm -f "$f"; done');
  if (result.code !== 0 || !result.stdout) return [];
  let out: string = result.stdout;
  const cancels = out.match(/\x1d[^\x1d\x1e{]+/g) || [];
  for (const c of cancels) guiCancelled.push({ hostId, id: c.slice(1).trim() });
  out = out.replace(/\x1d[^\x1d\x1e{]+/g, '');
  return out.split('\x1e').map((x: string) => x.trim()).filter(Boolean);
}

interface GuiReply {
  version: 1;
  id: string;
  status: 'ok' | 'declined' | 'refused' | 'error';
  result?: Record<string, any>;
  error?: string;
}

// Written whole and renamed into place, private from the start: a reply can
// carry a secret the user just typed.
async function writeGuiReply(hostId: string, reply: GuiReply): Promise<void> {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(reply.id)) return;
  const body = JSON.stringify(reply);
  if (hostId === 'local') {
    const dir = path.join(localBusDir(), 'gui', 'replies');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${reply.id}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, `${reply.id}.json`));
    return;
  }
  const executor = executorFor(hostId) as any;
  if (typeof executor.execRawWithInput !== 'function') return;
  await executor.execRawWithInput(
    'd="${ZELTRO_BUS_DIR:-$HOME/.zeltro/bus}/gui/replies" && umask 077 && mkdir -p "$d" '
    + `&& cat > "$d/.${reply.id}.$$.tmp" && mv -f "$d/.${reply.id}.$$.tmp" "$d/${reply.id}.json"`,
    body);
}

// A notification clicked while the window was in the background.
ipcMain.handle('focus-window', async () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

ipcMain.handle('gui-reply', async (_event: IpcMainInvokeEvent, hostId: string, reply: GuiReply) => {
  try {
    await writeGuiReply(hostId, reply);
    return { ok: true };
  } catch (error) {
    debugLog('Could not write a gui reply', { hostId, error: (error as Error).message });
    return { ok: false };
  }
});

// The renderer says which sessions are live whenever that changes. An empty
// list stops the timers, and one last publish tells every host there is
// nobody left to talk to.
//
// `hosts` is every host with a live session; `sessions` is who is listed as a
// peer, empty when project messaging is off. `gui` is whether agents may ask
// the app for things.
ipcMain.handle('bus-set-sessions', async (event: IpcMainInvokeEvent, sessions: BusSession[] = [],
                                          options: { hosts?: string[]; messaging?: boolean; gui?: boolean } = {}) => {
  busSessions = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && typeof s.project === 'string' && typeof s.hostId === 'string');
  busLiveHosts = Array.isArray(options.hosts)
    ? options.hosts.filter((h) => typeof h === 'string')
    : [...new Set(busSessions.map((s) => s.hostId))];
  busMessaging = options.messaging !== false;
  guiActionsOn = options.gui !== false;
  await publishPeers();

  if (busLiveHosts.length === 0) {
    if (busPollTimer) clearInterval(busPollTimer);
    if (busHeartbeatTimer) clearInterval(busHeartbeatTimer);
    busPollTimer = busHeartbeatTimer = null;
    return { ok: true };
  }
  const sender = event.sender;
  if (!busPollTimer) busPollTimer = setInterval(() => { void pollBus(sender); }, 1500);
  // Well inside the CLI's 90 seconds, so one slow write never makes the app
  // look like it has gone away.
  if (!busHeartbeatTimer) busHeartbeatTimer = setInterval(() => { void publishPeers(); }, 30000);
  return { ok: true };
});

ipcMain.handle('pty-input', async (event: IpcMainInvokeEvent, sessionId: string, data: string): Promise<void> => {
  ptySessions.get(sessionId)?.write(data);
});

ipcMain.handle('pty-resize', async (event: IpcMainInvokeEvent, sessionId: string, cols: number, rows: number): Promise<void> => {
  try {
    ptySessions.get(sessionId)?.resize(cols, rows);
  } catch (error) {
    // A resize racing process exit is not worth surfacing.
  }
});

ipcMain.handle('pty-kill', async (event: IpcMainInvokeEvent, sessionId: string): Promise<void> => {
  const session = ptySessions.get(sessionId);
  if (session) {
    try { session.kill(); } catch (error) { /* already gone */ }
  }
  finishPty(sessionId);
});

interface ClassifyCandidate {
  kind: 'app' | 'framework';
  slug: string;
  display: string;
  reason: string;
  database?: string;      // apps: fixed by the installer ("" = self-contained)
  databases?: string[];   // frameworks: the engines this one actually supports
}

// Cached after the first successful probe; the CLI does not change mid-session.
// Per host: each host's CLI is its own version, and one answering yes says
// nothing about another.
const classifyOnlyHosts = new Set<string>();

interface Classification {
  status: 'success' | 'error';
  message?: string;
  /** The CLI's error code, e.g. ai_agent_unavailable. */
  error?: string;
  project_name: string | null;
  recommended: 'app' | 'framework';
  customization_requested: boolean;
  database?: { slug: string; reason: string } | null;
  candidates: ClassifyCandidate[];
}

// Phase 1 of `zeltro create`, on its own. The CLI works out which stack fits and
// returns JSON; the GUI renders the choices natively instead of the terminal
// menus, then drives phase 2 with `zeltro install` / `zeltro new` directly.
//
// Deliberately NOT `zeltro create` in one shot: that presents interactive menus
// a GUI cannot answer, and its non-interactive path silently takes the top
// recommendation — which discards the user's choice, the whole point of asking.
ipcMain.handle('classify-idea', async (event: IpcMainInvokeEvent, idea: string,
  hostId: string = 'local', profileId: string = ''): Promise<Classification> => {
  const failure = (message: string): Classification => ({
    status: 'error',
    message,
    project_name: null,
    recommended: 'framework',
    customization_requested: true,
    candidates: []
  });

  if (!idea || idea.trim() === '') {
    return failure(t('sys.classify.emptyIdea'));
  }

  // Confirm the CLI actually supports --classify-only before using it.
  //
  // This is not defensive padding. A CLI predating the flag does not reject it:
  // it falls through to an ordinary `zeltro create --json-output`, which is
  // non-interactive, auto-picks the top recommendation and BUILDS THE PROJECT.
  // Observed on a machine running an older CLI — asking it to classify an idea
  // installed Gitea. The GUI and CLI ship separately, so this drift is normal
  // and has to be caught before the command runs, not after.
  const executor = executorFor(hostId);
  if (!classifyOnlyHosts.has(hostId)) {
    const help = await executor.exec(['create', '--help']);
    if (!/--classify-only/.test(help.stdout + help.stderr)) {
      return failure(t('sys.classify.cliTooOld'));
    }
    classifyOnlyHosts.add(hostId);
  }

  // Classified by the agent the project will be built with: same host, same
  // profile. Asking a different one would recommend a stack for a model that
  // is not going to write it.
  let launch: ProfileLaunch;
  try {
    launch = await profileLaunch(hostId, profileId);
  } catch (error) {
    return failure((error as Error).message);
  }

  // Classification is an AI round-trip — tens of seconds is normal.
  let result: CommandResult;
  try {
    result = await executor.exec(['create', '--classify-only', '--json-output', idea.trim()], launch.env);
  } finally {
    // A classify is one command, so its key file goes as soon as it returns.
    await launch.cleanup();
  }

  // Judge by exit code, never by whether the output happens to parse.
  if (result.code !== 0) {
    try {
      const parsed = JSON.parse(result.stdout || '{}');
      if (parsed.message) return { ...failure(parsed.message), error: typeof parsed.error === 'string' ? parsed.error : undefined };
    } catch (error) {
      // fall through to the generic message
    }
    return failure(result.stderr || t('sys.classify.failed'));
  }

  try {
    const parsed = JSON.parse(result.stdout);
    debugLog('Classified idea', { idea, candidates: parsed.candidates?.length });
    return parsed as Classification;
  } catch (error) {
    return failure(t('sys.classify.unreadable'));
  }
});

// `zeltro create` is meaningless without an AI agent, and AI_AGENT is empty on a
// fresh install. ai-set reports it as JSON (its own --help documents this), so
// there is no need to read the env file.
// Full ai-set state, for the settings panel.
ipcMain.handle('get-ai-agent-full', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<any> => {
  // From the host being configured. This read locally while the panel saved
  // to the chosen host, so a remote host showed this machine's settings — and
  // on Windows, where there is no local CLI, always looked unconfigured.
  const result = await executorFor(hostId).exec(['ai-set', '--json-output']);
  if (result.code !== 0) return { agent: '', model: '', api_base: '', has_api_key: false };
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    return { agent: '', model: '', api_base: '', has_api_key: false };
  }
});

ipcMain.handle('get-ai-agent', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<{ agent: string; model: string }> => {
  // From the host the agent will RUN on. A remote project's agent runs
  // remotely, with that machine's install and its own API key, so asking this
  // machine whether an agent is configured would answer about the wrong one —
  // and would block or allow the session on the wrong evidence.
  const result = await executorFor(hostId).exec(['ai-set', '--json-output']);

  if (result.code !== 0) return { agent: '', model: '' };

  try {
    const parsed = JSON.parse(result.stdout);
    // Unconfigured is reported as "" rather than null.
    return { agent: parsed.agent || '', model: parsed.model || '' };
  } catch (error) {
    return { agent: '', model: '' };
  }
});

// Installing writes to /etc/hosts (via setup + up), so the renderer asks for a
// sudo timestamp before starting the streamed command.
ipcMain.handle('ensure-sudo', async (): Promise<boolean> => {
  return refreshSudoTimestamp();
});

interface ProjectStatusResult {
  error?: string;
}

ipcMain.handle('get-project-status', async (): Promise<ProjectStatusResult> => {
  try {
    const result = await ipcMain.emit('execute-zeltro-script', null, 'status.sh');
    return { error: 'Not implemented' }; // This function needs proper implementation
  } catch (error) {
    return { error: (error as Error).message };
  }
});

ipcMain.handle('select-zeltro-directory', async (): Promise<string | null> => {
  if (!mainWindow) return null;
  
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: t('sys.dialogs.selectCliDir')
  });
  
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0] || null;
  }
  
  return null;
});

interface ExecuteCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  [key: string]: any;
}

// Execute arbitrary commands (needed for Docker checks, etc.)
ipcMain.handle('execute-command', async (event: IpcMainInvokeEvent, command: string, args: string[] = [], options: ExecuteCommandOptions = {}): Promise<CommandResult> => {
  return new Promise((resolve, reject) => {
    debugLog('Executing command', { command, args, options });

    const resolved = resolveIfZeltro(command, args);
    const process: ChildProcess = spawn(resolved.command, resolved.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...options
    });

    let stdout: string = '';
    let stderr: string = '';

    process.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    process.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    process.on('close', (code: number | null) => {
      const result: CommandResult = { code: code ?? 1, stdout, stderr };
      debugLog('Command completed', { command, result });
      resolve(result);
    });

    process.on('error', (error: Error) => {
      debugLog('Command error', { command, error: error.message });
      reject(error);
    });
  });
});

interface StreamCommandResult {
  success: boolean;
  code: number;
  exitCode: number;
  stdout: string;
  stderr: string;
}

ipcMain.handle('execute-command-stream', async (event: IpcMainInvokeEvent, command: string, args: string[] = [], options: ExecuteCommandOptions = {}): Promise<StreamCommandResult> => {
  return new Promise((resolve, reject) => {
    debugLog('Executing command stream', { command, args, options });
    
    // Create temp file for progress tracking
    const tempFile = `/tmp/zeltro-progress-${Date.now()}.log`;
    
    const resolved = resolveIfZeltro(command, args);
    const childProcess: ChildProcess = spawn(resolved.command, resolved.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
      ...options
    });

    let stdout: string = '';
    let stderr: string = '';
    let progressBuffer: string = '';

    // Stream stdout data to renderer in real-time
    childProcess.stdout?.on('data', (data: Buffer) => {
      const output: string = data.toString('utf8');
      stdout += output;
      progressBuffer += output;
      
      console.log('STDOUT:', output);
      debugLog('Command stdout', { command, output });
      
      // Write raw output to temp file for progress parsing
      require('fs').appendFileSync(tempFile, output);
      
      // Parse Docker progress from buffer
      const progressInfo = parseDockerProgress(progressBuffer);
      if (progressInfo) {
        event.sender.send('command-stream-progress', {
          command: command,
          progress: progressInfo
        });
        // Clear processed lines from buffer
        progressBuffer = progressBuffer.split('\n').slice(-5).join('\n'); // Keep last 5 lines
      }
      
      // Send streaming data to renderer process
      event.sender.send('command-stream-data', {
        type: 'stdout',
        data: output,
        command: command
      });
    });

    childProcess.stderr?.on('data', (data: Buffer) => {
      const output: string = data.toString('utf8');
      stderr += output;
      console.log('STDERR:', output);
      debugLog('Command stderr', { command, output });
      
      // Write stderr to temp file too (Docker sometimes outputs progress to stderr)
      require('fs').appendFileSync(tempFile, output);
      
      // Send streaming data to renderer process
      event.sender.send('command-stream-data', {
        type: 'stderr',
        data: output,
        command: command
      });
    });

    childProcess.on('close', (code: number | null) => {
      const result: StreamCommandResult = { 
        success: code === 0,
        code: code ?? 1,
        exitCode: code ?? 1,
        stdout,
        stderr
      };
      console.log('Process exited with code:', code);
      debugLog('Command completed', { command, result });
      
      // Clean up temp file
      try {
        require('fs').unlinkSync(tempFile);
      } catch (err) {
        console.warn('Could not clean up temp file:', tempFile);
      }
      
      // Send completion event to renderer
      event.sender.send('command-stream-complete', {
        command: command,
        result: result
      });
      
      resolve(result);
    });

    childProcess.on('error', (error: Error) => {
      console.error('Process error:', error);
      debugLog('Command error', { command, error: error.message });
      
      // Clean up temp file
      try {
        require('fs').unlinkSync(tempFile);
      } catch (err) {
        console.warn('Could not clean up temp file:', tempFile);
      }
      
      // Send error event to renderer
      event.sender.send('command-stream-error', {
        command: command,
        error: error.message
      });
      
      reject(error);
    });
  });
});

// Parse Docker progress from output buffer
function parseDockerProgress(buffer: string): any {
  const lines = buffer.split('\n');
  let latestProgress: any = null;
  
  for (const line of lines) {
    // Remove ANSI escape sequences
    const cleanLine = line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
    
    // Parse Docker download progress: "Downloading [=====>     ] 45.2MB/89.1MB"
    const downloadMatch = cleanLine.match(/Downloading\s+\[([=>\s]+)\]\s+([0-9.]+[KMGT]?B)\/([0-9.]+[KMGT]?B)/);
    if (downloadMatch && downloadMatch[2] && downloadMatch[3]) {
      const [, progressBar, downloaded, total] = downloadMatch;
      const percentage = Math.round((parseSize(downloaded) / parseSize(total)) * 100);
      latestProgress = {
        type: 'download',
        percentage: Math.min(percentage, 100),
        downloaded,
        total,
        message: `Downloading images: ${percentage}% (${downloaded}/${total})`
      };
    }
    
    // Parse Docker extraction progress: "Extracting [=====>     ] 45.2MB/89.1MB"
    const extractMatch = cleanLine.match(/Extracting\s+\[([=>\s]+)\]\s+([0-9.]+[KMGT]?B)\/([0-9.]+[KMGT]?B)/);
    if (extractMatch && extractMatch[2] && extractMatch[3]) {
      const [, progressBar, extracted, total] = extractMatch;
      const percentage = Math.round((parseSize(extracted) / parseSize(total)) * 100);
      latestProgress = {
        type: 'extract',
        percentage: Math.min(percentage, 100),
        extracted,
        total,
        message: `Extracting images: ${percentage}% (${extracted}/${total})`
      };
    }
    
    // Parse "Pull complete" messages
    if (cleanLine.includes('Pull complete')) {
      latestProgress = {
        type: 'complete',
        percentage: 100,
        message: 'Image download complete'
      };
    }
    
    // Parse "Pulling from" messages
    const pullingMatch = cleanLine.match(/Pulling from (.+)/);
    if (pullingMatch && pullingMatch[1]) {
      const imageName = pullingMatch[1].split('/').pop() || pullingMatch[1];
      latestProgress = {
        type: 'pulling',
        percentage: 0,
        imageName,
        message: `Pulling ${imageName}...`
      };
    }
  }
  
  return latestProgress;
}

// Helper function to parse size strings like "45.2MB" to bytes
function parseSize(sizeStr: string): number {
  const match = sizeStr.match(/([0-9.]+)([KMGT]?B)/);
  if (!match || !match[1]) return 0;
  
  const [, num, unit] = match;
  const size = parseFloat(num);
  
  switch (unit) {
    case 'TB': return size * 1024 * 1024 * 1024 * 1024;
    case 'GB': return size * 1024 * 1024 * 1024;
    case 'MB': return size * 1024 * 1024;
    case 'KB': return size * 1024;
    default: return size;
  }
}

// Handler for getting home directory
ipcMain.handle('get-home-directory', async (): Promise<string> => {
  const homeDir = os.homedir();
  debugLog('Get home directory request', { homeDir });
  return homeDir;
});

// Whether a host's CLI has folder projects (`zeltro new folder`, `zeltro add`;
// zeltro-cli #113). Asked, not assumed: the GUI and CLI ship separately, and
// an older CLI would fail both. Remembered for ten minutes per host.
const folderSupport = new Map<string, { ok: boolean; at: number }>();
ipcMain.handle('host-supports-folders', async (_event: IpcMainInvokeEvent, hostId: string = 'local') => {
  const cached = folderSupport.get(hostId);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.ok;
  const help = await executorFor(hostId).exec(['help']);
  const ok = /zeltro new folder/.test(stripAnsi(help.stdout + help.stderr));
  folderSupport.set(hostId, { ok, at: Date.now() });
  return ok;
});

// A folder project's folder, in the file manager. This machine only: a remote
// host's folder isn't on this computer's disk.
ipcMain.handle('open-local-folder', async (_event: IpcMainInvokeEvent, folder: string) => {
  try {
    if (!folder || !path.isAbsolute(folder) || !fs.statSync(folder).isDirectory()) return { ok: false };
  } catch { return { ok: false }; }
  const err = await shell.openPath(folder);
  return { ok: !err, error: err || undefined };
});

// The folders inside one folder, for the in-app folder picker (folder-picker.ts).
//
// Zeltro draws its own picker because the system one is a separate window,
// and on Linux it can open BEHIND Zeltro: Cinnamon's focus-stealing prevention
// stacked it under the main window and only flagged it in the taskbar (seen on
// Mint 22, two monitors). Electron 28 doesn't mark it as belonging to Zeltro,
// so nothing tells the window manager to keep it on top.
ipcMain.handle('list-folders', async (_event: IpcMainInvokeEvent, dir: string = '', showHidden = false) => {
  const home = os.homedir();
  let target = (dir || '').trim() || home;
  if (target === '~' || target.startsWith('~/')) target = path.join(home, target.slice(1));
  target = path.resolve(target);
  const parentOf = (p: string) => (path.dirname(p) === p ? null : path.dirname(p));
  try {
    const entries = await fs.promises.readdir(target, { withFileTypes: true });
    const folders: string[] = [];
    for (const e of entries) {
      if (!showHidden && e.name.startsWith('.')) continue;
      let isDir = e.isDirectory();
      // A link to a folder counts as one; a broken link is skipped.
      if (!isDir && e.isSymbolicLink()) {
        try { isDir = (await fs.promises.stat(path.join(target, e.name))).isDirectory(); } catch { isDir = false; }
      }
      if (isDir) folders.push(e.name);
    }
    folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
    return { path: target, parent: parentOf(target), home, sep: path.sep, folders };
  } catch (error) {
    return { path: target, parent: parentOf(target), home, sep: path.sep, folders: [], error: (error as Error).message };
  }
});

interface ProjectMetadata {
  display_name: string;
  description: string;
  emoji: string;
  // Written by the CLI, never by the GUI. ISO-8601 UTC, stamped on both start
  // and stop so it means "last time this was up" rather than "last time
  // somebody started it" — the latter sorts a project that ran for a week and
  // stopped yesterday into the wrong place. Absent on projects that have not
  // been started or stopped since the CLI began writing it; there is no
  // backfill, and inventing a timestamp would be worse than an absent one.
  // Optional because the GUI's write path never supplies it.
  last_on?: string;
  // Parked, not deleted. Written by `zeltro disable` / `zeltro enable`.
  // ONLY the exact string "disabled" disables — missing, empty or anything
  // unrecognised means enabled, so a project can never become unusable
  // because a read returned something unexpected.
  status?: string;
}

// Resolve the projects directory from Zeltro's own config rather than guessing
// at a list of candidate paths. `zeltro projects-dir` prints the same value.
// The projects directory on a given host. `zeltro projects-dir` prints it, and
// a remote host's is whatever ITS config says — not this machine's.
ipcMain.handle('get-projects-dir-on', async (
  _event: IpcMainInvokeEvent,
  hostId: string = 'local'
): Promise<string> => {
  if (hostId === 'local') return getProjectsDir();
  const result = await executorFor(hostId).exec(['projects-dir']);
  return result.code === 0 ? result.stdout.trim() : '';
});

// --- A project's original idea ----------------------------------------------
//
// Create with AI hands the idea to an agent, and until now nothing else kept
// it: when that session died, the idea survived only in the agent's own
// transcript, if it keeps one. It lives in the project's x-metadata, written
// and read by the CLI (zeltro-cli #98), so it works the same on every host.
// The text goes on stdin (`--idea -`): Linux caps one argument at 128 KB.

const IDEA_MAX_BYTES = 204800;
const ideaSupport = new Map<string, boolean>();

function projectNameOk(project: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(project) && !project.includes('..');
}

// An older CLI rejects --idea, and has no get-metadata at all; ask once per host.
async function hostSavesIdeas(hostId: string): Promise<boolean> {
  if (!ideaSupport.has(hostId)) {
    const help = await executorFor(hostId).exec(['set-metadata', '--help']);
    ideaSupport.set(hostId, /--idea\b/.test(`${help.stdout}\n${help.stderr}`));
  }
  return ideaSupport.get(hostId)!;
}

function zeltroWithInput(hostId: string, args: string[], input: string): Promise<CommandResult> {
  if (hostId !== 'local') {
    const exec = executorFor(hostId) as any;
    if (typeof exec.execRawWithInput !== 'function') {
      return Promise.resolve({ code: 1, stdout: '', stderr: `${hostId}: cannot send input` });
    }
    // The same binary the executor's own commands use.
    const bin = exec.profile?.zeltroPath || exec.host?.zeltroPath || REMOTE_ZELTRO_CANDIDATES[0];
    return exec.execRawWithInput(`${REMOTE_PATH_PREFIX} NO_COLOR=1 ${bin} ${args.map(shq).join(' ')}`, input);
  }
  return new Promise((resolve) => {
    const zeltro = resolveZeltro();
    const child = spawn(zeltro.command, [...zeltro.prefix, ...args], {
      cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' }
    });
    let stdout = ''; let stderr = '';
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (code: number | null) => resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.on('error', (e: Error) => resolve({ code: 1, stdout: '', stderr: e.message }));
    child.stdin?.end(input);
  });
}

ipcMain.handle('project-idea-save', async (
  _event: IpcMainInvokeEvent,
  hostId: string,
  project: string,
  idea: string
): Promise<{ success: boolean; error?: string }> => {
  if (!projectNameOk(project) || typeof idea !== 'string' || !idea.trim()) {
    return { success: false, error: 'invalid' };
  }
  if (!(await hostSavesIdeas(hostId))) return { success: false, error: 'unsupported' };
  let text = idea;
  while (Buffer.byteLength(text, 'utf8') > IDEA_MAX_BYTES) text = text.slice(0, Math.floor(text.length * 0.9));
  const result = await zeltroWithInput(hostId, ['set-metadata', project, '--idea', '-', '--json-output'], text);
  return result.code === 0 ? { success: true } : { success: false, error: result.stderr || result.stdout || `exit ${result.code}` };
});

ipcMain.handle('project-idea-get', async (
  _event: IpcMainInvokeEvent,
  hostId: string,
  project: string
): Promise<string> => {
  if (!projectNameOk(project)) return '';
  const result = await executorFor(hostId).exec(['get-metadata', project, '--json-output']);
  if (result.code !== 0) return '';
  try {
    const idea = JSON.parse(result.stdout)?.metadata?.idea;
    return typeof idea === 'string' ? idea : '';
  } catch { return ''; }
});

function getProjectsDir(): string {
  return readEnvValue('PROJECTS_DIR') ?? path.join(os.homedir(), 'zeltro-projects');
}

// Run a zeltro subcommand and collect its text output. The service panels use
// this rather than driving docker directly, so custom container names and any
// future CLI fixes are picked up for free.
// ---------------------------------------------------------------------------
// Executors
//
// One interface over "run a zeltro command", with a local and an SSH
// implementation. Everything that shells out to zeltro goes through this, so
// remote support is a matter of which executor a call gets rather than a second
// code path beside every existing one.
//
// Deliberately just `exec` for now. Streaming and pty are separate channels the
// dashboard does not need, and adding them before there is a caller would be
// guessing at their shape.
// ---------------------------------------------------------------------------

/**
 * Extra environment for one command — how an AI profile reaches the CLI.
 * Names must be plain shell identifiers: over SSH they become a `NAME='value'`
 * prefix on the command line, and anything else there is an injection.
 */
type CommandEnv = Record<string, string>;

function assertEnvNames(env: CommandEnv): void {
  for (const name of Object.keys(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error(`Refusing environment variable name: ${name}`);
  }
}

// `NAME='value' …` for a remote shell. Single quotes pass everything through
// literally, and an embedded quote is closed, escaped and reopened.
function remoteEnvPrefix(env: CommandEnv = {}): string {
  assertEnvNames(env);
  return Object.entries(env)
    .map(([k, v]) => `${k}='${String(v).replace(/'/g, `'\\''`)}'`)
    .join(' ');
}

interface Executor {
  /** Human-readable, for errors and for tagging which host a project is on. */
  readonly label: string;
  exec(args: string[], env?: CommandEnv): Promise<CommandResult>;
  /**
   * Same, but emitting output as it arrives. Creating a project takes tens of
   * seconds — 46s measured on a remote host — and buffering that is a minute of
   * a blank overlay followed by everything at once.
   */
  execStream(args: string[], onData: (chunk: string) => void, env?: CommandEnv): Promise<CommandResult>;
  /** A zeltro command whose stdin stays open for answers typed later (agent sign-in). */
  live?(args: string[], env?: CommandEnv): LiveProcess;
  /** The same for a shell command, which must end in `exec <program> ...` (see livePidScript). */
  liveShell?(command: string): LiveProcess;
  dispose(): void;
}

interface LiveProcess {
  onData(cb: (chunk: string) => void): void;
  write(text: string): void;
  /** Ends it, and with it whatever it started. */
  kill(): void;
  done: Promise<number>;
}

// Over SSH and WSL, ending the channel or wsl.exe does not reliably end the
// command on the other side, so it reports its own pid (exec keeps it the
// same) and is killed by that. The marker line is taken out of the output.
const LIVE_PID_MARK = '__ZELTRO_PID__';
// `command` must already end in `exec <program> ...`: assignments go before
// exec, which passes them on ("exec PATH=... zeltro" ran a program called PATH=...).
function livePidScript(command: string): string {
  return `echo ${LIVE_PID_MARK} $$; ${command}`;
}

// The process and everything under it, deepest first: a signal to the zeltro
// script alone leaves the agent's sign-in running.
function killTreeScript(pid: string): string {
  return `t() { for c in $(pgrep -P "$1"); do t "$c"; done; kill -TERM "$1" 2>/dev/null; }; t ${Number(pid)}`;
}

function remoteLive(start: (onChunk: (chunk: string) => void) => { write: (t: string) => void; end: () => void; done: Promise<number> },
                    killPid: (pid: string) => Promise<unknown>): LiveProcess {
  const listeners: Array<(chunk: string) => void> = [];
  let pid = '';
  let pending = '';
  const proc = start((chunk) => {
    if (!pid) {
      pending += chunk;
      const m = pending.match(new RegExp(`${LIVE_PID_MARK} (\\d+)\\r?\\n`));
      if (!m) return;
      pid = m[1]!;
      chunk = pending.replace(m[0], '');
      pending = '';
      if (!chunk) return;
    }
    for (const cb of listeners) cb(chunk);
  });
  return {
    onData: (cb) => { listeners.push(cb); },
    write: (t) => proc.write(t),
    kill: () => { if (pid) void killPid(pid); proc.end(); },
    done: proc.done
  };
}

class LocalExecutor implements Executor {
  readonly label = 'local';
  exec(args: string[], env: CommandEnv = {}): Promise<CommandResult> { return runZeltro(args, env); }

  execStream(args: string[], onData: (chunk: string) => void, env: CommandEnv = {}): Promise<CommandResult> {
    assertEnvNames(env);
    return new Promise((resolve) => {
      const zeltro = resolveIfZeltro('zeltro', args);
      const child = spawn(zeltro.command, zeltro.args, {
        cwd: os.homedir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1', ...env }
      });

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => { const t = d.toString(); stdout += t; onData(t); });
      child.stderr?.on('data', (d: Buffer) => { const t = d.toString(); stderr += t; onData(t); });
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.on('error', (e) => resolve({ code: 1, stdout: '', stderr: e.message }));
      child.stdin?.end();
    });
  }

  live(args: string[], env: CommandEnv = {}): LiveProcess {
    assertEnvNames(env);
    const zeltro = resolveIfZeltro('zeltro', args);
    return this.liveSpawn(zeltro.command, zeltro.args, env);
  }

  liveShell(command: string): LiveProcess {
    return this.liveSpawn('sh', ['-c', command], {});
  }

  private liveSpawn(command: string, args: string[], env: CommandEnv): LiveProcess {
    // Its own process group, so a kill reaches the agent's sign-in under it:
    // a signal to the zeltro script alone leaves that running.
    const child = spawn(command, args, {
      cwd: os.homedir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: { ...process.env, NO_COLOR: '1', ...env }
    });
    const listeners: Array<(chunk: string) => void> = [];
    const emit = (d: Buffer) => { const s = d.toString(); for (const cb of listeners) cb(s); };
    child.stdout?.on('data', emit);
    child.stderr?.on('data', emit);
    return {
      onData: (cb) => { listeners.push(cb); },
      write: (t) => { child.stdin?.write(t); },
      kill: () => {
        try {
          if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
          else child.kill('SIGTERM');
        } catch { /* gone */ }
      },
      done: new Promise((resolve) => {
        child.on('close', (code) => resolve(code ?? 1));
        child.on('error', () => resolve(1));
      })
    };
  }

  dispose(): void { /* nothing to release */ }
}

// One ssh2 connection per host, reused.
//
// The dashboard polls on a timer, and a fresh SSH handshake costs 200-500ms —
// paid on every poll, per host, it is the difference between usable and not.
// The connection is re-established on demand if the host drops it.
class SshExecutor implements Executor {
  readonly label: string;
  private profile: SshProfile;
  private conn: any = null;
  private connecting: Promise<any> | null = null;

  constructor(profile: SshProfile) {
    this.profile = profile;
    this.label = profile.label || profile.host;
  }

  // Absolute zeltro path, and an explicit PATH for the processes zeltro itself
  // spawns. Both are required and for different reasons — see
  // REMOTE_ZELTRO_CANDIDATES and REMOTE_PATH_PREFIX. Shared by exec and
  // execStream so the two cannot drift apart on either point.
  private zeltroCommand(args: string[], env: CommandEnv = {}, exec = false): string {
    const bin = this.profile.zeltroPath || REMOTE_ZELTRO_CANDIDATES[0];
    const quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    return `${REMOTE_PATH_PREFIX} NO_COLOR=1 ${remoteEnvPrefix(env)} ${exec ? 'exec ' : ''}${bin} ${quoted}`;
  }

  private connect(): Promise<any> {
    if (this.conn) return Promise.resolve(this.conn);
    // Concurrent calls during connect must share one handshake rather than
    // racing to open several.
    if (this.connecting) return this.connecting;

    this.connecting = new Promise((resolve, reject) => {
      const { Client } = require('ssh2');
      const built = connectOptionsFor(this.profile);
      if (!built.options) {
        this.connecting = null;
        return reject(new Error(built.error || t('sys.ssh.cannotConnect')));
      }

      const conn = new Client();
      conn.on('ready', () => {
        this.conn = conn;
        this.connecting = null;
        resolve(conn);
      });
      conn.on('error', (err: any) => {
        this.conn = null;
        this.connecting = null;
        reject(err);
      });
      // A dropped connection must not leave a dead handle that every later
      // call tries to reuse.
      conn.on('close', () => { this.conn = null; });

      conn.connect(built.options);
    });
    return this.connecting;
  }

  async exec(args: string[], env: CommandEnv = {}): Promise<CommandResult> {
    let conn;
    try {
      conn = await this.connect();
    } catch (error) {
      return { code: 1, stdout: '', stderr: `${this.label}: ${(error as Error).message}` };
    }

    return new Promise((resolve) => {
      conn.exec(this.zeltroCommand(args, env), (err: any, stream: any) => {
        if (err) return resolve({ code: 1, stdout: '', stderr: `${this.label}: ${err.message}` });

        let stdout = '';
        let stderr = '';
        stream.on('data', (d: Buffer) => { stdout += d.toString(); });
        stream.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        stream.on('close', (code: number) => {
          resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
        });
      });
    });
  }

  async execStream(args: string[], onData: (chunk: string) => void, env: CommandEnv = {}): Promise<CommandResult> {
    let conn;
    try {
      conn = await this.connect();
    } catch (error) {
      return { code: 1, stdout: '', stderr: `${this.label}: ${(error as Error).message}` };
    }

    return new Promise((resolve) => {
      conn.exec(this.zeltroCommand(args, env), (err: any, stream: any) => {
        if (err) return resolve({ code: 1, stdout: '', stderr: `${this.label}: ${err.message}` });

        let stdout = '';
        let stderr = '';
        stream.on('data', (d: Buffer) => { const t = d.toString(); stdout += t; onData(t); });
        stream.stderr.on('data', (d: Buffer) => { const t = d.toString(); stderr += t; onData(t); });
        stream.on('close', (code: number) => {
          resolve({ code: code ?? 1, stdout, stderr });
        });
      });
    });
  }

  /**
   * An interactive pty on the remote host.
   *
   * `pty: true` matters: `zeltro resume` starts an AI agent, which needs a
   * terminal to render into and to read keystrokes from. Without it the agent
   * sees a pipe, and most of them refuse to run interactively at all.
   */
  async openPty(cwd: string, command: string, args: string[], env: CommandEnv = {},
                cols = 100, rows = 28): Promise<any> {
    const conn = await this.connect();
    const bin = command === 'zeltro'
      ? (this.profile.zeltroPath || REMOTE_ZELTRO_CANDIDATES[0])
      : command;
    const quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    const full = `cd ${JSON.stringify(cwd)} && ${REMOTE_PATH_PREFIX} ${remoteEnvPrefix(env)} ${bin} ${quoted}`;

    // Opened at the size the workspace already measured. Starting at 100x28 and
    // resizing a moment later made the agent draw its first screen at the wrong
    // width, which some of them never redraw.
    return new Promise((resolve, reject) => {
      conn.exec(full, { pty: { term: 'xterm-256color', cols, rows } },
        (err: any, stream: any) => err ? reject(err) : resolve(stream));
    });
  }

  /**
   * Write a secret into a new 0600 file on the host and return its path.
   *
   * Over stdin rather than the command line, so the value never appears in the
   * host's process list — which is the whole reason for a file instead of an
   * environment variable. umask applies before the file exists, so there is
   * no moment when it is readable by anyone else.
   */
  async writeSecretFile(secret: string): Promise<string> {
    const name = `gui-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const result = await this.execRawWithInput(
      'umask 077 && mkdir -p "$HOME/.zeltro/keys" && chmod 700 "$HOME/.zeltro" "$HOME/.zeltro/keys" '
      + `&& f="$HOME/.zeltro/keys/${name}" && cat > "$f" && printf %s "$f"`,
      secret);
    if (result.code !== 0 || !result.stdout.trim()) {
      throw new Error(t('sys.profiles.keyFileFailed', {
        host: this.label, detail: result.stderr || t('sys.profiles.noPathReturned') }));
    }
    return result.stdout.trim();
  }

  async removeFile(remotePath: string): Promise<void> {
    await this.execRaw(`rm -f '${remotePath.replace(/'/g, `'\\''`)}'`);
  }

  /**
   * A raw command with something on stdin.
   *
   * `gh auth login --with-token` reads the token from stdin, which is the only
   * non-interactive way to authenticate — the browser flow wants a terminal and
   * a browser on the machine running it, and over SSH there is neither.
   */
  async execRawWithInput(command: string, input: string): Promise<CommandResult> {
    let conn;
    try {
      conn = await this.connect();
    } catch (error) {
      return { code: 1, stdout: '', stderr: `${this.label}: ${(error as Error).message}` };
    }
    return new Promise((resolve) => {
      conn.exec(command, (err: any, stream: any) => {
        if (err) return resolve({ code: 1, stdout: '', stderr: err.message });
        let stdout = ''; let stderr = '';
        stream.on('data', (d: Buffer) => { stdout += d.toString(); });
        stream.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        stream.on('close', (code: number) => {
          resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
        });
        stream.end(input);
      });
    });
  }

  /** A raw command, its output streamed as it comes, optionally with stdin. */
  async execRawStream(command: string, onData: (chunk: string) => void, input?: string): Promise<CommandResult> {
    let conn;
    try {
      conn = await this.connect();
    } catch (error) {
      return { code: 1, stdout: '', stderr: `${this.label}: ${(error as Error).message}` };
    }
    return new Promise((resolve) => {
      conn.exec(command, (err: any, stream: any) => {
        if (err) return resolve({ code: 1, stdout: '', stderr: err.message });
        let stdout = ''; let stderr = '';
        stream.on('data', (d: Buffer) => { const t = d.toString(); stdout += t; onData(t); });
        stream.stderr.on('data', (d: Buffer) => { const t = d.toString(); stderr += t; onData(t); });
        stream.on('close', (code: number) => resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
        stream.end(input ?? '');
      });
    });
  }

  live(args: string[], env: CommandEnv = {}): LiveProcess {
    return this.liveShell(this.zeltroCommand(args, env, true));
  }

  liveShell(shellCommand: string): LiveProcess {
    const command = livePidScript(shellCommand);
    return remoteLive((onChunk) => {
      let channel: any = null;
      const queued: string[] = [];
      let ended = false;
      const done = new Promise<number>((resolve) => {
        this.connect().then((conn) => conn.exec(command, (err: any, stream: any) => {
          if (err) { onChunk(`${this.label}: ${err.message}\n`); return resolve(1); }
          channel = stream;
          stream.on('data', (d: Buffer) => onChunk(d.toString()));
          stream.stderr.on('data', (d: Buffer) => onChunk(d.toString()));
          stream.on('close', (code: number) => resolve(code ?? 1));
          for (const t of queued) stream.write(t);
          if (ended) stream.close();
        }), (error: Error) => { onChunk(`${this.label}: ${error.message}\n`); resolve(1); });
      });
      return {
        write: (t) => { if (channel) channel.write(t); else queued.push(t); },
        end: () => { ended = true; try { channel?.close(); } catch { /* gone */ } },
        done
      };
    }, (pid) => this.execRaw(killTreeScript(pid)));
  }

  /** Run a raw command rather than a zeltro subcommand. Used for probes. */
  async execRaw(command: string): Promise<CommandResult> {
    let conn;
    try {
      conn = await this.connect();
    } catch (error) {
      return { code: 1, stdout: '', stderr: `${this.label}: ${(error as Error).message}` };
    }
    return new Promise((resolve) => {
      conn.exec(command, (err: any, stream: any) => {
        if (err) return resolve({ code: 1, stdout: '', stderr: err.message });
        let stdout = ''; let stderr = '';
        stream.on('data', (d: Buffer) => { stdout += d.toString(); });
        stream.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        stream.on('close', (code: number) => {
          resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
        });
      });
    });
  }

  dispose(): void {
    try { this.conn?.end(); } catch { /* already gone */ }
    this.conn = null;
  }
}

// Zeltro in a WSL2 distro on this Windows machine — see wsl.ts.
//
// The same shape as SshExecutor, method for method, so every place that runs
// something on a remote host (terminals, AI profiles and their key files, the
// agent bus, GitHub, catalogues) works here unchanged. Each call is a wsl.exe
// process instead of a channel on a held connection: starting one costs tens
// of milliseconds once the VM is up, and there is no connection to keep.
//
// The distro is a separate machine as far as the environment goes: variables
// set here do not cross wsl.exe. Everything a command needs is therefore
// written into the command itself, exactly as over SSH.
class WslExecutor implements Executor {
  readonly label: string;
  readonly host: WslHostRecord;

  constructor(host: WslHostRecord) {
    this.host = host;
    this.label = t('wsl.hostLabel');
  }

  private zeltroBin(): string {
    return this.host.zeltroPath || REMOTE_ZELTRO_CANDIDATES[0]!;
  }

  private zeltroCommand(args: string[], env: CommandEnv = {}, exec = false): string {
    return `${REMOTE_PATH_PREFIX} NO_COLOR=1 ${remoteEnvPrefix(env)} ${exec ? 'exec ' : ''}${this.zeltroBin()} ${args.map(shq).join(' ')}`;
  }

  /** Run a bash script in the distro. `user` defaults to the distro's Zeltro user. */
  run(script: string, opts: { input?: string | Buffer; onData?: (chunk: string) => void; user?: string } = {}): Promise<CommandResult> {
    return new Promise((resolve) => {
      let args: string[];
      try {
        args = wslArgs(this.host.distro, opts.user || this.host.user, script);
      } catch (error) {
        return resolve({ code: 1, stdout: '', stderr: (error as Error).message });
      }
      const child = spawn(wslExe(), args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Asks wsl.exe for UTF-8 in its own messages; the decoder copes either way.
        env: { ...process.env, WSL_UTF8: '1' }
      });
      const outDecoder = new WslStreamDecoder();
      const errDecoder = new WslStreamDecoder();
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => { const s = outDecoder.write(d); stdout += s; opts.onData?.(s); });
      child.stderr?.on('data', (d: Buffer) => { const s = errDecoder.write(d); stderr += s; opts.onData?.(s); });
      child.on('close', (code) => resolve(opts.onData
        ? { code: code ?? 1, stdout, stderr }
        : { code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
      child.on('error', (e) => resolve({ code: 1, stdout: '', stderr: `${this.label}: ${e.message}` }));
      child.stdin?.end(opts.input ?? '');
    });
  }

  exec(args: string[], env: CommandEnv = {}): Promise<CommandResult> {
    return this.run(this.zeltroCommand(args, env));
  }

  execStream(args: string[], onData: (chunk: string) => void, env: CommandEnv = {}): Promise<CommandResult> {
    return this.run(this.zeltroCommand(args, env), { onData });
  }

  execRaw(command: string): Promise<CommandResult> {
    return this.run(command);
  }

  execRawWithInput(command: string, input: string | Buffer): Promise<CommandResult> {
    return this.run(command, { input });
  }

  live(args: string[], env: CommandEnv = {}): LiveProcess {
    return this.liveShell(this.zeltroCommand(args, env, true));
  }

  liveShell(command: string): LiveProcess {
    const script = livePidScript(command);
    return remoteLive((onChunk) => {
      let child: ChildProcess | null = null;
      const done = new Promise<number>((resolve) => {
        let args2: string[];
        try {
          args2 = wslArgs(this.host.distro, this.host.user, script);
        } catch (error) {
          onChunk(`${(error as Error).message}\n`);
          return resolve(1);
        }
        child = spawn(wslExe(), args2, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WSL_UTF8: '1' } });
        const outDecoder = new WslStreamDecoder();
        const errDecoder = new WslStreamDecoder();
        child.stdout?.on('data', (d: Buffer) => onChunk(outDecoder.write(d)));
        child.stderr?.on('data', (d: Buffer) => onChunk(errDecoder.write(d)));
        child.on('close', (code) => resolve(code ?? 1));
        child.on('error', () => resolve(1));
      });
      return {
        write: (t) => { child?.stdin?.write(t); },
        end: () => { try { child?.stdin?.end(); } catch { /* gone */ } },
        done
      };
    }, (pid) => this.run(killTreeScript(pid)));
  }

  /**
   * An interactive terminal in the distro: node-pty (ConPTY) running wsl.exe.
   * Returned in the shape of an ssh2 channel, which is what pty-start-on
   * drives, so the two kinds of remote terminal share one code path.
   */
  async openPty(cwd: string, command: string, args: string[], env: CommandEnv = {},
                cols = 100, rows = 28): Promise<any> {
    const pty = require('node-pty');
    const bin = command === 'zeltro' ? this.zeltroBin() : command;
    const script = `cd ${shq(cwd)} 2>/dev/null || cd ~; export TERM=xterm-256color; `
      + `${REMOTE_PATH_PREFIX} ${remoteEnvPrefix(env)} exec ${bin} ${args.map(shq).join(' ')}`;
    const proc = pty.spawn(wslExe(), wslArgs(this.host.distro, this.host.user, script), {
      name: 'xterm-256color', cols, rows, cwd: os.homedir(), env: { ...process.env }
    });

    const { EventEmitter } = require('events');
    const channel = new EventEmitter();
    proc.onData((data: string) => channel.emit('data', data));
    proc.onExit(({ exitCode }: { exitCode: number }) => channel.emit('close', exitCode));
    channel.write = (data: string) => proc.write(data);
    channel.setWindow = (r: number, c: number) => proc.resize(c, r);
    channel.signal = () => { try { proc.kill(); } catch { /* already gone */ } };
    channel.end = () => { try { proc.kill(); } catch { /* already gone */ } };
    return channel;
  }

  /** As SshExecutor.writeSecretFile: over stdin, 0600 from the moment it exists. */
  async writeSecretFile(secret: string): Promise<string> {
    const name = `gui-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const result = await this.run(
      'umask 077 && mkdir -p "$HOME/.zeltro/keys" && chmod 700 "$HOME/.zeltro" "$HOME/.zeltro/keys" '
      + `&& f="$HOME/.zeltro/keys/${name}" && cat > "$f" && printf %s "$f"`,
      { input: secret });
    if (result.code !== 0 || !result.stdout.trim()) {
      throw new Error(t('sys.profiles.keyFileFailed', {
        host: this.label, detail: result.stderr || t('sys.profiles.noPathReturned') }));
    }
    return result.stdout.trim();
  }

  async removeFile(remotePath: string): Promise<void> {
    await this.run(`rm -f ${shq(remotePath)}`);
  }

  /** Copy a Windows file into the distro. SSH hosts use SFTP for this. */
  async putFile(localPath: string, remotePath: string): Promise<void> {
    const result = await this.run(`cat > ${shq(remotePath)}`, { input: fs.readFileSync(localPath) });
    if (result.code !== 0) throw new Error(result.stderr || t('wsl.error.exited', { code: result.code }));
  }

  dispose(): void { /* nothing held open */ }
}

function wslSupported(): boolean {
  return process.platform === 'win32' || !!process.env.ZELTRO_WSL_EXE;
}

function wslStateFiles(): WslFiles {
  return wslFiles(app.getPath('userData'));
}

// What the per-machine installer did for WSL (packaging/windows-prepare.ps1),
// written next to the app's resources. None for a copy installed before it
// (per-user, up to beta.34), an update, or a run from source.
function windowsPrepare(): WindowsPrepare | null {
  if (process.platform !== 'win32') return null;
  try { return parseWindowsPrepare(fs.readFileSync(path.join(process.resourcesPath, 'windows-prepare.json'), 'utf8')); } catch { return null; }
}

// Cached so connections are reused across calls. Rebuilt when a profile changes,
// since host, user or key may all have moved.
const executors = new Map<string, Executor>();

function executorFor(hostId: string): Executor {
  if (hostId === 'local') {
    if (!executors.has('local')) executors.set('local', new LocalExecutor());
    return executors.get('local')!;
  }

  if (hostId === WSL_HOST_ID) {
    const record = wslSupported() ? readWslHost(wslStateFiles()) : null;
    if (!record) {
      const missing = async () => ({ code: 1, stdout: '', stderr: t('wsl.error.notSetUp') });
      return { label: hostId, exec: missing, execStream: missing, dispose: () => { /* nothing */ } };
    }
    const cached = executors.get(hostId) as WslExecutor | undefined;
    if (cached && JSON.stringify(cached.host) === JSON.stringify(record)) return cached;
    const made = new WslExecutor(record);
    executors.set(hostId, made);
    return made;
  }

  const profile = readSshProfiles().find((p) => p.id === hostId);
  if (!profile) {
    // A project pointing at a host that has been removed. Fail with something
    // that says so rather than silently falling back to local, which would run
    // a command against the wrong machine.
    const missing = async () => ({
      code: 1, stdout: '', stderr: t('sys.ssh.unknownHost', { host: hostId })
    });
    return { label: hostId, exec: missing, execStream: missing, dispose: () => { /* nothing */ } };
  }

  const cached = executors.get(hostId) as SshExecutor | undefined;
  if (cached && (cached as any).profile
      && JSON.stringify((cached as any).profile) === JSON.stringify(profile)) {
    return cached;
  }
  cached?.dispose();

  const made = new SshExecutor(profile);
  executors.set(hostId, made);
  return made;
}

function disposeExecutors(): void {
  executors.forEach((e) => e.dispose());
  executors.clear();
}

// ---------------------------------------------------------------------------
// Terms, license key, usage counts and error reports
//
// Zeltro GUI is closed source (Shawn, 2026-09-28): free for personal use, and a
// lifetime commercial license (per business; the price is on zeltro.ai) for commercial use. The
// terms are accepted on first run and include sending usage counts
// and scrubbed error reports — required, not a setting. Declining quits.
// Nothing is sent before they are accepted.
// ---------------------------------------------------------------------------

const TERMS_VERSION = '2026-11-07';
const COMMERCIAL_URL = 'https://zeltro.ai/commercial';
const TERMS_URL = 'https://zeltro.ai/terms';
const PRIVACY_URL = 'https://zeltro.ai/privacy';

function services(): Services {
  return loadServices(app.getPath('userData'), process.env, app.isPackaged);
}

// A random id for this install, made once. It ties usage counts and error
// reports from one install together, and lets the license server see how many
// installs a key is on. It says nothing about who or where.
const installIdFile = () => path.join(app.getPath('userData'), 'install-id');

function installId(): string {
  const file = installIdFile();
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f-]{36}$/.test(id)) return id;
  } catch { /* first run */ }
  const id = crypto.randomUUID();
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, id); } catch { /* read-only */ }
  return id;
}

/** Whole days since the install id was made, which is when this install first ran. */
function daysSinceInstall(): number | undefined {
  try { return Math.max(0, Math.floor((Date.now() - fs.statSync(installIdFile()).mtimeMs) / 86400000)); } catch { return undefined; }
}

function termsAccepted(): boolean {
  return readUiSettings().termsAccepted === TERMS_VERSION;
}

// This computer's CLI, updated automatically or not. An installed app keeps it
// current by default, like its remotes; a run from source leaves it alone, since
// there the CLI is usually a checkout someone is working in.
// On by default everywhere (Shawn, Nov 2026: the CLI updates itself, no
// prompt), source copies included: only a clean checkout that's purely
// behind its upstream is ever pulled, so a checkout someone works in (edits,
// commits not pushed) is left alone. Settings can still turn it off.
ipcMain.handle('local-cli-auto', async () => {
  const set = readUiSettings().autoUpdateLocalCli;
  return { on: typeof set === 'boolean' ? set : true, explicit: typeof set === 'boolean' };
});
ipcMain.handle('set-local-cli-auto', async (_event: IpcMainInvokeEvent, on: boolean) => {
  writeUiSettings({ autoUpdateLocalCli: on === true });
  return { on: on === true };
});

// `previous`: the version this install agreed to before, when the terms have
// changed since. The screen then says they changed, and what changed.
ipcMain.handle('terms-state', async () => {
  const before = readUiSettings().termsAccepted;
  return {
    accepted: termsAccepted(), version: TERMS_VERSION, termsUrl: TERMS_URL, privacyUrl: PRIVACY_URL,
    previous: before && before !== TERMS_VERSION ? before : ''
  };
});

ipcMain.handle('terms-accept', async () => {
  writeUiSettings({ termsAccepted: TERMS_VERSION });
  return { accepted: true };
});

ipcMain.handle('ai-setup-asked', async (_event: IpcMainInvokeEvent, mark = false) => {
  if (mark) writeUiSettings({ aiSetupAsked: true });
  return readUiSettings().aiSetupAsked === true;
});

// --- The free starter credit ("on us") ---------------------------------------
//
// Offered in the AI setup screens (Shawn, Nov 2026) for an AI that can run on
// OpenRouter. Nothing is asked of the license server until the button is
// clicked: until then, whether to offer it is known here (a server is set, and
// this computer hasn't had it). The claim sends a hash of this computer's own
// id, so one computer gets one claim however often Zeltro is reinstalled; the
// server answers with a token for its proxy (never an OpenRouter key), which
// is kept as an ordinary AI profile with an endpoint.
function machineId(): string {
  try {
    if (process.platform === 'win32') {
      const out = execSync('reg query HKLM\\SOFTWARE\\Microsoft\\Cryptography /v MachineGuid', { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      return (out.match(/MachineGuid\s+REG_SZ\s+(\S+)/) || [])[1] || '';
    }
    if (process.platform === 'darwin') {
      const out = execSync('ioreg -rd1 -c IOPlatformExpertDevice', { encoding: 'utf8', timeout: 5000 });
      return (out.match(/"IOPlatformUUID" = "([^"]+)"/) || [])[1] || '';
    }
    for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try { const id = fs.readFileSync(f, 'utf8').trim(); if (id) return id; } catch { /* next */ }
    }
  } catch { /* none */ }
  return '';
}
const machineHash = () => {
  const id = machineId();
  return id ? crypto.createHash('sha256').update(`zeltro-starter:${id}`).digest('hex') : '';
};

ipcMain.handle('starter-status', async () => ({
  available: !!services().starterUrl && readUiSettings().starterDone !== true
}));

ipcMain.handle('starter-claim', async (_event: IpcMainInvokeEvent, format: string):
    Promise<{ ok: boolean; base?: string; token?: string; model?: string; reason?: string }> => {
  const base = services().starterUrl.replace(/\/+$/, '');
  if (!base) return { ok: false, reason: 'unconfigured' };
  const machine = machineHash();
  if (!machine) return { ok: false, reason: 'no_machine_id' };
  const res = await postJson(`${base}/claim`, JSON.stringify({ machine, install_id: installId(), format }), {}, 15000);
  let out: any = null;
  try { out = JSON.parse(res.body); } catch { /* below */ }
  if (res.status >= 200 && res.status < 300 && out?.token && out?.base_url) {
    writeUiSettings({ starterDone: true });
    return { ok: true, base: String(out.base_url), token: String(out.token), model: String(out.model || '') };
  }
  const reason = typeof out?.reason === 'string' ? out.reason : res.status ? `http_${res.status}` : 'network';
  // Gone for good: this computer had it, or the pool is spent. Not offered again.
  if (reason === 'used_up' || reason === 'pool_exhausted' || reason === 'claimed') writeUiSettings({ starterDone: true });
  return { ok: false, reason };
});

// What's left on a profile that runs on Zeltro's key (the starter proxy's
// address), from the proxy's own count. `gone`: used up, or a token the
// server no longer knows; either way that AI can't do anything more.
function isStarterBase(base: string): boolean {
  return /\/api\/v1\/starter\//.test(String(base || ''));
}

ipcMain.handle('starter-balance', async (_event: IpcMainInvokeEvent, profileId: string) => {
  const profile = readAiProfiles().profiles.find((p) => p.id === profileId);
  if (!profile || !isStarterBase(profile.apiBase)) return { ok: false, reason: 'not_starter' };
  const key = decryptSecret(profile.apiKey);
  if (!key) return { ok: false, reason: 'no_key' };
  const url = profile.apiBase.replace(/\/api\/v1\/starter\/.*$/, '/api/v1/starter/status');
  const out = await fetchJson(url, { Authorization: `Bearer ${key}`, Accept: 'application/json' }, 8000);
  if (out && typeof out.remaining_usd === 'number') {
    return { ok: true, remaining: out.remaining_usd, gone: out.remaining_usd <= 0 };
  }
  const reason = typeof out?.reason === 'string' ? out.reason : 'network';
  return { ok: false, reason, gone: reason === 'invalid_token' || reason === 'used_up' };
});

ipcMain.handle('starter-out-notified', async (_event: IpcMainInvokeEvent, mark = false) => {
  if (mark) writeUiSettings({ starterOutNotified: true });
  return readUiSettings().starterOutNotified === true;
});

ipcMain.handle('terms-decline', async () => {
  app.quit();
});

// --- Sending -------------------------------------------------------------------

function postJson(url: string, body: string, headers: Record<string, string> = {}, timeoutMs = 10000):
    Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(url); } catch { resolve({ status: 0, body: '' }); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }); });
    req.end(body);
  });
}

function reportContext(): ReportContext {
  return {
    installId: installId(),
    release: appVersion(),
    platform: process.platform,
    arch: process.arch,
    osVersion: os.release(),
    language: getLanguage()
  };
}

const scrubOpts = () => ({ home: os.homedir(), user: os.userInfo().username });

// Errors are deduplicated per session: one broken poll must not send a report
// every ten seconds. A report with output counts its output too: a retried
// setup that fails the same step for a new reason must still arrive (a real
// user's second failure was dropped this way, Oct 2026).
const reportedErrors = new Set<string>();

async function reportError(err: ErrorInfo, redact: string[] = []): Promise<void> {
  if (!termsAccepted()) return;
  const dsn = parseDsn(services().errorsDsn);
  if (!dsn) return;
  const output = err.details ? `:${crypto.createHash('sha1').update(err.details.slice(-4000)).digest('hex')}` : '';
  const key = `${err.process}:${err.type}:${String(err.message).slice(0, 200)}${output}`;
  if (reportedErrors.has(key) || reportedErrors.size > 200) return;
  reportedErrors.add(key);
  await postJson(dsn.endpoint, errorEnvelope(err, reportContext(), { ...scrubOpts(), redact }), {
    'Content-Type': 'application/x-sentry-envelope',
    'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${dsn.key}, sentry_client=zeltro-gui/${appVersion()}`
  });
}

async function reportUsage(name: string, data: Record<string, unknown> = {}): Promise<void> {
  if (!termsAccepted()) return;
  const s = services();
  if (!s.usageUrl || !s.usageSite) return;
  if (name === 'app_start') {
    const days = daysSinceInstall();
    if (days !== undefined) data = { ...data, days_since_install: days };
  }
  const body = usageEvent(name, data, s.usageSite, reportContext());
  if (!body) return;
  // Umami reads the OS from the user agent; nothing else about the machine.
  const ua = `Mozilla/5.0 (${process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64'}) ZeltroGUI/${appVersion()}`;
  await postJson(`${s.usageUrl.replace(/\/$/, '')}/api/send`, JSON.stringify(body), { 'User-Agent': ua });
}

process.on('uncaughtException', (error) => {
  debugLog('Uncaught exception', { error: scrub(String(error?.stack || error), scrubOpts()) });
  void reportError({ type: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack, process: 'main' });
});
process.on('unhandledRejection', (reason: any) => {
  void reportError({ type: reason?.name || 'UnhandledRejection', message: reason?.message || String(reason),
    stack: reason?.stack, process: 'main' });
});

ipcMain.on('telemetry-error', (_event, err: Partial<ErrorInfo> & { redact?: unknown }) => {
  const redact = Array.isArray(err?.redact) ? err.redact.filter((r): r is string => typeof r === 'string').slice(0, 20) : [];
  void reportError({ type: String(err?.type || 'Error'), message: String(err?.message || ''),
    stack: typeof err?.stack === 'string' ? err.stack : undefined, process: 'renderer',
    handled: err?.handled === true, level: err?.level === 'warning' ? 'warning' : 'error',
    details: typeof err?.details === 'string' ? err.details.slice(-20000) : undefined }, redact);
});

// "Report a problem" (Shawn, Nov 2026): the app's own form, for anyone, with
// no GitHub account needed (the GUI's repository is private). It goes to
// Bugsink beside the errors from the same install, scrubbed like them, and
// isn't dropped as a repeat. The email, if one is given, is kept so the
// report can be answered.
ipcMain.handle('user-report', async (_event, report: { title?: string; details?: string; email?: string }) => {
  const title = String(report?.title || '').trim().slice(0, 200);
  if (!title) return { ok: false, reason: 'empty' };
  if (!termsAccepted()) return { ok: false, reason: 'terms' };
  const dsn = parseDsn(services().errorsDsn);
  if (!dsn) return { ok: false, reason: 'off' };
  const email = String(report?.email || '').trim();
  const res = await postJson(dsn.endpoint, errorEnvelope({ type: 'UserReport', message: title, process: 'renderer', handled: true,
    level: 'warning', details: String(report?.details || '').slice(0, 8000) || undefined, contact: email || undefined },
    reportContext(), scrubOpts()), {
    'Content-Type': 'application/x-sentry-envelope',
    'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${dsn.key}, sentry_client=zeltro-gui/${appVersion()}`
  });
  return res.status >= 200 && res.status < 300 ? { ok: true } : { ok: false, reason: res.status ? `http_${res.status}` : 'network' };
});

ipcMain.on('telemetry-event', (_event, name: string, data: Record<string, unknown>) => {
  void reportUsage(String(name), data && typeof data === 'object' ? data : {});
});

// --- License key -----------------------------------------------------------------

// A purchase not yet paid: the order number, and the claim code only this app
// was given (kept encrypted), which is what lets it collect the key.
interface PendingOrder { order: string; claim: string; business: string; startedAt: number; }
interface LicenseStore { key?: string; answer?: SignedAnswer; checkedAt?: number; pending?: PendingOrder; }

function licensePath(): string {
  return path.join(app.getPath('userData'), 'license.json');
}

function readLicenseStore(): LicenseStore {
  try { return JSON.parse(fs.readFileSync(licensePath(), 'utf8')) || {}; } catch { return {}; }
}

function writeLicenseStore(store: LicenseStore | null): void {
  if (!store) { fs.rmSync(licensePath(), { force: true }); return; }
  fs.mkdirSync(path.dirname(licensePath()), { recursive: true });
  fs.writeFileSync(licensePath(), JSON.stringify(store, null, 2), { mode: 0o600 });
}

function storedKey(store: LicenseStore): string {
  return store.key ? decryptSecret(store.key) : '';
}

function currentLicense(): LicenseState {
  const store = readLicenseStore();
  const payload = verifyAnswer(store.answer, services().licensePublicKey, installId());
  return licenseState(storedKey(store), payload, Date.now());
}

// Ask the server about a key. Only a signed answer is kept: an unreachable
// server, or one that answers without the right signature, changes nothing.
async function checkLicense(key: string): Promise<{ ok: boolean; reason?: 'offline' | 'unconfigured' | 'unsigned' }> {
  const s = services();
  if (!s.licenseUrl || !s.licensePublicKey) return { ok: false, reason: 'unconfigured' };
  const res = await postJson(s.licenseUrl, JSON.stringify({
    key, install_id: installId(), app_version: appVersion(), platform: process.platform
  }), { Accept: 'application/json' });
  if (res.status !== 200) return { ok: false, reason: 'offline' };
  let answer: SignedAnswer | null = null;
  try { answer = JSON.parse(res.body); } catch { /* not JSON */ }
  if (!verifyAnswer(answer, s.licensePublicKey, installId())) return { ok: false, reason: 'unsigned' };
  writeLicenseStore({ ...readLicenseStore(), key: encryptSecret(key), answer: answer!, checkedAt: Date.now() });
  return { ok: true };
}

function pendingOrder(): PendingOrder | null {
  const p = readLicenseStore().pending;
  if (!p || typeof p.order !== 'string' || typeof p.claim !== 'string') return null;
  // Unpaid orders are gone from the server after a week.
  if (Date.now() - (p.startedAt || 0) > PENDING_DAYS * 864e5) { setPendingOrder(null); return null; }
  return p;
}

function setPendingOrder(p: PendingOrder | null): void {
  const store = readLicenseStore();
  if (p) store.pending = p; else delete store.pending;
  writeLicenseStore(Object.keys(store).length ? store : null);
}

ipcMain.handle('license-state', async () => {
  const p = pendingOrder();
  return { ...currentLicense(), buyUrl: COMMERCIAL_URL, installId: installId(),
    pending: p ? { order: p.order, business: p.business } : null };
});

ipcMain.handle('license-activate', async (_event, input: string) => {
  const key = normaliseKey(input);
  if (!looksLikeKey(key)) return { ok: false, error: t('sys.license.badFormat') };
  const checked = await checkLicense(key);
  if (!checked.ok) {
    return { ok: false, error: checked.reason === 'unconfigured' ? t('sys.license.unconfigured')
      : checked.reason === 'unsigned' ? t('sys.license.unsigned') : t('sys.license.offline') };
  }
  const state = currentLicense();
  if (state.kind === 'licensed') void reportUsage('license_activated', { licensed: true });
  return { ok: state.kind === 'licensed', state,
    error: state.kind === 'disabled' ? t('sys.license.disabled') : state.kind === 'invalid' ? t('sys.license.invalid') : '' };
});

// Buying a license. The license server records the order and starts a
// ValorPay hosted payment page; the app opens it. A new order comes with a
// claim code that only this app holds: with it, the app asks whether the order
// is paid and collects the key itself. The server issues a key only once
// ValorPay confirms the payment, and also emails it to the address typed on the
// payment page. Only a ValorPay https address is opened: a server answer, or a
// services override, cannot send the buyer anywhere else.
const PENDING_DAYS = 7;

function isPaymentPage(value: unknown): value is string {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' && /(^|\.)valorpaytech\.com$/i.test(u.hostname);
  } catch { return false; }
}

function licenseEndpoint(pathname: string): string {
  const base = services().licenseUrl;
  try { return base ? new URL(pathname, base).toString() : ''; } catch { return ''; }
}

ipcMain.handle('license-checkout', async (_event, input: { business?: string }) => {
  const endpoint = licenseEndpoint('/api/v1/checkout');
  if (!endpoint) return { ok: false, reason: 'unconfigured' };
  const business = String(input?.business || '').trim().slice(0, 120);
  // An open order that has been paid in the meantime is collected, never sent
  // back: the server would take that as a second purchase.
  if (pendingOrder()) {
    const claimed = await claimLicense();
    if (claimed.status === 'paid') return { ok: false, reason: 'paid', state: claimed.state };
  }
  // An open order is sent back, so asking again returns the same payment page
  // instead of starting another. The server decides whether it still fits.
  const open = pendingOrder();
  const body = JSON.stringify({
    business, install_id: installId(), app_version: appVersion(), platform: process.platform,
    ...(open ? { order: open.order, claim: decryptSecret(open.claim) } : {})
  });
  const res = await postJson(endpoint, body, { Accept: 'application/json' }, 20000);
  if (res.status === 200) {
    try {
      const answer = JSON.parse(res.body);
      const order = String(answer.order || '');
      if (isPaymentPage(answer.url) && order) {
        if (typeof answer.claim === 'string' && answer.claim) {
          setPendingOrder({ order, claim: encryptSecret(answer.claim), business, startedAt: Date.now() });
        } else if (!open || open.order !== order) {
          // A new order without a claim can't be collected here; the key still
          // arrives by email.
          setPendingOrder(null);
        }
        void reportUsage('license_checkout_started', {});
        return { ok: true, url: answer.url, order, autoActivate: Boolean(pendingOrder()) };
      }
    } catch { /* fall through */ }
    return { ok: false, reason: 'unavailable' };
  }
  if (res.status === 422) {
    let fields: string[] = [];
    try { fields = Object.keys(JSON.parse(res.body).errors || {}); } catch { /* none */ }
    return { ok: false, reason: 'invalid', fields };
  }
  if (res.status === 429) return { ok: false, reason: 'busy' };
  return { ok: false, reason: res.status === 0 ? 'offline' : 'unavailable' };
});

// Ask whether the open order is paid, and if so activate its key. 'pending'
// covers everything that may still change (unpaid, offline, rate-limited, a
// key the license server hasn't confirmed yet); the others end the order here.
type ClaimStatus = 'none' | 'pending' | 'paid' | 'expired' | 'cancelled' | 'review' | 'unknown';
let claiming: Promise<{ status: ClaimStatus; state?: LicenseState }> | null = null;

function claimLicense(): Promise<{ status: ClaimStatus; state?: LicenseState }> {
  if (!claiming) claiming = doClaim().finally(() => { claiming = null; });
  return claiming;
}

async function doClaim(): Promise<{ status: ClaimStatus; state?: LicenseState }> {
  const open = pendingOrder();
  if (!open) return { status: 'none' };
  const endpoint = licenseEndpoint('/api/v1/checkout/status');
  if (!endpoint) return { status: 'pending' };
  const res = await postJson(endpoint, JSON.stringify({ order: open.order, claim: decryptSecret(open.claim) }),
    { Accept: 'application/json' }, 20000);
  if (res.status === 404) { setPendingOrder(null); return { status: 'unknown' }; }
  if (res.status !== 200) return { status: 'pending' };
  let answer: any = null;
  try { answer = JSON.parse(res.body); } catch { return { status: 'pending' }; }
  const status = String(answer?.status || '');
  // "review" comes with a key when the business is licensed already (say, a
  // second payment on a fulfilled order); that key is activated like a paid one.
  if (status === 'paid' || (status === 'review' && answer?.key)) {
    const key = normaliseKey(String(answer.key || ''));
    if (!looksLikeKey(key) || !(await checkLicense(key)).ok) return { status: 'pending' };
    const state = currentLicense();
    if (state.kind !== 'licensed') return { status: 'pending' };
    setPendingOrder(null);
    void reportUsage('license_activated', { licensed: true, claimed: true });
    return { status: 'paid', state };
  }
  if (status === 'expired' || status === 'cancelled' || status === 'review') {
    setPendingOrder(null);
    return { status };
  }
  return { status: 'pending' };
}

ipcMain.handle('license-claim', async () => claimLicense());

ipcMain.handle('license-remove', async () => {
  const p = readLicenseStore().pending;
  writeLicenseStore(p ? { pending: p } : null);
  return currentLicense();
});

// About weekly, and at launch when due. A disabled key stops working at its
// next check; an offline machine keeps its last answer until that expires.
async function recheckLicense(): Promise<void> {
  const store = readLicenseStore();
  const key = storedKey(store);
  if (!key || !dueForCheck(store.checkedAt || 0, Date.now())) return;
  await checkLicense(key);
}

// An order paid while the app was closed, or with the buy window shut, is
// collected in the background: soon after launch, then every few minutes.
async function claimInBackground(): Promise<void> {
  if (!pendingOrder()) return;
  const result = await claimLicense();
  if (result.status !== 'pending' && result.status !== 'none' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('license-claimed', result);
  }
}

app.whenReady().then(() => {
  setTimeout(() => { void recheckLicense(); }, 15000);
  setInterval(() => { void recheckLicense(); }, 6 * 60 * 60 * 1000);
  setTimeout(() => { void claimInBackground(); }, 20000);
  setInterval(() => { void claimInBackground(); }, 3 * 60 * 1000);
});

// Run a zeltro command on a named host. `local` is the local install.
ipcMain.handle('execute-zeltro-on', async (
  _event: IpcMainInvokeEvent,
  hostId: string,
  subcommand: string,
  args: string[] = []
): Promise<CommandResult> => executorFor(hostId).exec([subcommand, ...args]));

// Streaming variant. Emits on the same channel the local streaming path uses,
// so the renderer's progress panes need no knowledge of which host is running.
ipcMain.handle('execute-zeltro-stream-on', async (
  event: IpcMainInvokeEvent,
  hostId: string,
  subcommand: string,
  args: string[] = []
): Promise<CommandResult> => {
  return executorFor(hostId).execStream([subcommand, ...args], (chunk) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('command-stream-data', { type: 'stdout', data: chunk, command: 'zeltro' });
    }
  });
});

// --- Setting up WSL ----------------------------------------------------------
//
// Windows only: puts Ubuntu in WSL2 and Zeltro in it, then registers it as the
// "This PC (WSL)" host. The steps and their order follow the CLI's
// install-windows.ps1, which is where each of them was first worked out; this
// runs them from the app so they can be shown, resumed and retried here.
//
// Every step checks before it acts, so running setup again — after a failure,
// or after the reboot — skips what is already done instead of redoing it.

type WslStep = 'check' | 'features' | 'runtime' | 'distro' | 'account' | 'zeltro' | 'configure';

let wslSetupRunning = false;

function windowsBootedAt(): number {
  return Date.now() - os.uptime() * 1000;
}

// PowerShell single quotes: a quote is doubled, nothing else is special.
function psq(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function collect(child: ChildProcess, onData?: (text: string) => void): Promise<CommandResult> {
  return new Promise((resolve) => {
    const outDecoder = new WslStreamDecoder();
    const errDecoder = new WslStreamDecoder();
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => { const s = outDecoder.write(d); stdout += s; onData?.(s); });
    child.stderr?.on('data', (d: Buffer) => { const s = errDecoder.write(d); stderr += s; onData?.(s); });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.on('error', (e) => resolve({ code: 1, stdout, stderr: stderr + e.message }));
  });
}

/** wsl.exe's own commands (--list, --install, --update …), decoded. */
function wslManage(args: string[], onData?: (text: string) => void): Promise<CommandResult> {
  const child = spawn(wslExe(), args, { windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } });
  child.stdin?.end();
  return collect(child, onData);
}

function powershell(script: string): Promise<CommandResult> {
  // -EncodedCommand is UTF-16LE base64: nothing in the script needs quoting.
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
  child.stdin?.end();
  return collect(child);
}

/**
 * Run a PowerShell script as administrator, which shows the UAC prompt.
 *
 * An elevated process cannot hand its output back through a pipe, so the
 * script writes what it has to say to the file in `$out`, read afterwards.
 * Declining the prompt is reported as such: it is a choice, not a failure.
 */
async function powershellElevated(body: string): Promise<{ code: number; output: string; declined: boolean }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeltro-wsl-'));
  const out = path.join(dir, 'out.txt');
  const file = path.join(dir, 'step.ps1');
  // BOM, because Windows PowerShell 5.1 reads a file without one as ANSI.
  fs.writeFileSync(file, '﻿' + [
    `$out = ${psq(out)}`,
    "$ErrorActionPreference = 'Stop'",
    'try {',
    body,
    '} catch { "ERROR: $($_.Exception.Message)" | Out-File -Append -Encoding utf8 $out; exit 1 }',
    'exit 0'
  ].join('\r\n'), 'utf8');

  const result = await powershell([
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden `
      + `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"' + ${psq(file)} + '"'))`,
    '  exit $p.ExitCode',
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1223 }'
  ].join('\n'));

  let output = '';
  try { output = decodeWslOutput(fs.readFileSync(out)); } catch { /* the script wrote nothing */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp; Windows cleans it */ }
  const declined = result.code === 1223 && uacDeclined(result.stderr);
  return { code: result.code, output: output || result.stderr.trim(), declined };
}

// The same probe the SSH connection test runs: where zeltro is, and whether
// `zeltro configure` has written its projects directory.
const ZELTRO_PROBE = REMOTE_ZELTRO_CANDIDATES.map((c) => `test -x ${c} && echo BIN=${c}`).join('; ')
  + '; grep -qs "^PROJECTS_DIR=" /etc/zeltro-cli/.env && echo CONFIGURED; true';

async function probeZeltro(exec: WslExecutor): Promise<{ bin?: string | undefined; configured: boolean }> {
  const result = await exec.run(ZELTRO_PROBE);
  const lines = result.stdout.split('\n').map((l) => l.trim());
  return { bin: lines.find((l) => l.startsWith('BIN='))?.slice(4), configured: lines.includes('CONFIGURED') };
}

// After a --terminate, the next command boots the distro again. Waiting for
// systemd is what makes the following step find Docker running.
const WAIT_FOR_SYSTEMD = 'for i in $(seq 1 45); do case "$(systemctl is-system-running 2>/dev/null)" in '
  + 'running|degraded) exit 0;; esac; sleep 1; done; exit 0';

async function restartDistro(exec: WslExecutor): Promise<void> {
  await wslManage(['--terminate', exec.host.distro]);
  await exec.run(WAIT_FOR_SYSTEMD, { user: 'root' });
}

interface WslSetupInput { gitName?: string; gitEmail?: string; }

async function runWslSetup(sender: Electron.WebContents, input: WslSetupInput):
    Promise<{ ok: boolean; reboot?: boolean; adminAfterRestart?: boolean; error?: string }> {
  const files = wslStateFiles();
  const saved = readSetupState(files);
  const distro = saved?.distro || DEFAULT_DISTRO;
  const user = saved?.user || linuxUserName(os.userInfo().username);
  const fromWindows = (input.gitName === undefined || input.gitEmail === undefined) && !saved
    ? windowsGitIdentity() : { name: '', email: '' };
  const gitName = (input.gitName ?? saved?.gitName ?? fromWindows.name).trim();
  const gitEmail = (input.gitEmail ?? saved?.gitEmail ?? fromWindows.email).trim();
  const exec = new WslExecutor({ distro, user });
  if (readUiSettings().wslAfterFirmware) writeUiSettings({ wslAfterFirmware: false });

  const emit = (payload: any) => { if (!sender.isDestroyed()) sender.send('wsl-setup-event', payload); };
  let setupLog = '';
  const log = (text: string) => {
    const clean = stripAnsi(text);
    if (clean) { setupLog = (setupLog + clean).slice(-20000); emit({ type: 'log', text: clean }); }
  };
  const step = (id: WslStep, status: 'running' | 'done' | 'skipped' | 'warning' | 'failed', detail = '') =>
    emit({ type: 'step', step: id, status, detail });
  // `reason` is a short code for why, for the usage report (see wslReason):
  // a failed setup sent only its step, so a real user's failures were blind.
  const fail = (id: WslStep, message: string, reason = 'unknown') => {
    emit({ type: 'step', step: id, status: 'failed', detail: message, reason: wslReason(reason) });
    debugLog('WSL setup failed', { step: id, message, reason });
    // With the Details output, which says why: the usage event alone made a
    // real user's failure a guessing game (Oct 2026).
    void reportError({ type: 'WslSetupFailed', message: `${id}: ${wslReason(reason)}`, process: 'main', handled: true,
      details: `${message}\n\n${setupLog}` }, [gitName, gitEmail, user]);
    return { ok: false, error: message };
  };
  // What WSL or Windows printed, when it names an error: "Wsl/InstallDistro/
  // 0x80370102", or a bare HRESULT. Codes only, never other text from the PC.
  const codeIn = (output: string, fallback: string) =>
    output.match(/Wsl\/[A-Za-z0-9_/]+|0x[0-9A-Fa-f]{8}/)?.[0] || fallback;

  // 1. Can this PC run WSL2 at all? Refused here, before anything is changed.
  step('check', 'running');
  const build = assessBuild(windowsBuild(os.release()));
  if (!build.ok) return fail('check', t(build.reason!, { edition: build.edition, build: build.build }), build.reason!);
  const probe = await powershell([
    '$cs = Get-CimInstance Win32_ComputerSystem',
    '$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1',
    '$f = @{}',
    "try { Get-CimInstance Win32_OptionalFeature -Filter \"Name='VirtualMachinePlatform' OR Name='Microsoft-Windows-Subsystem-Linux'\" "
      + '| ForEach-Object { $f[$_.Name] = [int]$_.InstallState } } catch { }',
    '[pscustomobject]@{ hypervisor = [bool]$cs.HypervisorPresent; vtFirmware = [bool]$cpu.VirtualizationFirmwareEnabled;',
    '  slat = [bool]$cpu.SecondLevelAddressTranslationExtensions; cpu = [string]$cpu.Name;',
    "  wsl = $f['Microsoft-Windows-Subsystem-Linux']; vmp = $f['VirtualMachinePlatform'] } | ConvertTo-Json -Compress"
  ].join('\n'));
  let facts: any = {};
  try { facts = JSON.parse(probe.stdout.trim()); } catch { /* judged on what there is */ }
  const virt = assessVirtualization({ hypervisor: !!facts.hypervisor, vtFirmware: facts.vtFirmware !== false, slat: facts.slat !== false });
  if (!virt.ok) return fail('check', t(virt.reason!), virt.reason!);
  step('check', virt.warning ? 'warning' : 'done', virt.warning
    ? t(virt.warning)
    : t('wsl.check.ok', { edition: build.edition, build: build.build }));

  // 2. The Windows features. The one step that needs a restart.
  //
  // Normally the installer turned them on already (it runs as administrator).
  // When it didn't — a copy installed before it did, or features turned off
  // since — this asks for admin itself, ONCE for both the features and the WSL
  // runtime: they used to be two prompts, sometimes with a restart in between,
  // and each one showed as "Windows PowerShell", not Zeltro.
  step('features', 'running');
  const prepPending = prepareStatus(windowsPrepare(), windowsBootedAt()).restartPending;
  const runtimeCurrent = async () => (await wslManage(['--version'])).code === 0;
  const updateLines = [
    "$env:WSL_UTF8 = '1'",
    '$o = (& wsl.exe --update 2>&1 | Out-String) -replace "`0", ""',
    '$o | Out-File -Append -Encoding utf8 $out',
    'if ($LASTEXITCODE -ne 0) { "EXIT=$LASTEXITCODE" | Out-File -Append -Encoding utf8 $out; exit $LASTEXITCODE }'
  ];
  // After a restart the runtime may still be old: the update, when it was
  // tried before the restart, can fail until Windows has restarted.
  let adminAfterRestart = false;
  if (saved && !rebootedSince(saved, windowsBootedAt())) {
    step('features', 'done', t('wsl.setup.rebootBody'));
    emit({ type: 'reboot' });
    return { ok: false, reboot: true };
  }
  if (prepPending && !saved) {
    step('features', 'done', t('wsl.setup.rebootBody'));
    emit({ type: 'reboot' });
    return { ok: false, reboot: true };
  }
  if (saved) {
    writeSetupState(files, null);
    step('features', 'skipped');
  } else if (facts.wsl === 1 && facts.vmp === 1) {
    step('features', 'skipped');
  } else {
    const alsoUpdate = !(await runtimeCurrent());
    const enabled = await powershellElevated([
      '$a = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -All -NoRestart -WarningAction SilentlyContinue',
      '$b = Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -All -NoRestart -WarningAction SilentlyContinue',
      '"RESTART=$([bool]($a.RestartNeeded -or $b.RestartNeeded))" | Out-File -Encoding ascii $out',
      // The update in the same elevated run. Its failure isn't this step's: the
      // runtime step below sees it and tries again.
      ...(alsoUpdate ? ['try {', ...updateLines.slice(0, 3), '"UPDATE_EXIT=$LASTEXITCODE" | Out-File -Append -Encoding ascii $out', '} catch { }'] : [])
    ].join('\r\n'));
    if (enabled.declined) return fail('features', t('wsl.error.uacDeclined'), 'uac_declined');
    if (enabled.code !== 0) { log(enabled.output); return fail('features', t('wsl.error.exited', { code: enabled.code }), codeIn(enabled.output, `exit_${enabled.code}`)); }
    if (alsoUpdate) log(enabled.output.replace(/^(RESTART|UPDATE_EXIT)=.*$/gm, '').trim() + '\n');
    if (/RESTART=True/i.test(enabled.output)) {
      adminAfterRestart = alsoUpdate && !/UPDATE_EXIT=0\b/.test(enabled.output);
      writeSetupState(files, { stage: 'reboot', distro, user, gitName, gitEmail, bootedAt: windowsBootedAt() });
      step('features', 'done', t('wsl.setup.rebootBody'));
      emit({ type: 'reboot', adminAfterRestart });
      return { ok: false, reboot: true, adminAfterRestart };
    }
    step('features', 'done');
  }

  // 3. The WSL runtime. The copy Windows ships is old — no --version, a weaker
  // localhost relay — and `wsl --update` replaces it with the current one.
  step('runtime', 'running');
  const updateWsl = () => powershellElevated(updateLines.join('\r\n'));
  if (await runtimeCurrent()) {
    step('runtime', 'skipped');
  } else {
    const updated = await updateWsl();
    log(updated.output);
    if (updated.declined) return fail('runtime', t('wsl.error.uacDeclined'), 'uac_declined');
    if (updated.code !== 0) return fail('runtime', t('wsl.error.exited', { code: updated.code }), codeIn(updated.output, `exit_${updated.code}`));
    step('runtime', 'done');
  }
  await wslManage(['--set-default-version', '2']);

  // 4. The distro.
  step('distro', 'running', distro);
  if (distroListed((await wslManage(['-l', '-q'])).stdout, distro)) {
    step('distro', 'skipped', distro);
  } else {
    // --no-launch: the first launch asks for a username interactively, and
    // nobody is there to answer. The account is made in the next step instead.
    let installed = await wslManage(['--install', '-d', distro, '--no-launch'], log);
    let last = installed.stdout + installed.stderr;
    let output = last;
    // A WSL new enough to have --version (so the runtime step skipped the
    // update) can still be too old to find Ubuntu-24.04 in Microsoft's list.
    // Update it, then try again (a real user, Oct 2026: five tries, all this).
    if (installed.code !== 0 && classifyInstallFailure(last) === 'wsl.error.distroNotFound') {
      log(`\n${t('wsl.setup.updateForDistro', { distro })}\n`);
      const updated = await updateWsl();
      log(updated.output);
      if (updated.declined) return fail('distro', t('wsl.error.uacDeclined'), 'uac_declined');
      installed = await wslManage(['--install', '-d', distro, '--no-launch'], log);
      last = installed.stdout + installed.stderr;
      output = last + output;
    }
    // The default route goes through the Microsoft Store, which is blocked,
    // disabled or just slow in places. --web-download fetches the same distro
    // straight from Microsoft's servers instead. No second try when WSL can't
    // start a VM, or can't find the distro at all: that fails either way.
    const lastFailure = classifyInstallFailure(last);
    if (installed.code !== 0 && lastFailure !== 'wsl.error.hypervisor' && lastFailure !== 'wsl.error.distroNotFound') {
      log(`\n${t('wsl.setup.webDownload')}\n`);
      installed = await wslManage(['--install', '--web-download', '-d', distro, '--no-launch'], log);
      last = installed.stdout + installed.stderr;
      output = last + output;
    }
    if (installed.code !== 0) {
      const named = classifyInstallFailure(last) || classifyInstallFailure(output);
      return fail('distro', named ? t(named, { distro }) : t('wsl.error.exited', { code: installed.code }), named || codeIn(output, `exit_${installed.code}`));
    }
    if (!distroListed((await wslManage(['-l', '-q'])).stdout, distro)) {
      // Store-packaged distros install without registering under --no-launch;
      // their launcher registers one with no user.
      const launcher = `${distro.toLowerCase().replace(/[^a-z0-9]/g, '')}.exe`;
      await collect(spawn(launcher, ['install', '--root'], { windowsHide: true }), log);
      if (!distroListed((await wslManage(['-l', '-q'])).stdout, distro)) {
        return fail('distro', t('wsl.error.notRegistered', { distro }), 'not_registered');
      }
    }
    step('distro', 'done', distro);
  }

  // 5. systemd (Docker needs it) and a normal user with passwordless sudo —
  // the Zeltro installer refuses to run as root, and nobody can answer a
  // sudo prompt through wsl.exe. `user` is sanitised by linuxUserName, so it
  // is safe inside the script.
  step('account', 'running', user);
  const account = await exec.run([
    'set -e',
    '[ -f /etc/wsl.conf ] && ! grep -qs "^default=' + user + '$" /etc/wsl.conf && cp /etc/wsl.conf /etc/wsl.conf.before-zeltro',
    "cat > /etc/wsl.conf <<'CONF'",
    '[boot]', 'systemd=true', '[user]', `default=${user}`,
    'CONF',
    // A group by that name may already exist (a name Ubuntu ships as a group, or
    // one left by an earlier attempt), and useradd then refuses with exit 9
    // ("group exists - use -g"), on every retry. A real user hit it (Oct 2026).
    // The user then joins that group instead.
    `id ${user} >/dev/null 2>&1 || useradd -m -s /bin/bash -G sudo $(getent group ${user} >/dev/null && echo "-g ${user}") ${user}`,
    `echo '${user} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/${user}`,
    `chmod 440 /etc/sudoers.d/${user}`
  ].join('\n'), { user: 'root', onData: log });
  if (account.code !== 0) return fail('account', t('wsl.error.exited', { code: account.code }), `exit_${account.code}`);
  await restartDistro(exec);
  step('account', 'done', user);

  // 6. Zeltro itself, with the CLI's own Ubuntu installer. Since zeltro-cli
  // ac31751 it runs without a terminal; before that it died reopening /dev/tty.
  step('zeltro', 'running');
  let found = await probeZeltro(exec);
  if (found.bin) {
    step('zeltro', 'skipped');
  } else {
    const installed = await exec.run([
      'set -e', 'cd ~',
      `curl -fsSL ${CLI_INSTALLER_URL} -o /tmp/zeltro-install-ubuntu.sh`,
      'bash /tmp/zeltro-install-ubuntu.sh < /dev/null'
    ].join('\n'), { onData: log });
    // Judged by the exit code and then by looking, never by the installer's text.
    found = await probeZeltro(exec);
    if (installed.code !== 0) return fail('zeltro', t('wsl.error.exited', { code: installed.code }), `exit_${installed.code}`);
    if (!found.bin) return fail('zeltro', t('wsl.error.zeltroMissing'), 'zeltro_missing');
    step('zeltro', 'done');
  }

  // 7. Configure, in a fresh session: the installer added the user to the
  // docker group, and group membership only applies to new logins.
  step('configure', 'running');
  if (found.configured) {
    step('configure', 'skipped');
  } else {
    await restartDistro(exec);
    const args = ['configure', '--non-interactive', '--projects-dir', `/home/${user}/zeltro-projects`];
    if (gitName) args.push('--git-name', gitName);
    if (gitEmail) args.push('--git-email', gitEmail);
    const configured = await new WslExecutor({ distro, user, zeltroPath: found.bin }).execStream(args, log);
    if (configured.code !== 0) return fail('configure', t('wsl.error.exited', { code: configured.code }), `exit_${configured.code}`);
    if (!(await probeZeltro(exec)).configured) return fail('configure', t('wsl.error.notConfigured'), 'not_configured');
    step('configure', 'done');
  }

  writeWslHost(files, { distro, user, zeltroPath: found.bin });
  writeSetupState(files, null);
  executors.delete(WSL_HOST_ID);
  startWslKeepAlive();
  emit({ type: 'done' });
  return { ok: true };
}

ipcMain.handle('wsl-status', async () => {
  const files = wslStateFiles();
  const pending = wslSupported() ? readSetupState(files) : null;
  const prep = prepareStatus(wslSupported() ? windowsPrepare() : null, windowsBootedAt());
  return {
    supported: wslSupported(),
    host: wslSupported() ? readWslHost(files) : null,
    // The installer's restart counts too: it turned the features on.
    pendingReboot: !!pending || prep.restartPending,
    rebooted: !!pending && rebootedSince(pending, windowsBootedAt()),
    // The installer did the admin-only part: setup asks nothing of Windows.
    prepared: prep.prepared,
    running: wslSetupRunning,
    distro: pending?.distro || DEFAULT_DISTRO,
    afterFirmware: wslSupported() && readUiSettings().wslAfterFirmware === true,
    // Windows sets firmware_type to UEFI or Legacy; only UEFI can be restarted
    // into its settings. Unknown counts as UEFI and the restart just fails.
    uefi: !/legacy/i.test(process.env.firmware_type || '')
  };
});

// Windows' own git identity, carried into the distro so commits made there
// are signed the same way. Git may not be installed on Windows, and that is
// fine: it can be set any time under Settings → GitHub.
function windowsGitIdentity(): { name: string; email: string } {
  const read = (key: string) => {
    try { return execSync(`git config --global ${key}`, { timeout: 3000, windowsHide: true }).toString().trim(); } catch { return ''; }
  };
  return { name: read('user.name'), email: read('user.email') };
}

// A host's global git identity — what `zeltro configure --git-name/--git-email`
// writes. Read and set with git itself, on whichever host.
ipcMain.handle('get-git-identity', async (_event: IpcMainInvokeEvent, hostId: string = 'local') => {
  const result = await ghOn(hostId, 'printf "%s\\n%s\\n" "$(git config --global user.name)" "$(git config --global user.email)"');
  const [name = '', email = ''] = (result.code === 0 ? result.stdout : '').split('\n');
  return { ok: result.code === 0, name: name.trim(), email: email.trim() };
});

ipcMain.handle('set-git-identity', async (_event: IpcMainInvokeEvent, hostId: string, name: string, email: string) => {
  const steps = [];
  if (String(name || '').trim()) steps.push(`git config --global user.name ${shq(String(name).trim())}`);
  if (String(email || '').trim()) steps.push(`git config --global user.email ${shq(String(email).trim())}`);
  if (steps.length === 0) return { ok: false, detail: t('sys.git.nothingToSave') };
  const result = await ghOn(hostId, steps.join(' && '));
  return { ok: result.code === 0, detail: (result.stderr || result.stdout).split('\n')[0] };
});

ipcMain.handle('wsl-setup-run', async (event: IpcMainInvokeEvent, input: WslSetupInput = {}) => {
  if (!wslSupported()) return { ok: false, error: t('wsl.error.notSupported') };
  if (wslSetupRunning) return { ok: false, error: t('wsl.error.busy') };
  wslSetupRunning = true;
  try {
    return await runWslSetup(event.sender, input || {});
  } catch (error) {
    debugLog('WSL setup threw', { error: (error as Error).message });
    return { ok: false, error: (error as Error).message };
  } finally {
    wslSetupRunning = false;
  }
});

// What the installer's admin step found, once per install, for the usage
// counts (sent only after the terms are accepted, like everything else).
ipcMain.on('report-windows-prepare', () => {
  const prep = windowsPrepare();
  if (!prep || !termsAccepted() || readUiSettings().prepareReported === prep.at) return;
  writeUiSettings({ prepareReported: prep.at });
  void reportUsage('wsl_installer', {
    features: prep.features, restart: prep.restart, wsl_update: prep.wslUpdate,
    virtualization: prep.virtualization, ...(prep.error ? { error: prep.error } : {})
  });
});

ipcMain.handle('wsl-restart-windows', async () => {
  if (process.platform !== 'win32') return { ok: false };
  spawn('shutdown.exe', ['/r', '/t', '5'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
});

// Virtualization is a firmware setting, and Windows can't change it. It can
// restart straight into the firmware's own settings screen, though, which
// spares people finding the right key to press during startup. Needs admin.
ipcMain.handle('wsl-restart-firmware', async () => {
  if (process.platform !== 'win32') return { ok: false, declined: false };
  writeUiSettings({ wslAfterFirmware: true });
  const result = await powershellElevated([
    '$o = (& shutdown.exe /r /fw /t 5 2>&1 | Out-String)',
    '$o | Out-File -Append -Encoding utf8 $out',
    'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }'
  ].join('\r\n'));
  if (result.code !== 0) {
    writeUiSettings({ wslAfterFirmware: false });
    debugLog('Restart into firmware failed', { code: result.code, output: result.output });
  }
  return { ok: result.code === 0, declined: result.declined };
});

// Stops Zeltro using the distro. Ubuntu, Zeltro and the projects in it are
// left exactly as they are, so setting up again finds them and skips ahead.
ipcMain.handle('wsl-forget', async () => {
  writeWslHost(wslStateFiles(), null);
  writeSetupState(wslStateFiles(), null);
  executors.delete(WSL_HOST_ID);
  stopWslKeepAlive();
  return { ok: true };
});

// WSL shuts the whole VM down about a minute after nothing is running in it,
// and the project containers go with it. One idle process keeps it up while
// the app is open.
let wslKeepAlive: ChildProcess | null = null;

function startWslKeepAlive(): void {
  if (process.platform !== 'win32' || wslKeepAlive) return;
  const host = readWslHost(wslStateFiles());
  if (!host) return;
  wslKeepAlive = spawn(wslExe(), ['-d', host.distro, '-u', 'root', '--exec', 'sleep', 'infinity'],
    { windowsHide: true, stdio: 'ignore' });
  wslKeepAlive.on('exit', () => { wslKeepAlive = null; });
  wslKeepAlive.on('error', () => { wslKeepAlive = null; });
}

function stopWslKeepAlive(): void {
  try { wslKeepAlive?.kill(); } catch { /* already gone */ }
  wslKeepAlive = null;
}

app.whenReady().then(() => startWslKeepAlive());
app.on('before-quit', () => stopWslKeepAlive());

function runZeltro(args: string[], env: CommandEnv = {}): Promise<CommandResult> {
  assertEnvNames(env);
  return new Promise((resolve) => {
    const zeltro = resolveIfZeltro('zeltro', args);
    const child = spawn(zeltro.command, zeltro.args, {
      cwd: os.homedir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', ...env }
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('close', (code: number | null) => {
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    child.on('error', (error: Error) => {
      resolve({ code: 1, stdout: '', stderr: error.message });
    });

    child.stdin?.end();
  });
}

function parseMemcachedStats(output: string): Record<string, string> {
  const stats: Record<string, string> = {};

  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('STAT ')) continue;

    const parts = line.trim().split(' ');
    if (parts.length >= 3 && parts[1] && parts[2]) {
      stats[parts[1]] = parts[2];
    }
  }

  // Format bytes as human readable
  if (stats.bytes) {
    const bytes = parseInt(stats.bytes);
    if (bytes > 1024 * 1024) {
      stats.bytes = `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    } else if (bytes > 1024) {
      stats.bytes = `${(bytes / 1024).toFixed(2)} KB`;
    } else {
      stats.bytes = `${bytes} B`;
    }
  }

  return stats;
}

function composePathFor(projectName: string): string | null {
  const composePath = path.join(getProjectsDir(), projectName, 'docker-compose.yaml');
  return fs.existsSync(composePath) ? composePath : null;
}

// Display metadata is no longer read here. `zeltro status --json-output` carries
// it per project (CLI 36109a7), so the GUI parses it alongside operational state
// instead of opening each project's docker-compose.yaml. That removed a
// per-project filesystem read, the cache it fed, and the two bugs that existed
// only because the two arrived by different routes.

// Metadata writes go through `zeltro set-metadata` (CLI 36109a7) rather than
// editing docker-compose.yaml here.
//
// The careful part — replacing only the three keys the GUI owns and leaving the
// CLI's last_on and status untouched — is now a property of that command, which
// writes one key at a time through the CLI's own helper. It used to be a
// property of three targeted regexes in this file. The test pinning that
// behaviour still earns its place; it tests the CLI's code now, which is where
// it belongs.
//
// This was also the last filesystem write, which is what lets a remote host
// need no file access at all.
// On the project's own host: this used to run on this machine whatever host
// the project was created on, so a remote project's name and emoji went astray.
ipcMain.handle('update-project-metadata', async (
  _event: IpcMainInvokeEvent,
  projectName: string,
  metadata: ProjectMetadata,
  hostId: string = 'local'
): Promise<{ success: boolean; error?: string }> => {
  const args = [projectName, '--json-output'];
  if (metadata.emoji) args.push('--emoji', metadata.emoji);
  if (metadata.display_name) args.push('--name', metadata.display_name);
  if (metadata.description) args.push('--description', metadata.description);

  const result = await executorFor(hostId).exec(['set-metadata', ...args]);
  if (result.code !== 0) {
    return { success: false, error: result.stderr || result.stdout || t('sys.metadata.failed') };
  }
  return { success: true };
});

// Handler for getting service statistics
ipcMain.handle("get-service-stats", async (event: IpcMainInvokeEvent, serviceName: string): Promise<{ success: boolean; stats?: any; error?: string }> => {
  try {
    if (serviceName === "memcached") {
      const memcached = await runZeltro(["memcache-stats"]);
      if (memcached.code !== 0) {
        return { success: false, error: memcached.stderr || t('sys.services.statsFailed') };
      }
      return { success: true, stats: parseMemcachedStats(memcached.stdout) };
    }

    if (serviceName !== "redis") {
      return { success: false, error: t('sys.services.unsupported') };
    }

    const result = await runZeltro(["redis", "INFO"]);
    
    if (result.code !== 0) {
      return { success: false, error: result.stderr || t('sys.services.statsFailed') };
    }
    
    let stats: any = {};
    
    if (serviceName === "redis") {
      // Parse Redis INFO output. Note: this split used to be "\\n", which is a
      // literal backslash-n, so no line ever matched and stats came back empty.
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line.startsWith("#") || !line.includes(":")) continue;

        const separator = line.indexOf(":");
        const key = line.slice(0, separator).trim();
        const value = line.slice(separator + 1).trim();
        if (key && value) {
          stats[key] = value;
        }
      }

      // Calculate total keys from keyspace info
      let totalKeys = 0;
      for (const [key, value] of Object.entries(stats)) {
        if (key.startsWith("db") && typeof value === "string") {
          const match = value.match(/keys=([0-9]+)/);
          if (match && match[1]) totalKeys += parseInt(match[1]);
        }
      }
      stats.total_keys = totalKeys.toString();
    }

    debugLog("Service stats retrieved", { serviceName, stats });
    return { success: true, stats };
  } catch (error) {
    debugLog("Error getting service stats", { error: (error as Error).message });
    return { success: false, error: (error as Error).message };
  }
});

// Handler for flushing service data
ipcMain.handle("flush-service-data", async (event: IpcMainInvokeEvent, serviceName: string): Promise<{ success: boolean; error?: string }> => {
  try {
    if (serviceName !== "redis" && serviceName !== "memcached") {
      return { success: false, error: t('sys.services.unsupported') };
    }

    const result = await runZeltro([serviceName === "redis" ? "redis-flush" : "memcache-flush"]);

    if (result.code !== 0) {
      return { success: false, error: result.stderr || t('sys.services.flushFailed') };
    }
    
    debugLog("Service data flushed", { serviceName });
    return { success: true };
  } catch (error) {
    debugLog("Error flushing service data", { error: (error as Error).message });
    return { success: false, error: (error as Error).message };
  }
});
