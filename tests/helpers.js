// Shared helpers for driving the Zeltro GUI with Playwright.
//
// Playwright supports Electron natively — this is a first-class API, not a
// workaround. `electron.launch()` gives full DOM access in the renderer AND
// `app.evaluate()` in the main process, so IPC handlers can be exercised
// directly without inventing a protocol.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');

const ROOT = path.join(__dirname, '..');
const DEBUG_DIR = path.join(ROOT, 'debug');

/**
 * Launch the app and return { app, win }.
 *
 * The main process resolves its HTML with a relative path ('../src/index.html'),
 * which is relative to process.cwd() — so cwd must be the repo root.
 */
// Every run gets its own user-data directory.
//
// Tests used to share the real one, so they read and wrote the machine's actual
// SSH hosts — and a crashed run left test hosts behind, while a save that raced
// a load replaced the whole configuration with nothing. Snapshot-and-restore was
// papering over that: it restored whatever state the previous crash had left,
// so a wipe survived every subsequent run.
//
// A scratch directory removes the entire class. Tests are deterministic because
// they start from nothing, and no test can damage a real configuration however
// badly it fails. Reused across launches within a run so state persists between
// them, which several tests rely on.
const TEST_USER_DATA = path.join(os.tmpdir(), `zeltro-gui-test-${process.pid}`);

function testUserDataDir() { return TEST_USER_DATA; }

async function launchApp(options = {}) {
  fs.mkdirSync(TEST_USER_DATA, { recursive: true });
  // English, already chosen, unless a test says otherwise — or the first-run
  // language window sits over everything the suite tries to click. The test of
  // that window removes this file itself.
  const uiSettings = path.join(TEST_USER_DATA, 'ui-settings.json');
  if (!fs.existsSync(uiSettings) && !options.firstRun) {
    // The terms too: they open over everything until agreed to. The version is
    // read from main.ts so a new terms version cannot silently block the suite.
    const terms = (fs.readFileSync(path.join(ROOT, 'src', 'main.ts'), 'utf8')
      .match(/const TERMS_VERSION = '([^']+)'/) || [])[1];
    // And the release's forced first run (FIRST_RUN_VERSION), which would
    // otherwise clear all of this at launch.
    const firstRunVersion = (fs.readFileSync(path.join(ROOT, 'src', 'main.ts'), 'utf8')
      .match(/const FIRST_RUN_VERSION = '([^']+)'/) || [])[1];
    fs.writeFileSync(uiSettings, JSON.stringify({ language: 'en', languageChosen: true, termsAccepted: terms,
      // The optional first-run AI and GitHub steps would open over everything too.
      aiSetupAsked: !options.firstRun, githubSetupAsked: !options.firstRun, firstRunVersion }));
  }
  const app = await electron.launch({
    // --no-focus so a test run does not steal the keyboard from whoever is at
    // the machine. Playwright drives the window over CDP, which does not need
    // it focused, so this costs the tests nothing.
    args: [path.join(ROOT, 'dist', 'main.js'), '--no-focus',
           `--user-data-dir=${TEST_USER_DATA}`, ...(options.args || [])],
    cwd: ROOT,
    env: { ...process.env, ...(options.env || {}) }
  });

  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');

  return { app, win };
}

/**
 * Screenshot into a gitignored debug/ directory with a predictable name, so a
 * failing run can point a human at an exact image.
 */
async function screenshot(win, name) {
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  const file = path.join(DEBUG_DIR, `${name}.png`);

  // The modals animate in (fadeIn + scaleIn, 0.3s each). Without this the
  // screenshot catches them mid-fade and the result looks like a broken,
  // transparent overlay — a convincing bug that isn't real. 'disabled' fast
  // -forwards CSS animations to their finished state before capturing.
  await win.screenshot({ path: file, animations: 'disabled' });
  return file;
}

/** Which HTML the main process chose — index (ready) or installer (needs setup). */
async function loadedPage(win) {
  const url = win.url();
  return url.includes('installer.html') ? 'installer' : 'index';
}

const t = (id) => `[data-testid="${id}"]`;

module.exports = {
  testUserDataDir, launchApp, screenshot, loadedPage, t, ROOT, DEBUG_DIR };
