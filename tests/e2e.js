#!/usr/bin/env node
//
// End-to-end checks for the Zeltro GUI.
//
// Deliberately READ-ONLY: nothing here creates, installs, clones or removes a
// project, and nothing stops the shared services. Every assertion is either a
// pure UI check or an inspection of state the app already read. A real
// `zeltro install` run is tested separately on a throwaway box, not here.
//
// Run with:  npm run test:e2e

const { launchApp, screenshot, loadedPage, t } = require('./helpers');

let passed = 0;
let failed = 0;
const failures = [];

// Strip full-line comments before grepping source for a banned construct.
//
// Needed twice already, both times the same way round: a comment explaining WHY
// something is avoided matches the pattern that looks for it, and the assertion
// fails on its own rationale. A test that fails on its own explanation is a test
// someone deletes.
//
// Full-line only. Stripping trailing comments means deciding whether a `#` or
// `//` sits inside a string, and getting that wrong would silently stop matching
// real code — a far worse failure than a false positive.
function withoutComments(source, lineComment = '//') {
  // HTML comments are blocks, not lines, and are stripped wholesale. Needed
  // because a comment EXPLAINING an attribute counts as an occurrence of it —
  // which broke an assertion about how many alt="" attributes the splash robot
  // has, the third time in this codebase that a comment has failed a check
  // written about the code it describes.
  if (lineComment === '<!--') return source.replace(/<!--[\s\S]*?-->/g, '');

  const re = lineComment === '#' ? /^\s*#/ : /^\s*\/\//;
  return source.split('\n').filter((l) => !re.test(l)).join('\n');
}

// Run one section instead of all of them: `npm test -- --only=ssh`.
//
// The suite is 300-odd assertions and most of a run re-verifies ground that has
// not moved. Matching on the section banner keeps a focused run honest — it
// skips whole sections rather than individual checks, so what does run is still
// a complete section.
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7).toLowerCase();
let currentSection = '';
let sectionSkipped = false;

function section(name) {
  currentSection = name;
  sectionSkipped = Boolean(ONLY) && !name.toLowerCase().includes(ONLY);
  console.log(sectionSkipped ? `\n${name} (skipped)` : `\n${name}`);
  return !sectionSkipped;
}

// Choosing a framework is two dropdowns now: its runtime, then the framework.
// The lookup lives here so no test has to know which runtime a slug belongs to.
async function selectFramework(win, catalog, slug) {
  const runtime = catalog.frameworks.find((f) => f.slug === slug)?.runtime;
  if (runtime) {
    await win.selectOption('[data-testid="framework-runtime"]', runtime);
    await win.waitForTimeout(150);
  }
  await win.selectOption('[data-testid="framework-choice"]', slug);
}

function check(name, condition, detail = '') {
  if (sectionSkipped) return;
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function run() {
  console.log('\nZeltro GUI — end-to-end\n');

  // A scratch bus directory, so the suite never writes this machine's real
  // ~/.zeltro/bus — where a live Zeltro's agents would read test sessions as
  // peers. ZELTRO_BUS_DIR is the CLI's own override, and the app honours it.
  const TEST_BUS_DIR = require('path').join(require('os').tmpdir(), `zeltro-gui-test-bus-${process.pid}`);

  // Stand-ins for the license server, Umami and Bugsink. The license server
  // signs with a throwaway Ed25519 key, so the app's signature check runs for
  // real; the others just record what arrives.
  const cryptoT = require('crypto');
  const licenseKeys = cryptoT.generateKeyPairSync('ed25519');
  const LICENSE_PUB = Buffer.from(licenseKeys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const VALID_KEY = `zeltro-gui-key-${'A'.repeat(28)}Te5t`;
  const DISABLED_KEY = `zeltro-gui-key-${'D'.repeat(32)}`;
  const received = { usage: [], errors: [], license: [], checkout: [], claims: [] };
  const fakeOrders = {};
  const fakeServer = require('http').createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url === '/api/v1/licenses/verify') {
        const j = JSON.parse(body || '{}');
        received.license.push(j);
        const status = j.key === VALID_KEY ? 'valid' : j.key === DISABLED_KEY ? 'disabled' : 'invalid';
        const now = new Date();
        const payload = JSON.stringify({ status, licensee: status === 'valid' ? 'Acme Test Co' : '',
          license_type: 'commercial-lifetime', install_id: j.install_id, key_last4: String(j.key).slice(-4),
          issued_at: now.toISOString(), expires_at: new Date(now.getTime() + 30 * 864e5).toISOString() });
        res.end(JSON.stringify({ payload, signature: cryptoT.sign(null, Buffer.from(payload), licenseKeys.privateKey).toString('base64') }));
      } else if (req.url === '/api/v1/checkout') {
        // The license server's checkout: records an order with a claim code and
        // answers with the ValorPay page. An open order sent back with its claim
        // (same business) is returned as is, without a new claim. "Down Co"
        // fails like an outage, "Busy Co" hits the rate limit, and "Evil Co"
        // answers with a page that is not ValorPay's, which the app must refuse.
        const j = JSON.parse(body || '{}');
        received.checkout.push(j);
        res.setHeader('Content-Type', 'application/json');
        const url = 'https://securelink-staging.valorpaytech.com/?hostedpage=abc';
        const open = j.order && fakeOrders[j.order];
        if (j.business === 'Down Co') { res.statusCode = 503; res.end('{"error":"payments unavailable"}'); }
        else if (j.business === 'Busy Co') { res.statusCode = 429; res.end('{"reason":"busy","retry_after":60}'); }
        else if (j.business === 'Evil Co') res.end(JSON.stringify({ order: 'ZL-EVIL', url: 'https://evil.example/pay', claim: 'c-evil' }));
        else if (open && open.claim === j.claim && open.business === j.business && open.status === 'pending') {
          res.end(JSON.stringify({ order: j.order, url }));
        } else {
          const order = `ZL-TEST-${Object.keys(fakeOrders).length + 1}`;
          const claim = cryptoT.randomBytes(32).toString('base64url');
          fakeOrders[order] = { claim, business: j.business, status: 'pending' };
          res.end(JSON.stringify({ order, url, claim }));
        }
      } else if (req.url === '/api/v1/checkout/status') {
        const j = JSON.parse(body || '{}');
        received.claims.push(j);
        res.setHeader('Content-Type', 'application/json');
        const o = fakeOrders[j.order];
        if (!o || o.claim !== j.claim) { res.statusCode = 404; res.end('{"status":"unknown"}'); }
        else res.end(JSON.stringify(o.status === 'paid' ? { status: 'paid', key: VALID_KEY, business: o.business } : { status: o.status }));
      } else if (req.url === '/api/send') {
        received.usage.push({ ua: req.headers['user-agent'], body: JSON.parse(body || '{}') });
        res.end('{}');
      } else if (req.url.startsWith('/api/1/envelope')) {
        received.errors.push({ auth: req.headers['x-sentry-auth'], body });
        res.end('{}');
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
  const FAKE = `127.0.0.1:${fakeServer.address().port}`;
  // A stand-in wsl.exe, so the WSL host (Windows' "This PC") runs here too.
  const FAKE_WSL = require('path').join(__dirname, 'fake-wsl.sh');
  const { app, win } = await launchApp({ env: {
    ZELTRO_BUS_DIR: TEST_BUS_DIR, ZELTRO_WSL_EXE: FAKE_WSL,
    ZELTRO_LICENSE_URL: `http://${FAKE}/api/v1/licenses/verify`, ZELTRO_LICENSE_PUBLIC_KEY: LICENSE_PUB,
    ZELTRO_USAGE_URL: `http://${FAKE}`, ZELTRO_USAGE_SITE: 'suite-site', ZELTRO_ERRORS_DSN: `http://suitekey@${FAKE}/1`
  } });
  // Uncaught errors in the page — an animation frame that throws dies
  // silently otherwise, and the backdrop just stops.
  const pageErrors = [];
  win.on('pageerror', (e) => pageErrors.push(e.message));

  try {
    // --- Launch ---------------------------------------------------------
    console.log('launch');
    const page = await loadedPage(win);
    check(
      'main window loads index.html, not the installer',
      page === 'index',
      page === 'installer'
        ? 'loaded installer.html — Zeltro reports not-installed/not-configured'
        : ''
    );

    // Reach into the MAIN process and drive the CLI through the same IPC the
    // dashboard uses. `require` is not in scope inside app.evaluate(), but the
    // electron module is injected and ipcMain exposes its invoke handlers — so
    // the real handler runs, not a reimplementation of it.
    const statusCall = await app.evaluate(async ({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('execute-zeltro');
      if (!handler) return { error: 'execute-zeltro not registered' };
      return handler({}, 'status', ['--all', '--json-output']);
    });
    check('execute-zeltro IPC runs the CLI successfully', statusCall.code === 0,
      statusCall.error || `exit ${statusCall.code}: ${(statusCall.stderr || '').slice(0, 120)}`);

    let statusJson = null;
    try {
      statusJson = JSON.parse(statusCall.stdout || '');
    } catch (error) {
      // leave null — asserted below
    }
    check('zeltro status returns parseable JSON with shared_services',
      statusJson !== null && typeof statusJson.shared_services === 'object',
      statusJson === null ? 'stdout did not parse as JSON' : '');

    // The original idea lives in the project's x-metadata, through the CLI
    // (zeltro-cli #98). Read-only here: the suite never writes to a project.
    {
      const ideaCheck = await app.evaluate(async ({ ipcMain }) => {
        const save = ipcMain._invokeHandlers.get('project-idea-save');
        const get = ipcMain._invokeHandlers.get('project-idea-get');
        return {
          badName: await save({}, 'local', '../outside', 'x'),
          emptyIdea: await save({}, 'local', 'anything', '   '),
          missing: await get({}, 'local', 'zeltro-no-such-project-e2e'),
          badGet: await get({}, 'local', 'a/b')
        };
      });
      check('saving an idea refuses a project name that points outside the projects folder',
        ideaCheck.badName.success === false && ideaCheck.emptyIdea.success === false, JSON.stringify(ideaCheck));
      check('…and reading one for a project without it gives nothing, not an error',
        ideaCheck.missing === '' && ideaCheck.badGet === '', JSON.stringify(ideaCheck));
      const helpText = require('child_process').execFileSync('zeltro', ['set-metadata', '--help']).toString();
      check('the installed CLI stores ideas (set-metadata --idea), which the app probes for',
        /--idea\b/.test(helpText), helpText.slice(0, 200));
    }

    // Production addresses are for packaged builds only, so development runs
    // never land in the real stats or error list.
    {
      const { loadServices } = require('../dist/services.js');
      const empty = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'zeltro-svc-'));
      const dev = loadServices(empty, {}, false);
      const shipped = loadServices(empty, {}, true);
      check('a development run reports nowhere unless told to',
        !dev.usageUrl && !dev.errorsDsn && !dev.licenseUrl, JSON.stringify(dev));
      check('…while a packaged build reports to stats.zeltro.ai and errors.zeltro.ai, and checks keys at license.zeltro.ai',
        /^https:\/\/stats\.zeltro\.ai/.test(shipped.usageUrl) && /@errors\.zeltro\.ai\//.test(shipped.errorsDsn)
          && Boolean(shipped.usageSite) && shipped.licenseUrl === 'https://license.zeltro.ai/api/v1/licenses/verify',
        JSON.stringify(shipped));
      require('fs').rmSync(empty, { recursive: true, force: true });
    }

    // --- Dashboard ------------------------------------------------------
    console.log('\ndashboard');

    // Wait out the "Loading Zeltro" splash before asserting or screenshotting,
    // otherwise every check races the initial render.
    //
    // Do NOT test offsetParent here: .initial-loading is position:fixed, and
    // fixed elements always report offsetParent === null, so that check passes
    // instantly and the screenshot catches a full-screen splash. The app hides
    // it by adding .hide (opacity+visibility transition) then setting
    // display:none 500ms later — visibility is the honest signal.
    await win.waitForFunction(
      () => {
        const splash = document.getElementById('initial-loading');
        if (!splash) return true;
        const style = getComputedStyle(splash);
        return style.display === 'none' || style.visibility === 'hidden';
      },
      null,
      { polling: 250, timeout: 45000 }
    );

    // A copy with no license key shows the commercial reminder once per launch.
    // It's one click to go on, which the rest of the suite needs anyway.
    await win.waitForSelector('#license-nag-modal.show', { timeout: 20000 }).catch(() => {});
    check('an unlicensed copy shows the commercial reminder at startup', await win.isVisible('#license-nag-modal.show'));
    await screenshot(win, '00-license-reminder');
    await win.click(t('license-nag-continue'));
    await win.waitForTimeout(300);
    check('…and one click continues', !(await win.isVisible('#license-nag-modal.show')));


    // Real project cards replace the hardcoded placeholder. Asserting on any
    // .project-card would pass on that static placeholder and prove nothing, so
    // require cards that are NOT the placeholder.
    // How many projects SHOULD render is an environment fact, not a constant —
    // a freshly configured machine legitimately has none. Take the expected
    // count from the CLI and assert against that, so the suite is correct on a
    // clean box as well as a populated one.
    const expectedProjects = (statusJson?.projects || []).length;

    // Tile filters persist to localStorage, and the suite runs against the real
    // user data dir — so a filter left on by hand makes "renders every project"
    // fail for a reason that is not a regression. Start from a known state.
    // (The filters get their own assertions further down.)
    await win.evaluate(() => window.resetFilters && window.resetFilters());

    if (expectedProjects > 0) {
      await win.waitForFunction(
        () => document.querySelectorAll('#projects-grid .project-card:not(.placeholder)').length > 0,
        null,
        { polling: 250, timeout: 15000 }
      ).catch(() => {});
    }

    // The splash fades over 0.5s; let it finish so the capture is the dashboard.
    await win.waitForTimeout(600);
    await screenshot(win, '01-dashboard');
    for (const id of ['create-ai', 'start-all', 'stop-all', 'new-project']) {
      check(`header action "${id}" present`, await win.locator(t(id)).count() === 1);
    }
    // Install App folded into New Project's first step; a stray button here
    // would mean two entry points into the same flow again.
    check('install app is no longer a separate header action',
      await win.locator(t('install-app')).count() === 0);

    // Help/Patreon/Donate moved out of the header into the footer, alongside a
    // link to the CLI the GUI is a front end for.
    // Help is gone, GitHub now points at the GUI repo, and Settings/Donate
    // moved into the top nav. The footer carries GitHub plus the licence line.
    for (const id of ['site-link', 'footer-terms', 'footer-commercial']) {
      check(`footer link "${id}" present`, await win.locator(`.app-footer ${t(id)}`).count() === 1);
    }
    check('the donate button is gone', await win.locator(t('donate')).count() === 0);
    for (const id of ['settings-open']) {
      check(`nav button "${id}" present`, await win.locator(`.header-actions ${t(id)}`).count() === 1);
    }
    check('header no longer carries the secondary links',
      await win.locator(`.header-actions ${t('help-modal-open')}`).count() === 0);
    // The window is Zeltro. "Zeltro CLI" is the other program — naming this one
    // after it was a leftover from when the GUI was a thin front end for it.
    check('the header names the app, not the CLI',
      (await win.textContent('h1')).trim() === 'Zeltro')
    check('projects grid rendered', await win.locator(t('projects-grid')).count() === 1);
    check('services grid rendered', await win.locator(t('services-grid')).count() === 1);

    // `zeltro status --all` drives this. Without --all it only returns RUNNING
    // projects, so a stopped-everything machine rendered an empty dashboard —
    // that regression is exactly what this guards.
    const realCards = await win.locator('#projects-grid .project-card:not(.placeholder)').count();

    if (expectedProjects === 0) {
      // Clean machine: the empty-state placeholder is the correct render.
      const placeholder = await win.locator('#projects-grid .project-card.placeholder').count();
      check('empty machine shows the create-first-project placeholder', placeholder === 1,
        `${placeholder} placeholders, ${realCards} project cards`);
    } else {
      // Disabled projects are deliberately hidden from the default view, so the
      // expected count is the projects that are NOT parked — asking for all of
      // them would fail on a machine where anything has been disabled.
      // The grid unions every configured host, so comparing it against the
      // LOCAL status alone under-counts by whatever the remote hosts contribute.
      // Ask each host what it has and sum, rather than assuming one.
      const perHost = await app.evaluate(async ({ ipcMain }) => {
        const hosts = ['local', ...(await ipcMain._invokeHandlers.get('get-ssh-profiles')({}))
          .filter((p) => p.host).map((p) => p.id)];
        let total = 0;
        const detail = {};
        for (const h of hosts) {
          const r = await ipcMain._invokeHandlers.get('execute-zeltro-on')({}, h, 'status',
            ['--all', '--json-output']);
          if (r.code !== 0) { detail[h] = 'unreachable'; continue; }
          try {
            const ps = JSON.parse(r.stdout).projects || [];
            // Parked projects are hidden by design, so they are not expected.
            const visible = ps.filter((x) => (x.metadata || {}).status !== 'disabled').length;
            detail[h] = visible;
            total += visible;
          } catch { detail[h] = 'unparseable'; }
        }
        return { total, detail };
      });
      check('dashboard renders every non-disabled project across every host',
        realCards === perHost.total,
        `rendered ${realCards}, hosts reported ${perHost.total} — ${JSON.stringify(perHost.detail)}`);
    }

    // Display metadata is GUI-owned (read from each project's compose file),
    // since zeltro status does not return name/description/emoji.
    //
    // This asserts the metadata actually REACHES the DOM. An earlier version
    // only counted .project-icon elements, which every card has regardless —
    // it passed while a race silently wiped the metadata before render.
    // Metadata comes from the status JSON now, the same call the GUI parses.
    // Skip parked projects: they are deliberately absent from the grid, so
    // looking for their metadata there would assert against a view that is
    // correctly hiding them.
    const metaCheck = await app.evaluate(async ({ ipcMain }) => {
      const status = await ipcMain._invokeHandlers.get('execute-zeltro')(
        {}, 'status', ['--all', '--json-output']
      );
      for (const p of JSON.parse(status.stdout || '{}').projects || []) {
        const m = p.metadata || {};
        if (m.display_name && m.status !== 'disabled') return { name: p.name, ...m };
      }
      return null;
    });

    if (metaCheck) {
      const cardText = await win.locator('#projects-grid').innerText();
      check(`rendered metadata for a project that has it (${metaCheck.name})`,
        cardText.includes(metaCheck.display_name),
        `expected display name "${metaCheck.display_name}" in the grid`);
      if (metaCheck.emoji) {
        check('rendered its metadata emoji', cardText.includes(metaCheck.emoji), metaCheck.emoji);
      }
    } else {
      console.log('  – no project on this machine carries x-metadata; skipping render check');
    }

    // Any project the CLI reports as docker_running must render as running —
    // with a Stop button and its URL. An earlier version also required
    // port_mapped, which marked healthy `zeltro install` projects (nginx front,
    // no published host port — reachable only by hostname) as stopped.
    const running = (statusJson?.projects || []).filter((p) => p.docker_running);
    if (running.length > 0) {
      // Pass which projects the CLI says have a URL. A running container can
      // still have a broken hosts entry — the CLI then reports local_url: null
      // and ping_status: failed, and the GUI has nothing to show. Requiring a
      // URL for every running project asserted something the CLI does not
      // promise, and failed on three projects whose host entries are broken.
      const withUrl = running.filter((p) => p.local_url).map((p) => p.name);
      // Home's card only opens it (Nov 2026); the controls are in its tab's
      // dock. Selecting shows the tab without starting anything.
      const wrong = await win.evaluate(({ names, withUrl }) => {
        const bad = [];
        for (const name of names) {
          const card = [...document.querySelectorAll('#projects-grid .project-card')]
            .find((c) => c.querySelector('h3')?.textContent?.trim() === name
                      || c.innerText.includes(name));
          if (!card) { bad.push(`${name}: no card`); continue; }
          if (!/Open|Show/.test(card.querySelector('.card-open')?.textContent || '')) bad.push(`${name}: the card doesn't offer Open`);
          if (card.querySelector('.project-actions')) bad.push(`${name}: the card has controls`);
          const p = projects.find((x) => x.name === name);
          selectProject(keyOf(p));
          const dock = document.querySelector(`[data-testid="dock-${CSS.escape(name)}"]`);
          // Icon buttons: the name is the aria-label, up to any " — " explanation.
          const buttons = [...(dock?.querySelectorAll('.dock-controls button') || [])]
            .map((b) => (b.getAttribute('aria-label') || b.textContent).split(' — ')[0].trim());
          if (!buttons.includes('Stop')) bad.push(`${name}: offers "${buttons[0]}" not "Stop"`);
          if (!buttons.some((b) => /Modify with AI/.test(b))) bad.push(`${name}: no "Modify with AI"`);
          if (!buttons.includes('Trash')) bad.push(`${name}: destructive button is not labelled "Trash"`);
          if (withUrl.includes(name) && !dock?.querySelector('.url-link')) {
            bad.push(`${name}: CLI reports a URL but its tab shows none`);
          }
          closeProjectTab(keyOf(p));
        }
        return bad;
      }, { names: running.map((p) => p.name), withUrl });

      check(`running projects render as running (${running.length} checked)`,
        wrong.length === 0, wrong.join('; '));
    }

    // A project with an EMPTY metadata object is the normal case for anything
    // predating x-metadata, and it cannot occur on this machine — all 14
    // projects here have a block. Seen for real on the Arch EC2 box, whose one
    // project returns `"metadata": {}`, so it is worth pinning rather than
    // assuming the `||` defaults hold.
    const emptyMeta = await win.evaluate(() => {
      const before = window.__allProjects().length;
      const synthetic = JSON.stringify({
        shared_services: {},
        projects: [
          { name: 'no-meta', docker_running: false, metadata: {} },
          { name: 'absent-meta', docker_running: false }
        ]
      });
      const parsed = window.__parseStatus(synthetic);
      const out = parsed.map((p) => ({
        name: p.name,
        emoji: p.emoji,
        display_name: p.display_name,
        last_on: p.last_on,
        disabled: window.isDisabled(p)
      }));
      return { out, before };
    });
    check('a project with empty metadata gets the default emoji, not undefined',
      emptyMeta.out.every((p) => p.emoji === '🚀'), JSON.stringify(emptyMeta.out));
    check('an empty metadata block falls back to the project name for display',
      emptyMeta.out.every((p) => p.display_name === p.name), JSON.stringify(emptyMeta.out));
    check('a project with no status metadata is NOT treated as disabled',
      emptyMeta.out.every((p) => p.disabled === false), JSON.stringify(emptyMeta.out));
    // Compare only the metadata-derived fields. display_name legitimately
    // differs because it falls back to the project name, and the two projects
    // have different names — comparing it made the assertion fail on the one
    // thing that is supposed to differ.
    const metaDerived = (p) => JSON.stringify({ emoji: p.emoji, last_on: p.last_on, disabled: p.disabled });
    check('a missing metadata key behaves the same as an empty one',
      metaDerived(emptyMeta.out[0]) === metaDerived(emptyMeta.out[1]),
      JSON.stringify(emptyMeta.out));

    // Restore the real project list; the synthetic parse replaced it.
    await win.evaluate(() => window.loadProjects());
    await win.waitForTimeout(3000);

    // The host badge must not sit under the status dot, which is absolutely
    // positioned in the card's top-right corner. Measured rather than eyeballed
    // — margin-left:auto put them on top of each other.
    const badgeOverlap = await win.evaluate(() => {
      const card = document.querySelector('#projects-grid .project-card:not(.placeholder)');
      const badge = card?.querySelector('.host-badge');
      const dot = card?.querySelector('.project-status-dot');
      if (!badge || !dot) return { skipped: true };
      const b = badge.getBoundingClientRect(), d = dot.getBoundingClientRect();
      return {
        skipped: false,
        overlaps: !(b.right <= d.left || b.left >= d.right || b.bottom <= d.top || b.top >= d.bottom)
      };
    });
    if (!badgeOverlap.skipped) {
      check('the host badge does not sit under the status dot', !badgeOverlap.overlaps);
    }
    const badgeLine = await win.evaluate(() => {
      const card = document.querySelector('#projects-grid .project-card:not(.placeholder)');
      const badge = card?.querySelector('.host-badge');
      const title = card?.querySelector('.row-name');
      if (!badge || !title) return { skipped: true };
      return { skipped: false, below: badge.getBoundingClientRect().top >= title.getBoundingClientRect().bottom - 1 };
    });
    if (!badgeLine.skipped) {
      check('the host badge has its own line under the title, leaving the title the full width', badgeLine.below);
    }

    // --- Dashboard union --------------------------------------------------
    //
    // The bug this pins: loadServices used to call the full status parser,
    // which rebuilds the project list. On a multi-host dashboard that wiped the
    // union and refilled it from the local host alone, so whichever of
    // loadProjects and loadServices finished last decided what the grid showed.
    // Same shape as the metadata-cache race removed earlier — two loaders
    // owning one piece of state.
    const rendererSource = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    const servicesLoader = rendererSource.slice(
      rendererSource.indexOf('async function loadServices'),
      rendererSource.indexOf('async function loadServices') + 1400);
    check('loadServices does not rebuild the project list',
      !/parseProjectStatusJSON/.test(servicesLoader),
      'loadServices must own shared services only');

    // Every project carries the host it lives on, so an action can be aimed at
    // the right machine and two same-named projects stay distinct.
    const hostTagged = await win.evaluate(() =>
      window.__allProjects().every((p) => typeof p.hostId === 'string' && p.hostId.length > 0));
    check('every project is tagged with the host it lives on', hostTagged);

    // Identity is (host, name). Two hosts can each have a drupal-test.
    check('project identity is host-scoped, not name-only',
      /function projectKey/.test(rendererSource) && /\$\{hostId\}:\$\{name\}/.test(rendererSource));

    // A host that fails its poll must be visible. Contributing no tiles is
    // indistinguishable from a host that simply has no projects.
    const loaderBlock = rendererSource.slice(rendererSource.indexOf('async function loadProjects'),
                                             rendererSource.indexOf('async function loadProjects') + 2200);
    check('a host that does not answer is recorded rather than dropped',
      /hostErrors\[host\.id\]/.test(loaderBlock));
    check('hosts are polled in parallel, not one after another',
      /Promise\.all\(dashboardHosts\.map/.test(loaderBlock));

    // A project's up/down must come from docker_running, not from ping.
    //
    // ping_status is diagnostic. On macOS, Docker Desktop keeps containers in a
    // VM so their IPs are permanently unreachable from the host, and the CLI
    // reports `not_applicable` there. Treating anything but ok/skipped as
    // "starting" made every healthy Mac project render as a red not-running
    // tile. An allowlist of known-good values would break on the next one, so
    // the rule is: docker_running decides, and unknown means running.
    const statusRules = await win.evaluate(() => {
      const mk = (extra) => JSON.stringify({ shared_services: {},
        projects: [{ name: 'p', docker_running: true, external_port: '1', ...extra }] });
      const out = {};
      for (const [label, extra] of [
        ['ping not_applicable', { ping_status: 'not_applicable', http_status: 'ok' }],
        ['ping failed but http ok', { ping_status: 'failed', http_status: 'ok' }],
        ['ping absent entirely', {}],
        ['some future ping value', { ping_status: 'quantum' }],
        ['http failed', { http_status: 'failed' }]
      ]) {
        out[label] = window.__parseStatus(mk(extra))[0].status;
      }
      out['docker down'] = window.__parseStatus(JSON.stringify({ shared_services: {},
        projects: [{ name: 'p', docker_running: false }] }))[0].status;
      return out;
    });
    check('a healthy project is running whatever ping says',
      ['ping not_applicable', 'ping failed but http ok', 'ping absent entirely',
       'some future ping value'].every((k) => statusRules[k] === 'running'),
      JSON.stringify(statusRules));
    check('a container that is up but not serving reads as starting',
      statusRules['http failed'] === 'starting', JSON.stringify(statusRules));
    check('a container that is down reads as stopped',
      statusRules['docker down'] === 'stopped', JSON.stringify(statusRules));

    await win.evaluate(() => window.loadProjects());
    await win.waitForTimeout(2000);

    // Tests must not read or write the machine's real configuration. They used
    // to, which is how a crashed run left test hosts behind and a save racing a
    // load replaced a real setup with nothing.
    const userDataInUse = await app.evaluate(async ({ app: a }) => a.getPath('userData'));
    check('the suite runs against a scratch user-data directory',
      userDataInUse === require('./helpers').testUserDataDir(),
      `using ${userDataInUse}`);

    // --- GitHub -----------------------------------------------------------
    //
    // `zeltro new --github` creates the repository from the machine running the
    // project, so gh has to be authenticated THERE, not here.
    const ghLocal = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-github-status')({}, 'local'));
    check('github status reports installed and signed-in separately',
      typeof ghLocal.installed === 'boolean' && typeof ghLocal.loggedIn === 'boolean'
      && !(ghLocal.loggedIn && !ghLocal.installed),
      JSON.stringify(ghLocal).slice(0, 120));

    // A host that does not exist must not be reported as a working local gh.
    const ghGhost = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-github-status')({}, 'no-such-host'));
    check('an unknown host does not fall back to the local gh',
      ghGhost.installed === false && ghGhost.loggedIn === false,
      JSON.stringify(ghGhost));

    // Rejected here rather than sent somewhere and refused with an opaque error.
    const ghBad = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('github-login')({}, 'local', 'not-a-token'));
    check('a token that is not a token is refused before it is sent',
      !ghBad.ok && /token/i.test(ghBad.detail), ghBad.detail.slice(0, 80));

    // Parsed from JSON, not from the human output — which is a formatted block
    // with ticks, goes to stderr, and changes between gh releases.
    const ghSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    check('gh auth status is read as JSON, not scraped',
      /gh auth status --json hosts/.test(ghSrc));
    // --with-token is the only non-interactive route: the browser flow needs a
    // terminal to print a code in and a browser on the machine running it.
    // One click since Nov 2026: gh's browser sign-in, its code shown in the
    // app (works over SSH and WSL too); a pasted token is the fallback.
    check('sign-in is gh\'s browser sign-in, with a pasted token as the fallback',
      /gh auth login --web /.test(ghSrc) && /gh auth login --with-token/.test(ghSrc));

    // --- Dictation --------------------------------------------------------
    //
    // decodeAudioData CRASHES this Electron's renderer — not throws, crashes, so
    // nothing can catch it. Reproduced on a synthetic in-memory WAV with no file
    // access, in a normal desktop session as well as headless. The capture path
    // must therefore never call it: it taps raw samples off the stream instead.
    const rendererDict = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    check('dictation never calls decodeAudioData',
      !/decodeAudioData/.test(rendererDict.replace(/\/\/[^\n]*/g, '')),
      'the renderer crashes on it; capture raw PCM instead');

    // Status is an explicit state, not inferred from whether the pipeline
    // object exists. Inferring it meant anything re-rendering mid-download —
    // switching settings tabs, for one — replaced the progress with a bare
    // "Preparing…" that then never changed, and read as stuck.
    const dictStates = await win.evaluate(() => {
      const seen = [];
      for (const st of ['off', 'downloading', 'starting', 'ready', 'error']) {
        window.__setDictationState?.(st);
        seen.push(document.getElementById('dictation-status')?.innerHTML || '');
      }
      return seen;
    });
    check('every dictation state renders something distinct',
      new Set(dictStates).size === dictStates.length,
      `${new Set(dictStates).size} distinct of ${dictStates.length}`);
    check('no dictation state renders a dead-end "Preparing"',
      !dictStates.some((h) => /Preparing/.test(h)));

    // The preference survives a restart; the loaded model does not, because it
    // is tensors in one process's memory. Nothing reloaded it, so a relaunch
    // showed a ticked "Enable dictation" box above an empty panel with no mic
    // buttons — indistinguishable from the setting not having saved. Unchecking
    // and re-checking was the only way back.
    const rendererRestore = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    check('an enabled dictation reloads its model at startup',
      /if \(dictationEnabled\(\)\) void restoreDictation\(\)/.test(rendererRestore));
    check('opening Settings also recovers an enabled-but-unloaded model',
      /dictationEnabled\(\) && !whisperPipeline/.test(rendererRestore));

    // Off until asked for, because turning it on downloads 150MB.
    check('dictation is off until enabled',
      await win.evaluate(() => window.__dictationEnabled()) === false);
    const micsOff = await win.evaluate(() =>
      [...document.querySelectorAll('.mic-button')].every(
        (b) => b.disabled && b.classList.contains('mic-button-off')
               && getComputedStyle(b).display !== 'none'));
    check('mic buttons are shown but disabled while dictation is off', micsOff);

    // The resampler is arithmetic, so it can be checked exactly rather than
    // listened to: one second at 48k must become exactly 16000 samples, and a
    // full-scale sine must stay full-scale.
    const resample = await win.evaluate(() => {
      const rate = 48000;
      const src = new Float32Array(rate);
      for (let i = 0; i < rate; i++) src[i] = Math.sin(2 * Math.PI * 440 * i / rate);
      const got = window.__resampleTo16k(src, rate);
      let peak = 0;
      for (const v of got) peak = Math.max(peak, Math.abs(v));
      return { length: got.length, peak: +peak.toFixed(2),
               passthrough: window.__resampleTo16k(src, 16000).length };
    });
    check('resampling 48k to 16k gives exactly one third the samples',
      resample.length === 16000, `${resample.length}`);
    check('resampling preserves amplitude', resample.peak >= 0.99, `${resample.peak}`);
    check('audio already at 16k is passed through untouched',
      resample.passthrough === 48000, `${resample.passthrough}`);

    // One unreachable host must not blank the dashboard.
    //
    // Every host was awaited before anything rendered, so a powered-off laptop
    // held the whole grid — local projects included — for its full ten-second
    // handshake timeout. An empty grid with nothing to click reads as the app
    // being broken rather than one host being down.
    const loaderSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    const loader = loaderSrc.slice(loaderSrc.indexOf('async function loadProjects'),
                                   loaderSrc.indexOf('async function loadProjects') + 3000);
    check('each host renders as it answers rather than after all of them',
      /applyHost\(h, result\);[\s\S]{0,200}renderProjects\(\)/.test(loader),
      'expected a render inside the per-host map');
    // Clearing upfront made every tile blink out and back on each poll.
    check('the grid is not emptied before the hosts answer',
      !/^\s*projects = \[\];\s*$/m.test(loader.slice(0, loader.indexOf('applyHost'))));
    // A host removed from settings must not leave its projects behind.
    check('projects from a host no longer configured are dropped',
      /configured\.has\(/.test(loader));

    // --- The post-/etc/hosts JSON shape -----------------------------------
    //
    // Zeltro stopped writing /etc/hosts, so three things changed: host_entry is
    // gone, project_ip is new, and local_url is an address rather than a
    // hostname. The CLI flagged the first two as the ones that break silently,
    // and they do — nothing throws, the UI just quietly means something else.
    const newShape = await win.evaluate(() => {
      const parsed = window.__parseStatus(JSON.stringify({
        shared_services: {},
        projects: [{
          name: 'shape-test', docker_running: true, http_status: 'ok',
          // No host_entry at all, as the CLI now emits.
          project_ip: '10.247.177.42',
          local_url: 'http://10.247.177.42',
          lan_url: 'http://192.168.1.6:142',
          external_port: '142', port_mapped: true
        }]
      }))[0];
      return {
        status: parsed.status,
        localUrl: parsed.localUrl,
        projectIp: parsed.projectIp,
        hasHostEntry: 'hostEntry' in parsed
      };
    });
    check('a project with no host_entry still reads as running',
      newShape.status === 'running', JSON.stringify(newShape));
    check('the container address is carried through as project_ip',
      newShape.projectIp === '10.247.177.42', JSON.stringify(newShape));
    check('the removed host_entry field is gone, not defaulted to false',
      !newShape.hasHostEntry, JSON.stringify(newShape));

    // __parseStatus REBUILDS the project list, so the fixture above replaced
    // every real project with one synthetic entry. Put the real ones back
    // before anything downstream reads them.
    await win.evaluate(() => window.loadProjects());
    await win.waitForTimeout(2500);

    // The install check probed http://<project-name>/, which only ever worked
    // because /etc/hosts existed. On current Zeltro that name resolves nowhere,
    // so a working install would have been reported as still initialising.
    const rendererShape = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    check('install verification asks the CLI for the URL rather than using the name',
      /projectLocalUrl\(target\)/.test(rendererShape)
      && !/check-project-url', target\)/.test(rendererShape));

    // LOCAL and LAN are different routes; unlabelled they look interchangeable.
    // The wording lives in the catalogue now, so check both halves: the code
    // uses the key, and the key's English says it.
    const enCat = JSON.parse(require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/i18n/en.json'), 'utf8'));
    const saysIt = (src, key, re) => src.includes(`'${key}'`) && re.test(enCat[key] || '');
    check('local and LAN URLs are labelled as different routes',
      /url-scope">\$\{tr\('dash\.projects\.urlLocal'\)/.test(rendererShape)
      && saysIt(rendererShape, 'dash.projects.urlLocal', /^LOCAL$/)
      && saysIt(rendererShape, 'dash.projects.urlLan', /^LAN$/));

    // The splash robot is a BACKGROUND on a box that grows downward, so the box
    // uncovers a stationary image rather than stretching one. background-size
    // must stay fixed — cover or contain would squash him as the box grows,
    // which is the whole thing this avoids.
    const splashCss = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/styles.css'), 'utf8');
    const splashHtml = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
    const splashBlock = splashCss.slice(splashCss.indexOf('.splash-robot {'),
                                        splashCss.indexOf('.brand-row {'));
    // The size comes from a variable now, so the splash and a busy tile can
    // share the reveal at different sizes. What matters is unchanged: the
    // background is a fixed size, not one that tracks the growing box.
    check('the robot is a fixed-size background, not a scaled one',
      /background-size: var\(--reveal-size\) var\(--reveal-size\)/.test(splashBlock)
      && !/background-size: *(cover|contain)/.test(splashBlock));
    check('the reveal loops', /animation: robot-reveal [\d.]+s [a-z-]+ infinite/.test(splashBlock));
    // The outer box holds full height so the text below does not move as the
    // inner one grows.
    check('the reveal does not push the text below it around',
      /\.splash-robot \{[^}]*height: 190px/.test(splashBlock));
    check('reduced motion shows the whole robot',
      /prefers-reduced-motion: reduce/.test(splashBlock) && /height: 190px/.test(splashBlock));
    // The splash has no spinner: two "working on it" signals compete.
    check('the splash has no spinner beside the robot',
      !/loading-spinner large/.test(splashHtml));

    // The window title is what shows in the taskbar and alt-tab, where a
    // subtitle competes for the space the name needs.
    check('the window is titled just Zeltro',
      /<title>Zeltro<\/title>/.test(splashHtml));

    // Electron's default window background is WHITE and shows on any frame the
    // page has not painted — which is what was flashing during the splash.
    const mainForBg = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    check('the window has an explicit dark background',
      /backgroundColor: '#[0-9a-f]{6}'/i.test(mainForBg));

    // A bright gradient behind white text is close to unreadable; the other
    // themes use darker fills where white is right, so this is scoped.
    check('Create with AI reads as black on the bright themes',
      /:root\[data-theme="zeltro"\] \.header-actions \.btn-create/.test(splashCss));
    // .btn-create is also the tile's Modify with AI, a transparent outline
    // button — an unscoped rule beat the one giving it its colour and forced
    // black onto a see-through background.
    check('the tile buttons keep their own colour',
      !/:root\[data-theme="(zeltro|matrix)"\] \.btn-create[ ,{]/.test(splashCss));

    // Dictation has two settings and they pick between four models. Whisper
    // ships an English-only variant and a multilingual one at each size — not a
    // model per language — so the choice is English or not, and the .en model is
    // the same download while being better at English.
    const dictModels = await win.evaluate(() => {
      const before = [localStorage.getItem('zeltro-dictation-quality'),
                      localStorage.getItem('zeltro-dictation-multilingual')];
      const out = {};
      for (const q of ['good', 'best']) {
        for (const m of ['off', 'on']) {
          localStorage.setItem('zeltro-dictation-quality', q);
          localStorage.setItem('zeltro-dictation-multilingual', m);
          out[`${q}-${m === 'on' ? 'multi' : 'en'}`] = window.__dictationModelId();
        }
      }
      // Restore, so this does not decide what the rest of the run uses.
      if (before[0] === null) localStorage.removeItem('zeltro-dictation-quality');
      else localStorage.setItem('zeltro-dictation-quality', before[0]);
      if (before[1] === null) localStorage.removeItem('zeltro-dictation-multilingual');
      else localStorage.setItem('zeltro-dictation-multilingual', before[1]);
      return out;
    });
    check('each quality and language pair selects the right model',
      dictModels['good-en'] === 'Xenova/whisper-base.en'
      && dictModels['good-multi'] === 'Xenova/whisper-base'
      && dictModels['best-en'] === 'Xenova/whisper-small.en'
      && dictModels['best-multi'] === 'Xenova/whisper-small',
      JSON.stringify(dictModels));

    // Greyed rather than hidden: hiding it meant the compose box quietly had a
    // different set of buttons depending on a setting three tabs away, and
    // nothing on screen said the feature existed.
    const micSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    const micBlock = micSrc.slice(micSrc.indexOf('function refreshMicButtons'),
                                 micSrc.indexOf('function refreshMicButtons') + 900);
    check('the mic button is disabled rather than hidden when dictation is off',
      /button\.disabled = !ready/.test(micBlock) && !/style\.display = show/.test(micBlock));
    check('the disabled mic says where to turn dictation on',
      micBlock.includes("tr('flow.dictation.offTitle')") && /turn it on in Settings/.test(enCat['flow.dictation.offTitle'] || ''));

    // Starting a project blocks its own tile, not the window. Everything else
    // on the dashboard stays usable, and the thing that is working is the thing
    // that looks like it.
    const tileBusy = await win.evaluate(async () => {
      const p = window.__visibleProjects()[0]?.name;
      if (!p) return null;
      window.setTileBusy(p, 'Starting…');
      await new Promise((r) => setTimeout(r, 300));
      const card = document.querySelector(`.project-card[data-project="${CSS.escape(p)}"]`);
      const busy = card?.querySelector('.tile-busy');
      const cr = card?.getBoundingClientRect(), br = busy?.getBoundingClientRect();
      const out = {
        scopedToCard: Boolean(cr && br && br.width <= cr.width + 1 && br.height <= cr.height + 1),
        fullScreen: getComputedStyle(document.getElementById('loading-overlay')).display,
        ownButtonsOff: [...card.querySelectorAll('.card-foot button')].every((b) => b.disabled),
        othersUsable: [...document.querySelectorAll('.project-card[data-project]')]
          .filter((c) => c.dataset.project !== p)
          .every((c) => ![...c.querySelectorAll('button')].every((b) => b.disabled)),
        robot: Boolean(busy?.querySelector('.robot-reveal'))
      };
      window.clearTileBusy(p);
      out.clears = !document.querySelector('.tile-busy');
      return out;
    });
    if (tileBusy) {
      check('a busy tile covers only its own card', tileBusy.scopedToCard, JSON.stringify(tileBusy));
      check('starting a project does not block the window', tileBusy.fullScreen === 'none');
      check('a busy tile disables its own buttons and nothing else',
        tileBusy.ownButtonsOff && tileBusy.othersUsable, JSON.stringify(tileBusy));
      check('the busy tile shows the robot rather than a spinner', tileBusy.robot);
      check('clearing removes the overlay', tileBusy.clears);
    }

    // A throw must not leave a tile blocked for the rest of the session with its
    // own buttons dead and nothing to un-stick it.
    const busySrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    for (const fn of ['startProject', 'stopProject', 'disableProject', 'enableProject']) {
      const body = busySrc.slice(busySrc.indexOf(`async function ${fn}`),
                                busySrc.indexOf(`async function ${fn}`) + 1200);
      check(`${fn} clears its tile even if the command throws`,
        /finally \{\s*clearTileBusy/.test(body), 'expected the clear in a finally');
    }

    // --- General settings ---------------------------------------------------
    await win.evaluate(() => {
      // Not closeModal(): that closes the one the app considers current, and an
      // earlier section can leave a different one showing whose overlay covers
      // the header.
      document.querySelectorAll('.modal.show').forEach((m) => m.classList.remove('show'));
    });
    await win.waitForTimeout(300);
    await win.click(t('settings-open'), { force: true });
    await win.waitForTimeout(500);
    await win.click(t('settings-tab-general'));
    await win.waitForTimeout(300);

    const generalPanel = await win.evaluate(() => ({
      update: !!document.querySelector('[data-settings-panel="general"] [data-testid="auto-update-check"]'),
      warn: !!document.querySelector('[data-settings-panel="general"] [data-testid="warn-unreachable-hosts"]'),
      // Behaviour is not appearance; the update setting used to live there.
      strayInAppearance: !!document.querySelector('[data-settings-panel="appearance"] [data-testid="auto-update-check"]')
    }));
    check('General holds the app-wide settings',
      generalPanel.update && generalPanel.warn && !generalPanel.strayInAppearance,
      JSON.stringify(generalPanel));

    // The toggle has to actually suppress the banner, not just store a value —
    // a preference that changes nothing is worse than none.
    const bannerToggle = await win.evaluate(async () => {
      const shown = () => !!document.querySelector('[data-testid="host-errors"]');
      window.setWarnUnreachableHosts(false);
      await new Promise((r) => setTimeout(r, 200));
      const off = shown();
      window.setWarnUnreachableHosts(true);
      await new Promise((r) => setTimeout(r, 200));
      return { off, on: window.__warnUnreachableHosts() };
    });
    check('turning the warning off hides the unreachable-host banner',
      bannerToggle.off === false && bannerToggle.on === true, JSON.stringify(bannerToggle));

    // The window is Zeltro. "Zeltro CLI" is the other program, and naming this
    // one after it was a leftover from when the GUI was a thin front end.
    const shell = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
    check('the header and splash name the app, not the CLI',
      /<h1>Zeltro<\/h1>/.test(shell) && /Loading Zeltro<\/h2>/.test(shell)
      && !/Zeltro CLI<\/(h1|h2)>/.test(shell));

    await win.evaluate(() => window.closeModal());
    await win.waitForTimeout(200);

    // --- Branding -----------------------------------------------------------
    //
    // The places where a wrong product name is silent rather than obvious.
    const brandFs = require('fs'), brandPath = require('path');
    const ROOT_B = require('./helpers').ROOT;
    const readSrc = (f) => brandFs.readFileSync(brandPath.join(ROOT_B, f), 'utf8');

    const branding = readSrc('src/branding.ts');
    const binName = (branding.match(/CLI_BIN = '([^']+)'/) || [])[1];
    check('the branding module names the CLI binary', Boolean(binName), String(binName));

    // One name only: no file the repo tracks mentions any other product name
    // for Zeltro, in code, comments, docs or tests. Built from parts so this
    // file does not trip its own check.
    {
      const retired = new RegExp(['po', 'dium'].join(''), 'i');
      const tracked = require('child_process').execFileSync('git', ['ls-files'], { cwd: ROOT_B })
        .toString().split('\n').filter((f) => f && !/\.(png|jpe?g|ico|icns|gif|woff2?|ttf|zst|gz)$/i.test(f));
      const strays = [];
      for (const f of tracked) {
        if (retired.test(f)) { strays.push(f); continue; }
        let text = '';
        try { text = readSrc(f); } catch { continue; }
        text.split('\n').forEach((line, n) => { if (retired.test(line)) strays.push(`${f}:${n + 1}`); });
      }
      check('Zeltro has one name: no tracked file mentions another', strays.length === 0, strays.slice(0, 6).join(' | '));
    }

    // --- Model listing ----------------------------------------------------
    //
    // Deliberately no assertion that a real endpoint returns models: that would
    // make the suite fail when the network is down, which says nothing about
    // this code. The reachable cases are verified by hand (OpenRouter answers
    // with 414 models and no key); what is pinned here is that failure is quiet
    // and the mechanism is right.
    const badEndpoints = await app.evaluate(async ({ ipcMain }) => {
      const out = {};
      for (const [k, url] of [['garbage', 'not-a-url'],
                              ['unreachable', 'http://127.0.0.1:1/v1'],
                              ['empty', '']]) {
        out[k] = await ipcMain._invokeHandlers.get('list-models')({}, url, '');
      }
      return out;
    });
    check('an unusable model endpoint returns nothing rather than throwing',
      Object.values(badEndpoints).every((r) => Array.isArray(r.models) && r.models.length === 0),
      JSON.stringify(badEndpoints));

    const modelSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const modelBlock = modelSrc.slice(modelSrc.indexOf("ipcMain.handle('list-models'"),
                                      modelSrc.indexOf("// Qwen Code wants Node 22+"));
    // The previous version used the http module only, so every https endpoint
    // failed silently and the field fell back to free text with no explanation.
    check('model listing can reach https endpoints, not just http',
      /https :/.test(modelSrc.slice(modelSrc.indexOf('function fetchJson'), modelSrc.indexOf('function fetchJson') + 600))
      || /\? https :/.test(modelSrc.slice(modelSrc.indexOf('function fetchJson'), modelSrc.indexOf('function fetchJson') + 600)));
    // Two shapes, because Ollama does not serve /v1/models and most others do
    // not serve /api/tags.
    check('both the Ollama and OpenAI-compatible shapes are tried',
      /api\/tags/.test(modelBlock) && /v1\/models/.test(modelBlock));
    // Anthropic authenticates with x-api-key, so a bearer token just 401s.
    check('Anthropic gets its own auth header rather than a bearer token',
      /x-api-key/.test(modelBlock) && /anthropic-version/.test(modelBlock));

    // --- Updates ----------------------------------------------------------
    await win.evaluate(() => window.closeModal());
    await win.waitForTimeout(200);

    // The About window is gone entirely, not just unlinked.
    const htmlNoAbout = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
    check('the About window is removed, not merely hidden',
      !/about-modal|about-open/.test(htmlNoAbout));

    // Both Zeltro repos are source checkouts, so an update is a git pull. The
    // check must be read-only — it fetches remote refs and never touches a
    // working tree, because running it should not be able to change anything.
    const updates = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('check-updates')({}));
    check('the update check finds the GUI checkout it is running from',
      updates.some((r) => r.id === 'gui' && r.branch),
      JSON.stringify(updates.map((r) => `${r.id}:${r.branch}`)));
    check('each repo reports how far behind and ahead it is',
      updates.every((r) => typeof r.behind === 'number' && typeof r.ahead === 'number'),
      JSON.stringify(updates.map((r) => `${r.id} -${r.behind}/+${r.ahead}`)));

    const updateSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const updateBlock = updateSrc.slice(updateSrc.indexOf("ipcMain.handle('update-repo'"),
                                        updateSrc.indexOf("ipcMain.handle('get-platform-capabilities'"));
    // A pull over uncommitted work can destroy it, and which of commit, stash or
    // discard is right is a human decision.
    check('an update refuses to pull over uncommitted changes',
      /status', '--porcelain'/.test(updateBlock) && /uncommitted/i.test(updateBlock));
    // --ff-only so divergence stops cleanly instead of leaving a conflicted tree
    // for someone else to unpick.
    check('an update cannot produce a merge or a conflicted tree',
      /--ff-only/.test(updateBlock));
    check('a failed pull surfaces git\'s own message',
      /pulled\.out/.test(updateBlock));

    // dist/ is gitignored, so a pull brings new SOURCE and leaves the built
    // output alone. Saying only "updated" reads as "you are running it now",
    // which is false until the launcher rebuilds on the next start.
    const runUpdateBlock = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    check('a successful update says a restart is needed',
      runUpdateBlock.includes("tr('flow.updates.restartToUse'")
      && /Restart Zeltro to use it/.test(enCat['flow.updates.restartToUse'] || ''));

    // --- Reachability -----------------------------------------------------
    //
    // A remote project's own addresses are useless from here. local_url is
    // http://<name>, resolved through the REMOTE host's /etc/hosts, and lan_url
    // is that host's view of its own network — on EC2 the private VPC address,
    // unroutable from anywhere else. Only external_port travels.
    const urlComposition = await win.evaluate(() => {
      // Synthetic, so the assertion does not depend on which hosts happen to be
      // configured or which projects happen to be running.
      const remote = { name: 'r', status: 'running', hostId: 'probe-host', port: 8080,
                       localUrl: 'http://r', lanUrl: 'http://10.0.0.5:8080', portMapped: true };
      const local  = { name: 'l', status: 'running', hostId: 'local', port: 99,
                       localUrl: 'http://l', lanUrl: 'http://192.168.1.6:99', portMapped: true };
      const hrefs = (p) => (window.__projectUrls(p).match(/>([^<]+)<\/a>/g) || [])
        .map((m) => m.replace(/>|<\/a>/g, ''));
      return { remote: hrefs(remote), local: hrefs(local) };
    });
    // No profile with that id exists, so a remote project must render NOTHING
    // rather than falling back to an address that cannot work.
    check('a remote project does not fall back to its own lan_url',
      !urlComposition.remote.some((u) => u.includes('10.0.0.5')),
      JSON.stringify(urlComposition.remote));
    check('a local project keeps both of its own addresses',
      urlComposition.local.length === 2 && urlComposition.local.some((u) => u.includes('192.168.1.6')),
      JSON.stringify(urlComposition.local));

    // The probe must separate "nothing answered" from "the network said no":
    // only one of them points at a firewall rule.
    const refused = await app.evaluate(async ({ ipcMain }) => {
      const t0 = Date.now();
      // Port 1 on loopback: refused immediately, with an RST.
      const r = await ipcMain._invokeHandlers.get('check-project-url')({}, '127.0.0.1:1', 2500);
      return { ...r, ms: Date.now() - t0 };
    });
    check('a refused connection is not reported as a timeout',
      refused.code === 0 && !refused.timedOut && refused.ms < 1500,
      JSON.stringify(refused));

    // And the click path must use a short timeout, because a blocked port is
    // the slow failure and the user is waiting on it.
    const clickSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    const openBlock = clickSrc.slice(clickSrc.indexOf('async function openProjectUrl'),
                                     clickSrc.indexOf('async function openProjectUrl') + 2000);
    check('the click probe uses a short timeout, not the default',
      /check-project-url', address, 2500/.test(openBlock));
    check('a timeout and a refusal produce different explanations',
      /probe\.timedOut/.test(openBlock)
      && openBlock.includes("'dash.projects.urlTimedOut'") && /security group/.test(enCat['dash.projects.urlTimedOut'] || '')
      && openBlock.includes("'dash.projects.urlUnreachable'") && /asleep/.test(enCat['dash.projects.urlUnreachable'] || ''));

    // --- Host filter ------------------------------------------------------
    const hostFilterBehaviour = await win.evaluate(() => {
      const all = window.__allProjects();
      const hosts = [...new Set(all.map((p) => p.hostId))];
      const target = hosts[0];
      window.setHostFilter(target);
      const shown = window.__visibleProjects();
      const out = {
        target,
        allFromTarget: shown.every((p) => p.hostId === target),
        // Counts beside the other controls must describe what those controls
        // would actually show, not the whole unfiltered set.
        runLabel: document.querySelector('[data-testid="filter-run"] option')?.textContent || ''
      };
      window.resetFilters();
      return out;
    });
    check('filtering by host shows only that host\'s projects',
      hostFilterBehaviour.allFromTarget, JSON.stringify(hostFilterBehaviour));
    check('resetting filters clears the host filter too',
      await win.evaluate(() => window.__hostFilter()) === '');

    // A persisted filter naming a host whose profile was deleted would hide
    // everything with nothing on screen explaining why.
    const staleHost = await win.evaluate(() => {
      window.setHostFilter('local');
      const forced = 'a-host-that-no-longer-exists';
      // Simulate the persisted value directly, as loading would.
      window.setHostFilter(forced);
      return { stored: window.__hostFilter() };
    });
    check('a filter naming an unknown host is refused rather than hiding everything',
      staleHost.stored === '', JSON.stringify(staleHost));

    // --- Tile filters ----------------------------------------------------
    if (expectedProjects > 0) {
      console.log('\nfilters');
      const tiles = () => win.locator('#projects-grid .project-card:not(.placeholder)').count();
      const allTiles = await tiles();
      // A folder project has nothing to start, so it is neither (isStopped).
      const folderTiles = await win.evaluate(() => window.__visibleProjects().filter((p) => p.kind === 'folder').length);

      await win.evaluate(() => window.setRunFilter('running'));
      const runningTiles = await tiles();
      await win.evaluate(() => window.setRunFilter('stopped'));
      const stoppedTiles = await tiles();
      // Every project but a folder is one or the other, so the two halves must
      // account for the rest — a tile lost by both filters would be invisible.
      check('running and stopped partition the project list (folders aside)',
        runningTiles + stoppedTiles + folderTiles === allTiles,
        `${runningTiles} + ${stoppedTiles} + ${folderTiles} folders != ${allTiles}`);
      // `running` above is the LOCAL host's list. With several hosts the grid
      // legitimately shows more, so compare against what the app holds — which
      // the union check above has already tied back to the hosts themselves.
      const runningEverywhere = await win.evaluate(() =>
        window.__allProjects().filter((p) => p.status === 'running' && !window.isDisabled(p)).length);
      check('the running filter matches every running project the grid holds',
        runningTiles === runningEverywhere, `${runningTiles} vs ${runningEverywhere}`);

      await win.evaluate(() => window.setRunFilter('all'));

      // Each emoji chip's count must equal the tiles it leaves on screen.
      const chips = await win.locator('#project-filters .emoji-chip').evaluateAll((els) =>
        els.map((e) => ({
          emoji: e.getAttribute('data-testid').replace('emoji-filter-', ''),
          count: Number(e.querySelector('.emoji-count')?.textContent || 0),
        })));
      check('emoji chips are rendered', chips.length > 0, `${chips.length} chips`);
      for (const { emoji, count } of chips) {
        await win.evaluate((e) => window.toggleEmojiFilter(e), emoji);
        const shown = await tiles();
        check(`emoji ${emoji} count matches the tiles it shows`,
          shown === count, `chip says ${count}, grid shows ${shown}`);
        await win.evaluate((e) => window.toggleEmojiFilter(e), emoji);
      }

      // A filter that empties the grid must say so. Falling through to the
      // "create your first project" placeholder reads as data loss.
      await win.evaluate(() => { window.setRunFilter('running'); window.toggleEmojiFilter('⛔'); });
      check('an empty result explains itself instead of looking empty',
        await win.locator(t('no-matches')).count() === 1);

      // Sort by last-on. The CLI stamps `last_on` into x-metadata on both start
      // and stop, so it means "last time this was up". Projects predating that
      // have no value and must sort LAST — an absent timestamp is "unknown",
      // not 1970.
      // --- Disabled projects ---------------------------------------------
      //
      // A disabled project is parked, not deleted. It is hidden everywhere
      // except its own filter, which makes that filter the ONLY route back —
      // so the ways this can go wrong are all "the project is unreachable".
      console.log('\ndisabled projects');
      await win.evaluate(() => window.resetFilters());

      const disabledRules = await win.evaluate(() => {
        const name = window.__visibleProjects()[0]?.name;
        const proj = () => window.__allProjects().find((p) => p.name === name);
        const before = window.isDisabled(proj());
        // Only the exact string disables. Everything else means enabled —
        // a project must never be parked because a read returned junk.
        const readings = {};
        for (const v of ['disabled', 'DISABLED', 'enabled', 'paused', '', undefined, null, 'disable']) {
          window.__setMetaStatus(name, v);
          readings[String(v)] = window.isDisabled(proj());
        }
        window.__setMetaStatus(name, undefined);
        return { before, readings };
      });
      check('only the exact string "disabled" disables a project',
        disabledRules.readings['disabled'] === true &&
        ['DISABLED', 'enabled', 'paused', '', 'undefined', 'null', 'disable']
          .every((k) => disabledRules.readings[k] === false),
        JSON.stringify(disabledRules.readings));

      // The Disabled option must exist even at zero. Offering it only when the
      // count is non-zero means disabling your last project hides the control
      // that would bring it back, in the same render that hid the project.
      const runOptions = await win.locator('[data-testid="filter-run"] option')
        .evaluateAll((els) => els.map((e) => e.value));
      check('the Disabled filter is always offered, even at zero',
        runOptions.includes('disabled'), runOptions.join(','));

      // Simulate one being disabled and assert it leaves every other view.
      const hiding = await win.evaluate(() => {
        const all = window.__visibleProjects();
        const name = all[0].name;
        window.__setMetaStatus(name, 'disabled');
        const seenIn = {};
        for (const f of ['all', 'running', 'stopped', 'disabled']) {
          window.setRunFilter(f);
          seenIn[f] = window.__visibleProjects().some((p) => p.name === name);
        }
        window.__setMetaStatus(name, undefined);
        window.resetFilters();
        return { name, seenIn };
      });
      check('a disabled project is hidden from All, Running and Stopped',
        !hiding.seenIn.all && !hiding.seenIn.running && !hiding.seenIn.stopped,
        JSON.stringify(hiding.seenIn));
      check('a disabled project IS visible under the Disabled filter',
        hiding.seenIn.disabled, JSON.stringify(hiding.seenIn));

      // Its card must not offer actions the CLI will refuse, but keeps Enable;
      // Trash is in the project's panel with its other controls (Nov 2026).
      const tileActions = await win.evaluate(async () => {
        const name = window.__visibleProjects()[0].name;
        window.__setMetaStatus(name, 'disabled');
        window.setRunFilter('disabled');
        window.renderProjects();
        await new Promise((r) => setTimeout(r, 200));
        const card = document.querySelector('[data-testid="disabled-card"]');
        const buttons = card ? [...card.querySelectorAll('button')]
          .map((b) => (b.getAttribute('aria-label') || b.textContent).split(' — ')[0].trim()) : [];
        window.__setMetaStatus(name, undefined);
        window.resetFilters();
        window.renderProjects();
        return buttons;
      });
      check('a disabled tile offers no Start, Modify with AI or Edit',
        !tileActions.some((b) => /Start|Modify with AI|^Edit$/.test(b)), tileActions.join('|'));
      check('a disabled card keeps Enable',
        tileActions.includes('Enable'), tileActions.join('|'));

      // Clear the filter the previous check left on, or this reads an empty
      // list and "no project carries last_on" is true for the wrong reason.
      await win.evaluate(() => window.resetFilters());
      await win.evaluate(() => window.setSortKey('last-on'));
      await win.waitForTimeout(200);
      const lastOnOrder = await win.evaluate(() =>
        window.__visibleProjects().map((p) => ({ name: p.name, last_on: p.last_on || '' })));
      const localNames = (statusJson.projects || []).map((p) => p.name);
      const withStamp = lastOnOrder.filter((p) => p.last_on);
      const firstBlank = lastOnOrder.findIndex((p) => !p.last_on);

      // How many projects SHOULD have one is a fact about the compose files, so
      // read it from the main process. Without this the "skipping" branch below
      // is indistinguishable from the metadata path being broken.
      // Straight from the same status JSON the GUI parses — metadata arrives
      // with operational state now, so there is no second source to reconcile.
      // Disabled projects are hidden by design, so counting their timestamps
      // against the visible list would compare two different populations.
      // statusJson is the LOCAL host only; the list spans every host. Count the
      // same population on both sides or this compares two different things.
      const stampedOnDisk = (statusJson.projects || [])
        .filter((p) => p.metadata?.last_on && p.metadata?.status !== 'disabled')
        .map((p) => p.name);
      const lastOnLocal = lastOnOrder.filter((p) => p.last_on && localNames.includes(p.name));

      check('every last_on on disk reaches the project list',
        lastOnLocal.length === stampedOnDisk.length,
        `${stampedOnDisk.length} on disk (local), ${lastOnLocal.length} local entries in the list`);

      if (withStamp.length > 0) {
        check('projects with a last_on sort ahead of those without',
          firstBlank === -1 || firstBlank >= withStamp.length,
          `${withStamp.length} stamped, first blank at ${firstBlank}`);
        const stamps = withStamp.map((p) => p.last_on);
        check('last_on sorts most-recent first',
          stamps.every((v, i) => i === 0 || stamps[i - 1] >= v), stamps.join(' '));
        // ISO-8601 UTC was agreed precisely so lexical order is chronological.
        check('last_on is the agreed ISO-8601 UTC shape',
          stamps.every((v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v)),
          stamps[0]);
      } else {
        console.log('  – no project carries last_on yet; skipping order check');
      }

      await win.evaluate(() => window.resetFilters());
      check('reset restores every tile', await tiles() === allTiles);
    }

    // --- Service manager -------------------------------------------------
    console.log('\nservice manager');
    // A tab of Settings now, not a window of its own off the dashboard.
    await win.evaluate(() => window.showServiceManager());
    await win.waitForSelector('#settings-modal.show', { timeout: 8000 });
    await win.waitForSelector('#service-manager-list', { state: 'visible', timeout: 8000 });
    // Wait for the rows themselves rather than a fixed delay. The list is filled
    // asynchronously, and on a machine with an unreachable host configured the
    // app can be busy for ten seconds waiting out that handshake — which made a
    // fixed 800ms wait pass alone and fail in a full run.
    await win.waitForSelector('#service-manager-list .service-row', { timeout: 20000 });

    const managerRows = await win.evaluate(() =>
      [...document.querySelectorAll('#service-manager-list .service-row')]
        .map((r) => r.getAttribute('data-testid') || '')
        .filter(Boolean)
        .map((id) => id.replace('service-row-', '')));
    check('the manager lists every optional service',
      managerRows.length === 9, `${managerRows.length}: ${managerRows.join(',')}`);
    check('the manager omits the always-on services',
      !managerRows.some((n) => ['redis', 'memcached', 'mailhog'].includes(n)),
      managerRows.join(','));

    // A database another project points at must not be disableable — nothing in
    // the CLI stops it, and the project simply fails to connect afterwards.
    const guard = await win.evaluate(async () => {
      const inUse = await require('electron').ipcRenderer.invoke('get-services-in-use');
      const locked = [...document.querySelectorAll('#service-manager-list .service-row.locked')]
        .map((r) => r.getAttribute('data-testid').replace('service-row-', ''));
      const disabledButtons = [...document.querySelectorAll('#service-manager-list button[disabled]')]
        .map((b) => b.getAttribute('data-testid'));
      return { inUse, locked, disabledButtons };
    });
    // Every service reported in use AND currently enabled must be locked.
    const enabledNow = await win.evaluate(() =>
      [...document.querySelectorAll('#service-manager-list .service-state.on')]
        .map((e) => e.closest('.service-row').getAttribute('data-testid').replace('service-row-', '')));
    // The guard must not pass vacuously. It did: in-use was computed by scanning
    // docker-compose.yaml for service hostnames, but a project names its
    // database in .env — 12 of the 15 projects on this machine declare
    // DB_HOST=zeltro-mariadb there and every one was missed. With in-use always
    // empty, `shouldLock` was empty and `.every()` on an empty array is true.
    //
    // So establish independently, from disk, what the answer should be.
    // Read from the test process: `require` is not defined inside app.evaluate,
    // which injects the electron module and nothing else.
    const projectsDir = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-projects-dir')({}));
    let dbUsersOnDisk = 0;
    {
      const fsD = require('fs'), pathD = require('path');
      for (const proj of fsD.readdirSync(projectsDir)) {
        try {
          const env = fsD.readFileSync(pathD.join(projectsDir, proj, '.env'), 'utf8');
          // Any prefix: the shared containers are named by the machine's
          // SERVICE_PREFIX. Looking for one fixed name could report "nothing
          // to find", the vacuous state this check exists to refuse.
          if (/^DB_HOST=[a-z0-9]+-mariadb/m.test(env)) dbUsersOnDisk++;
        } catch { /* no .env */ }
      }
    }

    if (dbUsersOnDisk > 0) {
      check('the in-use guard actually finds the projects using a service',
        (guard.inUse?.mysql || []).length > 0,
        `${dbUsersOnDisk} projects declare DB_HOST on disk, guard found ${(guard.inUse?.mysql || []).length}`);
    } else {
      check('the in-use guard has something to find on this machine', false,
        'no project declares DB_HOST — this check cannot prove anything here');
    }

    const shouldLock = Object.keys(guard.inUse || {}).filter((s) => enabledNow.includes(s));
    check('a service a project depends on cannot be disabled from here',
      shouldLock.every((s) => guard.locked.includes(s)),
      `in use+enabled=${shouldLock.join(',')} locked=${guard.locked.join(',')}`);

    // A hostname inside a comment must not count. Found on a real remote box: a
    // compose comment reading "still resolved zeltro-mariadb ... by name" made
    // the guard claim two projects depended on MariaDB, which would have blocked
    // disabling a service nothing used.
    const guardSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    check('the in-use guard ignores hostnames mentioned in comments',
      /mentionedOutsideAComment/.test(guardSrc) && /\^\[\^#\]\*/.test(guardSrc),
      'expected comment-aware matching on both the local and remote paths');

    // Toggling pulls an image and starts a container. Without visible feedback
    // the row sits unchanged and the click looks like it did nothing — which is
    // how it read before, and why people clicked twice.
    const busy = await win.evaluate(async () => {
      const row = document.querySelector('#service-manager-list .service-row');
      const slug = row.getAttribute('data-testid').replace('service-row-', '');
      window.setServiceRowBusy(slug, 'Starting…');
      const overlay = row.querySelector('.service-row-busy');
      const box = overlay ? overlay.getBoundingClientRect() : null;
      const rowBox = row.getBoundingClientRect();
      const state = {
        present: !!overlay,
        // It has to actually cover the row, not sit collapsed in a corner.
        covers: !!box && box.width >= rowBox.width - 2 && box.height >= rowBox.height - 2,
        buttonsDisabled: [...row.querySelectorAll('button')].every((b) => b.disabled),
        spins: !!overlay?.querySelector('.loading-spinner')
      };
      overlay?.remove();
      row.classList.remove('busy');
      row.querySelectorAll('button').forEach((b) => (b.disabled = false));
      return state;
    });
    check('toggling a service covers its row while it works',
      busy.present && busy.covers && busy.spins, JSON.stringify(busy));
    check('the row cannot be clicked again while busy', busy.buttonsDisabled);

    // Back to the Status tab, where the service cards are — they only have text
    // to read while their tab is showing.
    await win.evaluate(() => window.showServicesTab('status'));
    await win.waitForTimeout(300);

    // Web UI links belong on the service's own card, not in a detached row of
    // header buttons. The card buttons compared `zeltro-phpmyadmin` against
    // `phpmyadmin` and so had never rendered at all.
    check('the header no longer carries a separate row of web UI links',
      await win.locator('#service-links').count() === 0);

    const cardActions = await win.evaluate(() =>
      [...document.querySelectorAll('#services-grid .service-card')].map((c) => ({
        name: c.querySelector('h3')?.textContent?.trim(),
        running: !!c.querySelector('.status-indicator.running'),
        buttons: [...c.querySelectorAll('button')].map((b) => b.textContent.trim())
      })));
    const runningCards = cardActions.filter((c) => c.running);
    if (runningCards.length > 0) {
      // redis and memcached are always on, so at least one running card must
      // offer its action. Zero actions across every running card is the bug.
      const withActions = runningCards.filter((c) => c.buttons.length > 0);
      check('running service cards offer their actions',
        withActions.length > 0,
        runningCards.map((c) => `${c.name}:${c.buttons.length}`).join(' '));
    }

    // Optional services (minio, meilisearch) must not appear as red "Stopped"
    // cards on a machine that never enabled them — that reads as a broken
    // service rather than an unused feature.
    const optional = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-optional-services')({})
    );
    const servicesText = await win.locator('#services-grid').innerText();
    for (const name of ['minio', 'meilisearch']) {
      const shown = servicesText.toLowerCase().includes(name);
      check(`optional service "${name}" shown only when enabled`,
        shown === optional.includes(name),
        `enabled=${optional.includes(name)}, rendered=${shown}`);
    }

    // Shared Services moved off the dashboard into Settings, and took the
    // separate Manage window with it.
    const dashHtml = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
    check('shared services live in Settings, not on the dashboard',
      /data-settings-panel="services"[\s\S]*id="services-grid"/.test(dashHtml)
      && !/<section class="services">/.test(dashHtml)
      && !/id="service-manager-modal"/.test(dashHtml));

    await win.evaluate(() => window.closeAllModals());
    await win.waitForTimeout(200);

    // --- Install-an-app modal (the step 2 feature) ----------------------
    // Reached through New Project now, so the test walks the same path a user
    // does rather than calling the modal directly.
    console.log('\ninstall app');
    await win.click(t('new-project'));
    await win.waitForSelector('#new-project-modal.show', { timeout: 5000 });

    // With more than one host configured the host step comes first, because both
    // catalogues are read from the chosen machine. Step past it when it appears.
    if (await win.isVisible(t('new-project-host'))) {
      await win.click('#new-project-host .kind-option');
      await win.waitForTimeout(400);
    }
    check('new project opens on the kind choice, not the form',
      await win.isVisible(t('new-project-choice')) &&
      !(await win.isVisible('#new-project-form')));
    await win.click(t('kind-app'));
    await win.waitForSelector('#install-app-modal.show', { timeout: 5000 });
    check('install modal opens', await win.isVisible('#install-app-modal'));
    check('new project modal closed behind it',
      !(await win.isVisible('#new-project-modal')));

    // The install pane used to lose the end of its own output. Streaming was
    // gated on installInProgress, which is cleared the moment the invoke
    // resolves — and the reply travels on a different channel from the stream
    // events, so it can arrive first. The dropped chunk was exactly where the
    // CLI prints the URL, credentials and notes, which is the whole reason the
    // install deliberately does not pass --json-output.
    const rendererSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    const streamHandler = rendererSrc.slice(rendererSrc.indexOf('// Live output from the streamed install'));
    check('install streaming is not gated on the completion flag',
      /installStreamActive/.test(streamHandler.slice(0, 400)) &&
      !/!installInProgress/.test(streamHandler.slice(0, 400)));

    // And the repair path itself: a pane holding a truncated prefix must come
    // back complete once the command's own captured output is available.
    const repaired = await win.evaluate(() => {
      const pane = document.getElementById('install-output');
      const full = 'Waiting...\nApp is ready! (HTTP 200)\n\n  URL: http://app/\n  Credentials: admin/secret\n  Note: read the docs\n';
      pane.textContent = 'Waiting...\nApp is ready! (HTTP 200)\n';
      window.reconcileInstallOutput({ stdout: full });
      const after = pane.textContent;
      pane.textContent = '';
      return { after, restored: after === full };
    });
    check('a truncated install pane is repaired from the captured output',
      repaired.restored, JSON.stringify(repaired.after));

    // Removing a project must not destroy data because a dialog was dismissed.
    //
    // confirm() returns false when the user hits Escape or the window X. The
    // question used to be "keep the database?" with OK = keep, so dismissing it
    // took the destructive branch — and --force-db-delete now drops the
    // project's volumes too, not just its database. The destructive answer has
    // to require a deliberate OK.
    const removeFlags = await win.evaluate(async () => {
      const realConfirm = window.confirm;
      const realInvoke = require('electron').ipcRenderer.invoke;
      const runs = {};

      for (const [label, answers] of [
        ['dismissed', [true, false]],   // proceed with removal, then dismiss
        ['accepted', [true, true]]      // proceed, then explicitly say delete
      ]) {
        let i = 0;
        window.confirm = () => answers[i++];
        // Removal routes through execute-zeltro-on now, so it lands on the
        // project's own machine rather than always locally. The flags being
        // checked are unchanged; only which channel carries them moved.
        //   execute-zeltro-on(hostId, subcommand, args)
        require('electron').ipcRenderer.invoke = async (channel, a, b, c) => {
          if (channel === 'execute-zeltro-on' && b === 'remove') {
            runs[label] = { host: a, args: (c || []).slice() };
            return { code: 1, stdout: '', stderr: 'intercepted by test' };
          }
          return realInvoke(channel, a, b, c);
        };
        await window.removeProject('__test_never_exists__');
      }

      window.confirm = realConfirm;
      require('electron').ipcRenderer.invoke = realInvoke;
      return runs;
    });

    check('dismissing the data prompt preserves the database and volumes',
      (removeFlags.dismissed?.args || []).includes('--preserve-database'),
      JSON.stringify(removeFlags.dismissed));
    check('deleting data requires a deliberate confirmation',
      (removeFlags.accepted?.args || []).includes('--force-db-delete'),
      JSON.stringify(removeFlags.accepted));
    // And it must be aimed at a host, not implicitly at this machine.
    check('removal is routed to a host rather than assumed local',
      typeof removeFlags.accepted?.host === 'string' && removeFlags.accepted.host.length > 0,
      JSON.stringify(removeFlags.accepted));
    // --force is an undocumented alias for --force-db-delete, not "skip
    // prompts". Passing it once deleted databases users had asked to keep.
    check('remove never passes the legacy --force alias',
      !JSON.stringify(removeFlags).includes('"--force"'), JSON.stringify(removeFlags));

    // A notification's type must actually reach its styling. showNotification
    // sets `notification-<type>` while the CSS only matched `.notification.
    // <type>`, so every notification rendered identically — a success and a
    // failure were the same colour and nobody noticed.
    const notifStyles = await win.evaluate(() => {
      const seen = {};
      for (const type of ['success', 'error', 'warning']) {
        const n = window.showNotification(`probe ${type}`, type, 0);
        seen[type] = getComputedStyle(n).borderTopColor;
        n.remove();
      }
      return seen;
    });
    const distinct = new Set(Object.values(notifStyles));
    check('notification types are visually distinct',
      distinct.size === 3, JSON.stringify(notifStyles));

    // Repairing must not duplicate what already arrived.
    const idempotent = await win.evaluate(() => {
      const pane = document.getElementById('install-output');
      const full = 'line one\nline two\n';
      pane.textContent = full;
      window.reconcileInstallOutput({ stdout: full });
      const after = pane.textContent;
      pane.textContent = '';
      return after === full;
    });
    check('repairing a complete pane changes nothing', idempotent);

    // Back returns to the choice instead of dumping the user at the dashboard.
    await win.click(t('install-back'));
    await win.waitForSelector('#new-project-modal.show', { timeout: 5000 });
    check('back returns to the kind choice', await win.isVisible(t('new-project-choice')));
    await win.click(t('kind-app'));
    await win.waitForSelector('#install-app-modal.show', { timeout: 5000 });

    // Catalogue is read from the CLI's apps.json at runtime.
    await win.waitForFunction(
      () => document.querySelectorAll('#install-app-list .app-entry').length > 0,
      null,
      { polling: 250, timeout: 10000 }
    );
    const total = await win.locator('#install-app-list .app-entry').count();
    check('app catalogue loaded from the CLI', total > 50, `${total} apps rendered`);

    const countLabel = await win.textContent('#install-app-count');
    check('app count label reflects catalogue', /\(\d+ apps\)/.test(countLabel || ''), countLabel);

    await screenshot(win, '02-install-picker');

    // Install button starts disabled — nothing selected yet.
    check('install button disabled before selection',
      await win.locator(t('install-submit')).isDisabled());

    // With all 102 apps listed the modal is tall; the footer must stay pinned
    // rather than being pushed below the fold, or the primary action is
    // off-screen until the user happens to filter the list.
    const actionsVisible = await win.locator(t('install-submit')).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.bottom <= window.innerHeight && box.top >= 0 && box.height > 0;
    });
    check('install/cancel buttons stay within the viewport with a full list', actionsVisible);

    // Search narrows the list.
    await win.fill(t('install-search'), 'grafana');
    await win.waitForFunction(
      () => document.querySelectorAll('#install-app-list .app-entry').length < 10,
      null,
      { polling: 250, timeout: 5000 }
    );
    const filtered = await win.locator('#install-app-list .app-entry').count();
    check('search filters the catalogue', filtered > 0 && filtered < total,
      `${filtered} of ${total} after searching "grafana"`);

    // Selecting enables the button and names the app.
    await win.click(t('app-grafana'));
    check('selecting an app enables install',
      await win.locator(t('install-submit')).isEnabled());
    const btnText = await win.textContent(t('install-submit'));
    check('install button names the chosen app', /grafana/i.test(btnText || ''), btnText);

    await screenshot(win, '03-install-selected');

    // A database-fixed app shows its engine; self-contained apps say so.
    await win.fill(t('install-search'), 'actual');
    await win.waitForTimeout(200);
    const selfContained = await win.locator('#install-app-list .app-db-none').count();
    check('self-contained apps are labelled, not offered a database', selfContained > 0);

    await win.click('#install-app-modal .modal-close');
    await win.waitForTimeout(200);

    // --- Create with AI (phase 1 choices, rendered natively) ------------
    //
    // Driven from a FIXTURE, not a live classification: a real
    // `zeltro create --classify-only` is an AI round-trip — slow, costs tokens,
    // and returns different candidates run to run. The contract itself was
    // verified against the real CLI by hand; what matters here is that the GUI
    // renders that contract correctly and never offers a database for an app.
    console.log('\ncreate with ai');
    // Create with AI needs an AI (with none, Continue is off and it says to
    // add one), so a test profile for this section, removed after it.
    const createTestProfile = await win.evaluate(async () => {
      const r = await require('electron').ipcRenderer.invoke('save-ai-profile',
        { name: 'Suite Claude', agent: 'claude', auth: 'subscription', makeDefault: true });
      await loadAiProfiles();
      return r.id;
    });
    // Its agent is taken as ready, so nothing here installs or signs in.
    await win.evaluate(() => { window.__realProfileProblem = profileProblem; profileProblem = async () => ({ message: '' }); });
    await win.click(t('create-ai'));
    await win.waitForSelector('#create-ai-modal.show', { timeout: 5000 });
    check('create modal opens', await win.isVisible('#create-ai-modal'));

    // Input validation, before any AI round-trip is paid for.
    await win.fill(t('create-idea'), '');
    await win.click(t('create-classify'));
    await win.waitForTimeout(500);
    check('an empty idea is rejected without calling the AI',
      ((await win.textContent('#create-idea-error')) || '').length > 0,
      await win.textContent('#create-idea-error'));

    // A leading dash is parsed as a command-line flag. `zeltro create` honours
    // `--`, so classification alone could be made to work — but the same text is
    // later handed to `zeltro ai`, where the AGENT's own CLI parses the dash and
    // `--` only stops Zeltro rejecting it. Half-working is worse than declining.
    await win.fill(t('create-idea'), '-a tracker for guitar pedals');
    await win.click(t('create-classify'));
    await win.waitForTimeout(500);
    const dashErr = await win.textContent('#create-idea-error');
    check('an idea starting with a dash is declined with a reason',
      /dash|flag/i.test(dashErr || ''), dashErr || '<none>');
    await win.fill(t('create-idea'), '');

    const FIXTURE = {
      status: 'success',
      project_name: 'team-process-wiki',
      recommended: 'app',
      customization_requested: false,
      database: { slug: 'mysql', reason: 'Relational docs with concurrent edits.' },
      candidates: [
        { kind: 'app', slug: 'bookstack', display: 'BookStack', reason: 'Purpose-built wiki.', database: 'mysql' },
        { kind: 'app', slug: 'trilium', display: 'Trilium Notes', reason: 'Hierarchical notes.', database: '' },
        { kind: 'framework', slug: 'laravel', display: 'Laravel', reason: 'Custom page models.',
          databases: ['mysql', 'postgres', 'sqlite'] }
      ]
    };

    await win.evaluate((fixture) => {
      // renderClassification() adopts the fixture as the current classification,
      // so the click handlers work exactly as they do after a real classify.
      window.renderClassification(fixture);
      // Drive the real stage transition rather than forcing display, so the
      // footer buttons and hidden stages are exercised too.
      window.setCreateStage('choose');
    }, FIXTURE);

    check('choose stage swaps the footer to the create action',
      await win.isVisible(t('create-confirm')) && !(await win.isVisible(t('create-classify'))));
    check('choose stage hides the idea input', !(await win.isVisible('#create-stage-idea')));

    const candidateCount = await win.locator('#create-candidates .candidate').count();
    check('renders every candidate', candidateCount === 3, `${candidateCount} of 3`);

    const recBadges = await win.locator('#create-candidates .rec-badge').count();
    check('marks exactly one recommendation', recBadges === 1, `${recBadges} badges`);

    // The recommendation is the first candidate of the RECOMMENDED KIND, not
    // simply the first row — same rule the CLI menu uses.
    const badgedSlug = await win.locator('#create-candidates .candidate:has(.rec-badge) .app-slug').textContent();
    check('recommends the first candidate of the recommended kind',
      badgedSlug?.trim() === 'bookstack', badgedSlug || '');

    check('prefills the suggested project name',
      (await win.locator(t('create-name')).inputValue()) === 'team-process-wiki');

    // An app's database is fixed by its installer — never offer a choice.
    await win.click(t('candidate-bookstack'));
    check('app selection hides the database picker',
      !(await win.isVisible('#create-database-group')));
    const fixedText = await win.textContent('#create-fixed-db-text');
    check('app shows its fixed database as information',
      /mysql/i.test(fixedText || '') && /installer/i.test(fixedText || ''), fixedText || '');

    await win.click(t('candidate-trilium'));
    const selfContainedText = await win.textContent('#create-fixed-db-text');
    check('self-contained app says so rather than naming an engine',
      /internally/i.test(selfContainedText || ''), selfContainedText || '');

    // A framework offers only the engines it actually supports, recommended first.
    await win.click(t('candidate-laravel'));
    check('framework selection shows the database picker',
      await win.isVisible('#create-database-group'));
    const engines = await win.locator('#create-database option').evaluateAll((o) => o.map((x) => x.value));
    check('offers only engines the framework supports',
      engines.length === 3 && ['mysql', 'postgres', 'sqlite'].every((e) => engines.includes(e)),
      engines.join(','));
    check('recommended engine is first', engines[0] === 'mysql', engines.join(','));

    await screenshot(win, '06-create-choices');

    // A null project_name means the idea implied no subject — ask, don't invent.
    await win.evaluate((fixture) => {
      window.renderClassification({ ...fixture, project_name: null });
    }, FIXTURE);
    check('empty name when the idea implies none',
      (await win.locator(t('create-name')).inputValue()) === '');
    const nameHelp = await win.textContent('#create-name-help');
    check('prompts for a name instead of inventing one',
      /pick one|does not suggest/i.test(nameHelp || ''), nameHelp || '');

    // Creating shows the CLI's own output. The pane used to exist but was never
    // fed, so a create looked like an empty bar doing nothing. The CLI is
    // stubbed at the IPC boundary: the last chunk arrives AFTER the reply, as it
    // can for real, and must not be dropped.
    await win.click(t('candidate-trilium'));
    await win.fill(t('create-name'), 'e2e-stream-check');
    const streamed = await win.evaluate(async () => {
      const real = ipcRenderer.invoke;
      const send = (data) => ipcRenderer.emit('command-stream-data', {}, { type: 'stdout', data });
      ipcRenderer.invoke = async (channel, ...args) => {
        if (channel === 'ensure-sudo') return true;
        if (channel === 'execute-command-stream') {
          send('\x1b[32mPulling trilium image…\x1b[0m\n');
          setTimeout(() => send('Port 8080 already in use\n'), 150);
          return { code: 1, stdout: 'Pulling trilium image…\nPort 8080 already in use\n', stderr: '' };
        }
        return real.call(ipcRenderer, channel, ...args);
      };
      try {
        await handleCreateFromChoice();
        await new Promise((r) => setTimeout(r, 400));
      } finally {
        ipcRenderer.invoke = real;
      }
      return {
        shown: getComputedStyle(document.getElementById('create-stage-building')).display !== 'none',
        output: document.getElementById('create-output').textContent,
        title: document.getElementById('create-build-title').textContent
      };
    });
    check('creating shows the CLI output as it streams, colour codes stripped',
      streamed.shown && streamed.output.includes('Pulling trilium image') && !streamed.output.includes('\x1b'),
      JSON.stringify(streamed.output));
    check('…including the last line exactly once, even when it arrives after the command ends',
      streamed.output.split('Port 8080 already in use').length === 2, JSON.stringify(streamed.output));
    check('…and a failure says so above the output', /exit 1/.test(streamed.title), streamed.title);
    await screenshot(win, '06b-create-output');

    // Closing the window leaves the create running. A second Create with AI
    // started meanwhile must not hand the first project the second's idea.
    const raced = await win.evaluate(async (fixture) => {
      const realInvoke = ipcRenderer.invoke;
      const realSend = ipcRenderer.send;
      const saved = [];
      let finish;
      ipcRenderer.send = (channel, ...args) => { if (channel !== 'telemetry-event') realSend.call(ipcRenderer, channel, ...args); };
      ipcRenderer.invoke = async (channel, ...args) => {
        if (channel === 'ensure-sudo') return true;
        if (channel === 'project-idea-save') { saved.push(args); return { success: true }; }
        if (channel === 'execute-command-stream') return new Promise((r) => { finish = r; });
        return realInvoke.call(ipcRenderer, channel, ...args);
      };
      try {
        currentIdea = 'first idea';
        renderClassification(fixture);
        selectCandidate(0);
        document.getElementById('create-name').value = 'e2e-first';
        const run = handleCreateFromChoice();
        await new Promise((r) => setTimeout(r, 100));
        closeModal();
        currentIdea = 'second idea';
        createHost = 'somewhere-else';
        finish({ code: 0, stdout: '', stderr: '' });
        await run;
      } finally {
        ipcRenderer.invoke = realInvoke;
        ipcRenderer.send = realSend;
        currentIdea = '';
        createHost = 'local';
        ideaCache.clear();
      }
      return saved;
    }, FIXTURE);
    check('a create keeps its own idea and host even if another starts while it runs',
      raced.length === 1 && raced[0][0] === 'local' && raced[0][1] === 'e2e-first' && raced[0][2] === 'first idea',
      JSON.stringify(raced));
    // The build is a live agent session seeded with the idea. Plain `zeltro ai`
    // is one-off since zeltro-cli 195517b: headless `claude -p`, a blank
    // terminal and no session. That regression shipped once; never again.
    const buildLaunch = await win.evaluate(async () => {
      const real = window.openAgentTerminal;
      let seen = null;
      window.openAgentTerminal = async (options) => { seen = options; };
      try { await openBuildTerminal('e2e-build', 'make a thing', 'local', ''); }
      finally { window.openAgentTerminal = real; }
      return seen && { command: seen.command, args: seen.args, project: seen.project };
    });
    check('the build opens an interactive agent session seeded with the idea, never a headless one',
      !!buildLaunch && buildLaunch.command === 'zeltro'
        && JSON.stringify(buildLaunch.args) === JSON.stringify(['ai', '--interactive', 'make a thing']),
      JSON.stringify(buildLaunch));

    await win.evaluate(() => showCreateWithAI());
    await win.evaluate((fixture) => { renderClassification(fixture); setCreateStage('choose'); }, FIXTURE);

    await win.click('#create-ai-modal .modal-close');
    await win.waitForTimeout(200);

    // Buying starts in the app (Shawn, 2026-09-29/30). The buyer gives only a
    // business name; the license server records the order, answers with a
    // ValorPay payment page and a claim code, and the app opens the page. The
    // app then collects and activates the key itself once the order is paid.
    // No email in the app, and no price.
    {
      const run = (fill, keepOpen = false) => win.evaluate(async ({ f, keep }) => {
        const opened = [];
        const real = window.openUrl;
        window.openUrl = (u) => opened.push(u);
        try {
          showBuyLicense();
          await new Promise((r) => setTimeout(r, 200));
          for (const [id, v] of Object.entries(f)) document.getElementById(id).value = v;
          await continueToPayment();
          await new Promise((r) => setTimeout(r, 200));
          const modal = document.getElementById('buy-license-modal');
          const vis = (id) => getComputedStyle(document.getElementById(id)).display !== 'none';
          return { opened, form: vis('buy-form'), done: vis('buy-opened'), fallback: vis('buy-fallback'),
            waiting: vis('buy-waiting'), note: vis('buy-note') ? document.getElementById('buy-note').textContent : '',
            doneText: document.getElementById('buy-opened-text').textContent, text: modal.innerText,
            fields: [...modal.querySelectorAll('input')].map((i) => i.id),
            businessError: document.getElementById('buy-business-error').textContent,
            buttons: [...document.querySelectorAll('button[data-i18n="license.panel.buy"]')].map((b) => b.getAttribute('onclick')) };
        } finally { window.openUrl = real; if (!keep) closeAllModals(); }
      }, { f: fill, keep: keepOpen });
      const state = () => win.evaluate(() => require('electron').ipcRenderer.invoke('license-state'));

      const before = received.checkout.length;
      const empty = await run({ 'buy-business': '' });
      check('Buy a license asks only for a business name, and needs one before anything is sent',
        empty.form && empty.businessError && received.checkout.length === before && empty.fields.join() === 'buy-business',
        JSON.stringify({ fields: empty.fields, err: empty.businessError }));
      check('…every Buy button opens it', empty.buttons.length >= 6 && empty.buttons.every((o) => o === 'showBuyLicense()'), empty.buttons.join(' | '));

      const good = await run({ 'buy-business': 'Acme Test Co' });
      const sent = received.checkout[received.checkout.length - 1] || {};
      check('…sends the business name, with this install, to the license server\'s checkout',
        sent.business === 'Acme Test Co' && /^[0-9a-f-]{36}$/.test(sent.install_id || '') && Boolean(sent.app_version)
          && !('email' in sent) && !('claim' in sent), JSON.stringify(sent));
      check('…opens the payment page it answers with, and waits for the payment',
        good.opened.length === 1 && /valorpaytech\.com/.test(good.opened[0]) && good.done && good.waiting,
        JSON.stringify({ opened: good.opened, done: good.done, waiting: good.waiting }));
      const firstOrder = (await state()).pending?.order;
      const stored = require('fs').readFileSync(require('path').join(require('./helpers').testUserDataDir(), 'license.json'), 'utf8');
      check('…remembers the order, with its claim code kept encrypted',
        /^ZL-TEST-/.test(firstOrder || '') && !stored.includes(fakeOrders[firstOrder]?.claim || 'none'), stored.slice(0, 200));

      const ordersBefore = Object.keys(fakeOrders).length;
      await run({ 'buy-business': 'Acme Test Co' });
      const again = received.checkout[received.checkout.length - 1] || {};
      check('…and asking again sends that order back, so no second order is made',
        again.order === firstOrder && again.claim === fakeOrders[firstOrder].claim && Object.keys(fakeOrders).length === ordersBefore,
        JSON.stringify({ order: again.order, n: Object.keys(fakeOrders).length }));

      await win.evaluate(() => refreshLicense());
      await win.evaluate(() => window.showSettings('license'));
      await win.waitForTimeout(400);
      const pendingRow = await win.evaluate(() => ({
        shown: getComputedStyle(document.getElementById('license-pending')).display !== 'none',
        text: document.getElementById('license-pending-text').textContent }));
      check('Settings → License shows the order waiting for payment, with a way to check',
        pendingRow.shown && pendingRow.text.includes(firstOrder) && pendingRow.text.includes('Acme Test Co'), JSON.stringify(pendingRow));
      await win.evaluate(() => closeAllModals());

      // Paid while the buy window is open: the app collects the key itself.
      await run({ 'buy-business': 'Acme Test Co' }, true);
      const claimsBefore = received.claims.length;
      fakeOrders[firstOrder].status = 'paid';
      let activated = false;
      try {
        await win.waitForFunction(() => licenseInfo?.kind === 'licensed' && !document.getElementById('buy-license-modal').classList.contains('show'),
          null, { polling: 250, timeout: 15000 });
        activated = true;
      } catch { /* reported below */ }
      const after = await state();
      const claimSent = received.claims[received.claims.length - 1] || {};
      check('once the order is paid, the app activates the key itself and closes the buy window',
        activated && after.kind === 'licensed' && after.licensee === 'Acme Test Co' && !after.pending,
        JSON.stringify({ activated, kind: after.kind, pending: after.pending }));
      check('…asking with only the order number and its claim code',
        received.claims.length > claimsBefore && Object.keys(claimSent).sort().join() === 'claim,order', JSON.stringify(Object.keys(claimSent)));
      await win.evaluate(() => require('electron').ipcRenderer.invoke('license-remove'));
      await win.evaluate(() => refreshLicense());
      received.license.length = 0;

      // Paid while the buy window was closed: pressing Buy again collects the
      // key instead of starting a second purchase.
      await run({ 'buy-business': 'Beta Co' });
      const beta = (await state()).pending?.order;
      fakeOrders[beta].status = 'paid';
      const ordersBeforeBeta = Object.keys(fakeOrders).length;
      const checkoutsBeforeBeta = received.checkout.length;
      await run({ 'buy-business': 'Beta Co' });
      const afterBeta = await state();
      check('an order paid in the meantime is collected when Buy is pressed again, not bought twice',
        afterBeta.kind === 'licensed' && !afterBeta.pending && Object.keys(fakeOrders).length === ordersBeforeBeta
          && received.checkout.length === checkoutsBeforeBeta, JSON.stringify({ kind: afterBeta.kind, pending: afterBeta.pending }));
      await win.evaluate(() => require('electron').ipcRenderer.invoke('license-remove'));
      await win.evaluate(() => refreshLicense());
      received.license.length = 0;

      // An order that expired, or that the server no longer knows, is dropped.
      await run({ 'buy-business': 'Gamma Co' });
      const gamma = (await state()).pending?.order;
      fakeOrders[gamma].status = 'expired';
      const expired = await win.evaluate(() => require('electron').ipcRenderer.invoke('license-claim'));
      check('an expired order is dropped, so the next Buy starts a fresh one',
        expired.status === 'expired' && !(await state()).pending, JSON.stringify(expired));
      await run({ 'buy-business': 'Delta Co' });
      const delta = (await state()).pending?.order;
      fakeOrders[delta].claim = 'someone-else';
      const wrong = await win.evaluate(() => require('electron').ipcRenderer.invoke('license-claim'));
      check('…and so is one whose claim code the server doesn\'t accept', wrong.status === 'unknown' && !(await state()).pending, JSON.stringify(wrong));

      const busy = await run({ 'buy-business': 'Busy Co' });
      check('…too many requests says to try again shortly, and opens nothing', busy.form && busy.note && busy.opened.length === 0,
        JSON.stringify({ note: busy.note, opened: busy.opened }));

      const down = await run({ 'buy-business': 'Down Co' });
      check('…falls back to the manual payment page when the server can\'t start one', down.fallback && down.opened.length === 0, JSON.stringify(down).slice(0, 160));

      const evil = await run({ 'buy-business': 'Evil Co' });
      check('…and never opens a payment page that is not ValorPay\'s', evil.opened.length === 0 && evil.fallback && !(await state()).pending,
        JSON.stringify(evil.opened));

      check('…with no price shown anywhere in it', ![empty, good, down].some((r) => /\$\s?\d|US\$|99[.,]99/.test(r.text)));
    }

    // This computer's own CLI updates itself too, quietly, on by default in
    // every build (Shawn, Nov 2026); a checkout with commits or edits of its
    // own is left alone.
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        const out = { defaultOn: (await realInvoke.call(ipc, 'local-cli-auto')).on };
        const ran = [];
        let on = true;
        let ahead = 0;
        ipc.invoke = async (ch, ...a) => {
          if (ch === 'local-cli-auto') return { on };
          if (ch === 'cli-host-status' && a[0] === 'local') return { hostId: 'local', kind: 'git', local: 'aaa', remote: 'bbb', behind: 3, dirty: false, ahead };
          if (ch === 'cli-host-update') { ran.push(a[0]); return { ok: true, output: '' }; }
          return realInvoke.call(ipc, ch, ...a);
        };
        const hadLocal = dashboardHosts.some((h) => h.id === 'local');
        if (!hadLocal) dashboardHosts.push({ id: 'local', label: 'This computer' });
        try {
          await autoUpdateLocalCli();
          out.ranWhenOn = ran.slice();
          ran.length = 0; on = false;
          await autoUpdateLocalCli();
          out.ranWhenOff = ran.slice();
          ran.length = 0; on = true; ahead = 2;
          await autoUpdateLocalCli();
          out.ranWhenAhead = ran.slice();
        } finally {
          ipc.invoke = realInvoke;
          if (!hadLocal) dashboardHosts.splice(dashboardHosts.findIndex((h) => h.id === 'local'), 1);
        }
        await realInvoke.call(ipc, 'set-local-cli-auto', true);
        out.savedOn = (await realInvoke.call(ipc, 'local-cli-auto')).on;
        await realInvoke.call(ipc, 'set-local-cli-auto', false);
        out.savedOff = (await realInvoke.call(ipc, 'local-cli-auto')).on;
        return out;
      });
      check('this computer\'s CLI updates itself by default, even when Zeltro runs from source', r.defaultOn === true, JSON.stringify(r));
      check('…a CLI that is behind gets updated; switched off, or with commits of its own, nothing runs',
        JSON.stringify(r.ranWhenOn) === '["local"]' && r.ranWhenOff.length === 0 && r.ranWhenAhead.length === 0, JSON.stringify(r));
      {
        const rendU = require('fs').readFileSync(require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
        check('…and the CLI is never offered in the update banner or badge: it updates itself, without a word',
          /r\.behind > 0 && r\.id !== 'cli' && !\(r\.kind === 'app'/.test(rendU) && /updateStatus\.filter\(\(r\) => r\.behind > 0 && r\.id !== 'cli'\);/.test(rendU)
          && !/showSuccess\(tr\('flow\.updates\.cliAutoUpdated'/.test(rendU));
      }
      check('…and the switch is remembered', r.savedOn === true && r.savedOff === false, JSON.stringify(r));
    }

    // When the AI itself fails (zeltro-cli "agent_failed"), Create with AI shows
    // its real error and offers editing the profile, not "couldn't find a stack".
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        ipc.invoke = async (ch, ...a) => ch === 'classify-idea'
          ? { status: 'error', error: 'agent_failed', message: "Codex: The 'x' model is not supported when using Codex with a ChatGPT account.",
              project_name: null, recommended: 'framework', customization_requested: true, candidates: [] }
          : realInvoke.call(ipc, ch, ...a);
        try {
          showCreateWithAI();
          await new Promise((res) => setTimeout(res, 300));
          createProfileId = 'some-profile';
          document.getElementById('create-idea').value = 'A to-do list';
          await handleClassifyIdea();
          const err = document.getElementById('create-idea-error');
          return { text: err.textContent, button: !!err.querySelector('[data-testid="create-edit-profile"]') };
        } finally {
          ipc.invoke = realInvoke;
          closeAllModals();
        }
      });
      check('when the AI itself fails, Create with AI shows its error and offers editing the profile',
        /not supported when using Codex/.test(r.text) && /Edit this profile/.test(r.text) && r.button, r.text);
    }

    // No complimentary AI credit (Shawn, 2026-10-10): the app never claims or
    // asks for one. With no AI chosen, Create with AI says so and offers
    // choosing one; nothing is set up behind the person's back.
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        const asked = [];
        ipc.invoke = async (ch, ...a) => {
          asked.push(ch);
          if (ch === 'get-ai-caps') return { reachable: true, overrides: true, installed: [], agent: '', gui: true, guiEventAgents: [] };
          return realInvoke.call(ipc, ch, ...a);
        };
        try {
          hostAiCaps.clear();
          createProfileId = ''; createHost = dashboardHosts[0]?.id || 'local';
          await checkCreateReady();
          const w = document.getElementById('create-no-agent');
          return { html: w.innerHTML, asked };
        } finally {
          ipc.invoke = realInvoke;
          hostAiCaps.clear();
          document.getElementById('create-no-agent').style.display = 'none';
        }
      });
      const src = ['src/main.ts', 'src/renderer.ts', 'src/index.html']
        .map((f) => require('fs').readFileSync(require('path').join(require('./helpers').ROOT, f), 'utf8')).join('\n');
      check('there is no complimentary AI credit: nothing claims, asks for or mentions one',
        !/sandbox|starter credit|ZELTRO_HARDWARE_ID/i.test(src) && !r.asked.some((c) => /sandbox/.test(c)), r.asked.join(','));
      check('…with no AI chosen, Create with AI offers choosing one', /data-testid="choose-ai"/.test(r.html), r.html.slice(0, 160));
    }

    // Folder projects (CLI #113): a plain folder with AI sessions, made with
    // `zeltro new folder` or added with `zeltro add`. Fed the CLI's documented
    // status JSON, so this runs whether or not the installed CLI has them yet.
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        const realConfirm = window.confirm;
        const saved = projects.slice();
        const out = {};
        const folderJson = (name, origin, missing) => ({ name, kind: 'folder', origin, path: `/home/me/${name}`, missing,
          folder_exists: !missing, docker_running: false, port_mapped: false, external_port: null, project_ip: null,
          local_url: null, lan_url: null, ping_status: 'not_applicable', http_status: 'not_applicable',
          metadata: { display_name: name, emoji: '📁' } });
        try {
          projects.splice(0, projects.length);
          parseProjectStatusJSON(JSON.stringify({ projects: [
            folderJson('photo-renamer', 'created', false), folderJson('old-scripts', 'added', false), folderJson('gone-folder', 'added', true)
          ] }), 'local', true);
          renderProjects();
          const row = (n) => document.querySelector(`[data-testid="project-row-${n}"]`);
          // The controls are in the project's tab (Nov 2026).
          const tabOf = (n) => { selectProject(projectKey('local', n)); return document.querySelector(`[data-testid="dock-${n}"]`); };
          const ids = (n) => { const d = tabOf(n); const out = [...(d?.querySelectorAll('[data-testid]') || []), ...(row(n)?.querySelectorAll('[data-testid]') || [])]
            .map((e) => e.dataset.testid); closeProjectTab(projectKey('local', n)); return out; };
          out.created = ids('photo-renamer');
          out.added = ids('old-scripts');
          out.missing = ids('gone-folder');
          out.pathText = tabOf('photo-renamer')?.querySelector('.folder-path')?.textContent || '';
          closeProjectTab(projectKey('local', 'photo-renamer'));
          out.missingText = (tabOf('gone-folder')?.textContent || '') + (row('gone-folder')?.textContent || '');
          closeProjectTab(projectKey('local', 'gone-folder'));
          out.dot = row('photo-renamer')?.querySelector('.project-status-dot')?.className || '';
          out.stoppedFilter = projects.filter(isStopped).length;

          // Removing: an added folder is forgotten, a created one goes to the trash.
          const asked = [];
          window.confirm = (q) => { asked.push(q); return true; };
          const calls = [];
          ipc.invoke = async (ch, ...a) => {
            if (ch === 'execute-zeltro-on' && a[1] === 'remove') {
              calls.push(a[2]);
              const added = a[2][0] === 'old-scripts';
              return { code: 0, stdout: JSON.stringify({ action: 'remove_project', kind: 'folder', origin: added ? 'added' : 'created',
                files_deleted: !added, status: 'success' }) };
            }
            if (ch === 'execute-zeltro-on' && a[1] === 'status') return { code: 0, stdout: '{"projects":[]}' };
            return realInvoke.call(ipc, ch, ...a);
          };
          const seed = () => { projects.splice(0, projects.length); parseProjectStatusJSON(JSON.stringify({ projects: [
            folderJson('photo-renamer', 'created', false), folderJson('old-scripts', 'added', false) ] }), 'local', true); };
          seed();
          await removeFolderProject('old-scripts');
          seed();   // removing reloads the list, which the stub answers empty
          await removeFolderProject('photo-renamer');
          out.asked = asked;
          out.removeArgs = calls;

          // Adding: the CLI's error codes become plain sentences on the right field.
          let folders = false;
          ipc.invoke = async (ch, ...a) => {
            if (ch === 'host-supports-folders') return folders;
            if (ch === 'execute-zeltro-on' && a[1] === 'add') {
              return { code: 1, stdout: JSON.stringify({ action: 'add_folder', status: 'error', error: 'already_added', project_name: 'old-scripts' }) };
            }
            return realInvoke.call(ipc, ch, ...a);
          };
          const shownKinds = () => [...document.querySelectorAll('#new-project-choice [data-testid^="kind-"]')]
            .filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.dataset.testid);
          showModal('new-project-modal');
          showProjectKindStep();
          await new Promise((res) => setTimeout(res, 100));
          out.kindsOldCli = shownKinds();
          folders = true;
          showProjectKindStep();
          await new Promise((res) => setTimeout(res, 100));
          out.kinds = shownKinds();
          newProjectHost = 'local';
          await chooseProjectKind('existing');
          out.addFormShown = getComputedStyle(document.getElementById('add-folder-form')).display !== 'none';
          out.browseShown = getComputedStyle(document.getElementById('add-folder-browse')).display !== 'none';
          document.getElementById('add-folder-path').value = '~/old-scripts';
          await addExistingFolder();
          out.addError = document.getElementById('add-folder-path-error').textContent;
          closeAllModals();

          // Opening New Project again, with two machines to choose from: the
          // add-folder form must not stay open under the chooser, and the kinds
          // must not flash while the capabilities load.
          const shown = (id) => getComputedStyle(document.getElementById(id)).display !== 'none';
          const noFolders = ipc.invoke;
          ipc.invoke = async (ch, ...a) => {
            if (ch === 'get-platform-capabilities') {
              return { ...(await realInvoke.call(ipc, ch, ...a)), localZeltro: true, wsl: true };
            }
            return noFolders.call(ipc, ch, ...a);
          };
          const reopening = showCreateProject();
          out.reopenNow = { kinds: shown('new-project-choice'), addForm: shown('add-folder-form') };
          await reopening;
          out.reopenDone = { hosts: shown('new-project-host'), kinds: shown('new-project-choice'), addForm: shown('add-folder-form') };
          closeAllModals();

          // Create with AI: a folder candidate has no database to choose.
          renderClassification({ status: 'success', project_name: 'photo-renamer', recommended: 'folder', customization_requested: true,
            candidates: [{ kind: 'folder', slug: 'folder', display: 'Just a folder', reason: 'A script, not a website.' },
                         { kind: 'framework', slug: 'python', display: 'Python', reason: 'If it grows a web UI.' }] });
          out.candTag = document.querySelector('[data-testid="candidate-folder"] .candidate-tag')?.textContent || '';
          out.candSelected = document.querySelector('[data-testid="candidate-folder"]')?.classList.contains('selected');
          out.dbHidden = getComputedStyle(document.getElementById('create-database-group')).display === 'none';
        } finally {
          ipc.invoke = realInvoke;
          window.confirm = realConfirm;
          projects.splice(0, projects.length, ...saved);
          renderProjects();
          closeAllModals();
        }
        return out;
      });
      check('a folder project shows its folder, not a web address, and no start/stop',
        r.created.includes('modify-photo-renamer') && r.created.includes('open-folder-photo-renamer') && r.created.includes('folder-path-photo-renamer')
        && !r.created.some((t) => /^(start|stop|disable|url)-/.test(t)) && /photo-renamer$/.test(r.pathText) && /folder/.test(r.dot),
        JSON.stringify({ created: r.created, path: r.pathText, dot: r.dot }));
      check('…it is never counted as stopped', r.stoppedFilter === 0, String(r.stoppedFilter));
      check('…a missing added folder says so and can only be forgotten',
        r.missing.includes('trash-gone-folder') && !r.missing.includes('modify-gone-folder') && /not found/i.test(r.missingText),
        JSON.stringify(r.missing));
      check('…removing an added folder only forgets it; a created one goes to the trash',
        /stay where they are/.test(r.asked[0] || '') && /trash/.test(r.asked[1] || '')
        && JSON.stringify(r.removeArgs) === '[["old-scripts","--json-output"],["photo-renamer","--json-output"]]', JSON.stringify(r.asked));
      check('New Project offers a plain folder and adding an existing one',
        ['kind-import', 'kind-framework', 'kind-app', 'kind-folder', 'kind-existing'].every((k) => r.kinds.includes(k)), r.kinds.join(','));
      check('…but not where that host\'s CLI has no folder projects yet',
        r.kindsOldCli.filter((k) => k !== 'kind-describe').join(',') === 'kind-import,kind-framework,kind-app', r.kindsOldCli.join(','));
      check('…adding one browses this computer, and turns the CLI\'s error code into a sentence',
        r.addFormShown && r.browseShown && /already added, as “old-scripts”/.test(r.addError), r.addError);
      check('…and opening New Project again shows only the machine choice, not the last form or the kinds',
        !r.reopenNow.kinds && !r.reopenNow.addForm && r.reopenDone.hosts && !r.reopenDone.kinds && !r.reopenDone.addForm,
        JSON.stringify({ now: r.reopenNow, done: r.reopenDone }));
      check('Create with AI can recommend just a folder, with no database to choose',
        r.candSelected && /no web server or database/i.test(r.candTag) && r.dbHidden, JSON.stringify({ tag: r.candTag, db: r.dbHidden }));
    }

    // Searching the sidebar: filters as you type, by name or display name.
    {
      const r = await win.evaluate(async () => {
        const saved = projects.slice();
        const folder = (name, display) => ({ name, kind: 'folder', origin: 'created', path: `/home/me/${name}`,
          folder_exists: true, docker_running: false, metadata: { display_name: display, emoji: '📁' } });
        const shown = () => window.__visibleProjects().map((p) => p.name).sort().join(',');
        const box = document.getElementById('project-search');
        const type = (v) => { box.value = v; box.dispatchEvent(new Event('input')); return shown(); };
        try {
          resetFilters();
          projects.splice(0, projects.length);
          parseProjectStatusJSON(JSON.stringify({ projects: [folder('shop-invoices', 'Shop Invoices'),
            folder('shop-website', 'Storefront'), folder('photo-renamer', 'Photo Renamer')] }), 'local', true);
          renderProjects();
          const out = { shop: type('SHOP'), twoWords: type('shop web'), display: type('storefront'), none: type('zzz') };
          out.noMatchCard = !!document.querySelector('[data-testid="no-matches"]');
          box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
          out.afterEsc = shown(); out.boxAfterEsc = box.value;
          type('photo');
          box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
          out.selected = window.__selectedProject();
          return out;
        } finally {
          type('');
          projects.splice(0, projects.length, ...saved);
          renderProjects();
        }
      });
      check('the sidebar search filters by name, ignoring case', r.shop === 'shop-invoices,shop-website', r.shop);
      check('…every word has to match', r.twoWords === 'shop-website', r.twoWords);
      check('…the display name counts too', r.display === 'shop-website', r.display);
      check('…no match says so', r.none === '' && r.noMatchCard, JSON.stringify(r));
      check('…Esc clears it', r.boxAfterEsc === '' && r.afterEsc === 'photo-renamer,shop-invoices,shop-website', r.afterEsc);
      check('…Enter opens the first match', r.selected === 'local:photo-renamer', r.selected);
    }

    // Browse uses Zeltro's own folder picker: the system one could open behind
    // the window on Linux. Fed a fake listing so it doesn't depend on the disk.
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        const tree = { '/home/me': ['code', 'notes'], '/home/me/code': ['shop'] };
        ipc.invoke = async (ch, ...a) => {
          if (ch !== 'list-folders') return realInvoke.call(ipc, ch, ...a);
          const p = a[0] || '/home/me';
          if (!tree[p]) return { path: p, parent: '/home/me', home: '/home/me', sep: '/', folders: [], error: 'ENOENT' };
          return { path: p, parent: p === '/home/me' ? '/home' : '/home/me', home: '/home/me', sep: '/', folders: tree[p] };
        };
        const tick = () => new Promise((res) => setTimeout(res, 50));
        const out = {};
        try {
          const input = document.getElementById('add-folder-path');
          input.value = '/no/such/place';
          const done = browseFolderToAdd();
          await tick();
          out.startedHome = document.querySelector('[data-testid="folder-picker-path"]')?.value;
          document.querySelector('[data-testid="folder-picker-row-code"]').dispatchEvent(new MouseEvent('dblclick'));
          await tick();
          document.querySelector('[data-testid="folder-picker-row-shop"]').click();
          out.chosen = document.querySelector('[data-testid="folder-picker-chosen"]')?.textContent;
          document.querySelector('[data-testid="folder-picker-use"]').click();
          await done;
          out.field = input.value;
          out.gone = !document.querySelector('[data-testid="folder-picker"]');
          const again = browseFolderToAdd();
          await tick();
          document.querySelector('[data-testid="folder-picker-list"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
          await again;
          out.afterCancel = input.value;
          input.value = '';
        } finally {
          ipc.invoke = realInvoke;
          document.querySelectorAll('[data-testid="folder-picker"]').forEach((m) => m.remove());
        }
        return out;
      });
      check('Browse opens Zeltro\'s own folder picker, at home when the typed path is gone',
        r.startedHome === '/home/me', JSON.stringify(r));
      check('…double-click opens a folder, click picks one, and the chosen path fills the field',
        r.chosen === 'Selected: /home/me/code/shop' && r.field === '/home/me/code/shop' && r.gone, JSON.stringify(r));
      check('…Esc cancels and leaves the field alone', r.afterCancel === '/home/me/code/shop', r.afterCancel);
    }

    // Renaming a project (CLI #115, `zeltro rename`), from Edit. Fed the CLI's
    // documented JSON, so it runs whether or not the installed CLI has it.
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        const realConfirm = window.confirm;
        const saved = projects.slice();
        const savedSelected = selectedProjectKey;
        const out = {};
        const shopJson = { name: 'shop', kind: 'docker', folder_exists: true, docker_running: true, port_mapped: true,
          external_port: 8001, project_ip: '10.2.0.5', local_url: 'http://localhost:8001', lan_url: null,
          ping_status: 'ok', http_status: 'ok', metadata: { display_name: 'shop', emoji: '🛒' } };
        const seed = () => { projects.splice(0, projects.length);
          parseProjectStatusJSON(JSON.stringify({ projects: [shopJson] }), 'local', true); renderProjects(); };
        let preview = { action: 'rename', status: 'preview', old_name: 'shop', project_name: null, kind: 'docker', running: true,
          volumes: [], images: [], github: { repo: 'me/shop', can_rename: true, reason: null }, in_use: [] };
        let answers = [];
        const calls = [];
        const metadata = [];
        const asked = [];
        window.confirm = (q) => { asked.push(q); return true; };
        ipc.invoke = async (ch, ...a) => {
          if (ch === 'execute-zeltro-on' && a[1] === 'rename') {
            if (a[2].includes('--dry-run')) return { code: 0, stdout: JSON.stringify(preview) };
            calls.push(a[2]);
            return answers.shift();
          }
          if (ch === 'update-project-metadata') { metadata.push([a[0], a[1].display_name, a[2]]); return { success: true }; }
          if (ch === 'execute-zeltro-on' && a[1] === 'status') return { code: 0, stdout: '{"projects":[]}' };
          return realInvoke.call(ipc, ch, ...a);
        };
        const field = () => document.getElementById('edit-project-name');
        const ok = (name) => ({ code: 0, stdout: JSON.stringify({ action: 'rename', status: 'success', old_name: 'shop', project_name: name,
          kind: 'docker', path: `/p/${name}`, was_running: true, restarted: true, volumes_moved: [], ai_history_moved: false,
          github: { repo: null, renamed: false } }) });
        const notice = () => (typeof currentNotification !== 'undefined' && currentNotification?.textContent) || '';
        try {
          // Opening Edit asks the CLI first; the field waits for it.
          seed();
          selectedProjectKey = 'local:shop';
          editProject('shop');
          out.disabledAtOpen = field().disabled;
          await new Promise((res) => setTimeout(res, 50));
          out.enabled = !field().disabled && field().value === 'shop';
          out.githubShown = getComputedStyle(document.getElementById('edit-rename-github-row')).display !== 'none';

          // A new name renames, then the details are saved under the name it got,
          // and the display name that was just the old name follows.
          field().value = 'My Shop';
          document.getElementById('edit-rename-github').checked = true;
          answers = [{ code: 0, stdout: JSON.stringify({ ...JSON.parse(ok('my-shop').stdout), github: { repo: 'me/my-shop', renamed: true } }) }];
          await submitEditProject();
          out.renameArgs = calls.slice();
          out.metadata = metadata.slice();
          out.selected = selectedProjectKey;

          // Something still working inside: asked, then forced.
          seed(); calls.length = 0; metadata.length = 0;
          editProject('shop');
          await new Promise((res) => setTimeout(res, 50));
          field().value = 'store';
          answers = [{ code: 1, stdout: JSON.stringify({ action: 'rename', status: 'error', error: 'in_use', message: 'busy',
            in_use: [{ pid: 4242, name: 'vim' }] }) }, ok('store')];
          await submitEditProject();
          out.forceArgs = calls.slice();
          out.inUseAsked = asked[asked.length - 1] || '';

          // A taken name is a sentence, and nothing else is saved.
          seed(); calls.length = 0; metadata.length = 0;
          editProject('shop');
          await new Promise((res) => setTimeout(res, 50));
          field().value = 'blog';
          answers = [{ code: 1, stdout: JSON.stringify({ action: 'rename', status: 'error', error: 'name_taken', message: 'x' }) }];
          await submitEditProject();
          out.takenNotice = notice();
          out.takenMetadata = metadata.length;

          // A CLI without `rename`: the field stays read-only and says why.
          seed();
          preview = { status: 'error', error: 'unknown_command' };
          editProject('shop');
          await new Promise((res) => setTimeout(res, 50));
          out.oldCli = { disabled: field().disabled, help: document.getElementById('edit-project-name-help').textContent,
            github: getComputedStyle(document.getElementById('edit-rename-github-row')).display };
        } finally {
          ipc.invoke = realInvoke;
          window.confirm = realConfirm;
          projects.splice(0, projects.length, ...saved);
          selectedProjectKey = savedSelected;
          closeAllModals();
          hideLoadingOverlay();
          renderProjects();
        }
        return out;
      });
      check('Edit asks the CLI before the project name can be changed, and offers renaming the GitHub repo where it can',
        r.disabledAtOpen && r.enabled && r.githubShown, JSON.stringify(r));
      check('…a new name runs zeltro rename (cleaned, with --github when ticked) and saves the details under the new name',
        JSON.stringify(r.renameArgs) === '[["shop","my-shop","--json-output","--github"]]'
        && JSON.stringify(r.metadata) === '[["my-shop","my-shop","local"]]' && r.selected === 'local:my-shop',
        JSON.stringify({ args: r.renameArgs, meta: r.metadata, sel: r.selected }));
      check('…something still working inside the project is named, and renaming goes ahead only once confirmed',
        JSON.stringify(r.forceArgs) === '[["shop","store","--json-output"],["shop","store","--json-output","--force"]]'
        && /vim \(4242\)/.test(r.inUseAsked), JSON.stringify(r.forceArgs) + ' ' + r.inUseAsked);
      check('…a taken name says so and saves nothing', /already a project called blog/.test(r.takenNotice) && r.takenMetadata === 0,
        r.takenNotice);
      check('…a CLI without rename keeps the name read-only and says it needs updating',
        r.oldCli.disabled && /newer Zeltro CLI/.test(r.oldCli.help) && r.oldCli.github === 'none', JSON.stringify(r.oldCli));
    }

    // Create with AI on a PC with nowhere to run Zeltro (Windows before WSL
    // setup) offered "the Zeltro CLI on local is too old". It now says what's
    // missing, with the way to set it up; and a host whose CLI doesn't answer
    // is called unreachable, not old.
    {
      const r = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke;
        const savedHosts = dashboardHosts.slice();
        const savedCaps = platformCaps;
        const out = {};
        try {
          dashboardHosts.splice(0, dashboardHosts.length);
          platformCaps = { ...(savedCaps || {}), platform: 'win32', localZeltro: false, remoteOnly: true, wslSupported: true, wsl: false };
          createProfileId = ''; createHost = 'local';
          await checkCreateReady();
          const w = document.getElementById('create-no-agent');
          out.none = { html: w.innerHTML, disabled: document.getElementById('create-classify-btn').disabled };

          dashboardHosts.splice(0, dashboardHosts.length, ...savedHosts);
          ipc.invoke = async (ch, ...a) => ch === 'get-ai-caps'
            ? { reachable: false, overrides: false, installed: null, agent: '', gui: false, guiEventAgents: [], sandbox: null }
            : realInvoke.call(ipc, ch, ...a);
          hostAiCaps.clear();
          out.down = await profileProblem('some-profile', savedHosts[0]?.id || 'local');
        } finally {
          ipc.invoke = realInvoke;
          dashboardHosts.splice(0, dashboardHosts.length, ...savedHosts);
          platformCaps = savedCaps;
          hostAiCaps.clear();
          document.getElementById('create-no-agent').style.display = 'none';
        }
        return out;
      });
      check('Create with AI with no host to run on offers to set Zeltro up, not "CLI too old"',
        /data-testid="create-setup-wsl"/.test(r.none.html) && !/too old/i.test(r.none.html) && r.none.disabled, r.none.html.slice(0, 160));
      check('…and a host whose CLI doesn\'t answer is called unreachable, not old',
        /isn't answering/.test(r.down.message) && !/too old/i.test(r.down.message), r.down.message);
    }

    // A reachable SSH host without Zeltro offers to install it, and the sudo
    // password is asked for in the app, returned once, and not kept.
    {
      const ui = await win.evaluate(async () => {
        const saved = JSON.parse(JSON.stringify(sshProfiles));
        sshProfiles.splice(0, sshProfiles.length, { id: 'host-install-test', label: 'Bare box', host: 'bare.test', port: 22, user: 'me', keyPath: '' });
        sshTestResults['host-install-test'] = { ok: false, stage: 'zeltro', detail: 'not found', missing: true };
        renderSshProfiles();
        const button = !!document.querySelector('[data-testid="ssh-install-0"]');
        const pending = askSudoPassword('Bare box', false);
        const shown = document.getElementById('sudo-password-modal').classList.contains('show');
        const prompt = document.getElementById('sudo-password-text').textContent;
        document.getElementById('sudo-password-input').value = 'hunter2';
        document.getElementById('sudo-password-ok').click();
        const typed = await pending;
        const cleared = document.getElementById('sudo-password-input').value === ''
          && !document.getElementById('sudo-password-modal').classList.contains('show');
        const cancelled = askSudoPassword('Bare box', true);
        const wrongText = document.getElementById('sudo-password-text').textContent;
        document.getElementById('sudo-password-cancel').click();
        const none = await cancelled;
        delete sshTestResults['host-install-test'];
        sshProfiles.splice(0, sshProfiles.length, ...saved);
        renderSshProfiles();
        return { button, shown, prompt, typed, cleared, none, wrongText };
      });
      check('a reachable SSH host without Zeltro offers to install it there', ui.button);
      check('…asking for its sudo password in the app, and handing it back once without keeping it',
        ui.shown && /Bare box/.test(ui.prompt) && ui.typed === 'hunter2' && ui.cleared, JSON.stringify(ui));
      check('…a wrong password says so, and cancelling gives nothing', ui.none === null && /didn't work/.test(ui.wrongText), ui.wrongText);
    }

    // Create with AI's test profile goes, so later sections start with no AI.
    await win.evaluate(async (id) => {
      if (window.__realProfileProblem) profileProblem = window.__realProfileProblem;
      await require('electron').ipcRenderer.invoke('delete-ai-profile', id);
      await loadAiProfiles();
      closeAllModals();
    }, createTestProfile);

    // --- Import (Add Project's GitHub option; was the Clone window) -----
    console.log('\nimport');
    check('the header says Add Project, and there is no separate clone button',
      /Add Project/.test(await win.textContent(t('new-project'))) && await win.locator(t('clone-project')).count() === 0);
    await win.evaluate(() => window.cloneProject());
    await win.waitForSelector(`${t('import-form')}:visible`, { timeout: 8000 }).catch(() => {});
    check('importing opens Add Project on the import form', await win.isVisible(t('import-form')));
    const modes = await win.locator(`${t('import-mode')} option`).evaluateAll((opts) => opts.map((o) => o.value));
    check('import offers all three of zeltro clone\'s modes',
      ['work-directly', 'fork', 'new-repo'].every((m) => modes.includes(m)), modes.join(', '));
    check('import defaults to work-directly', await win.locator(t('import-mode')).inputValue() === 'work-directly');
    await win.waitForSelector(`${t('import-repos')}, ${t('import-connect')}`, { timeout: 20000 }).catch(() => {});
    check('import lists the GitHub account\'s repositories, or offers to connect GitHub',
      await win.locator(t('import-repos')).count() === 1 || await win.locator(t('import-connect')).count() === 1);
    await screenshot(win, '04-import');
    await win.evaluate(() => window.closeAllModals());
    await win.waitForTimeout(200);

    // --- New Project modal ----------------------------------------------
    console.log('\nnew project');
    await win.click(t('new-project'));
    await win.waitForSelector('#new-project-modal.show', { timeout: 5000 });
    check('new project modal opens', await win.isVisible('#new-project-modal'));

    // --- Host picker ------------------------------------------------------
    //
    // With one option there is nothing to choose, so the step is skipped — a
    // question with a single answer is friction rather than a choice.
    //
    // This machine has real hosts configured, so the test creates the condition
    // rather than assuming it: clear the profiles, check, then put back exactly
    // what was there. Depending on the machine's host count would make this
    // pass or fail for reasons unrelated to the rule.
    const savedProfiles = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-ssh-profiles')({}));

    await win.evaluate(() => window.closeModal());
    await win.evaluate(async () => {
      // Credentials stay; only the hosts go, which is what leaves the picker
      // with a single option.
      await require('electron').ipcRenderer.invoke('save-ssh-store',
        { credentials: window.__sshCredentials(), hosts: [] });
    });
    await win.waitForTimeout(200);
    await win.click(t('new-project'));
    await win.waitForTimeout(600);

    check('with one host available the picker is skipped',
      !(await win.isVisible(t('new-project-host')))
      && await win.isVisible(t('new-project-choice')));
    check('the single host is selected rather than left unset',
      await win.evaluate(() => window.__newProjectHost()) === 'local');

    await win.evaluate(async (profiles) => {
      await require('electron').ipcRenderer.invoke('save-ssh-store', profiles);
    }, savedProfiles);
    await win.waitForTimeout(200);

    // Add a host and reopen: now there is a real choice, so it must be asked.
    await win.evaluate(async () => {
      await require('electron').ipcRenderer.invoke('save-ssh-store', {
        credentials: [{ id: 'picker-cred', label: 'picker', user: 'someone',
                        authType: 'key', keyPath: '~/.ssh/id_rsa' }],
        hosts: [{ id: 'picker-test', label: 'test-host', host: '192.0.2.10',
                  port: 22, credentialId: 'picker-cred' }]
      });
    });
    await win.evaluate(() => window.closeModal());
    await win.waitForTimeout(200);
    await win.click(t('new-project'));
    await win.waitForTimeout(600);

    check('with two hosts available the picker is shown',
      await win.isVisible(t('new-project-host')));
    const hostOptions = await win.locator('#new-project-host .kind-option').count();
    check('the picker offers local plus each configured host',
      hostOptions === 2, `${hostOptions} options`);
    check('the kind choice waits until a host is chosen',
      !(await win.isVisible(t('new-project-choice'))));

    // Choosing a host must advance AND be remembered — the catalogue and the
    // create command both depend on it.
    await win.click(t('host-picker-test'));
    await win.waitForTimeout(400);
    check('choosing a host advances to the kind choice',
      await win.isVisible(t('new-project-choice'))
      && !(await win.isVisible(t('new-project-host'))));
    check('the chosen host is remembered',
      await win.evaluate(() => window.__newProjectHost()) === 'picker-test');

    // The framework catalogue is per host: a remote host offers whatever ITS
    // CLI ships, and a single cache would serve the previous host's list.
    const catalogSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    check('the framework catalogue is cached per host, not globally',
      /frameworkCatalogHost === hostId/.test(catalogSrc));

    // Windows has no local Zeltro, so 'local' must not be offered there. Cannot
    // be run here, so assert the decision.
    const hostStepSrc = catalogSrc.slice(catalogSrc.indexOf('async function showProjectHostStep'),
                                         catalogSrc.indexOf('function chooseProjectHost'));
    check('local is offered only when this machine can run Zeltro',
      /if \(caps\.localZeltro\)/.test(hostStepSrc));
    check('a machine with no hosts at all points at the settings that fix it',
      /no-hosts-settings/.test(hostStepSrc) && /remoteOnly/.test(hostStepSrc));

    // Put back exactly what this machine had, rather than leaving it empty.
    await win.evaluate(async (profiles) => {
      await require('electron').ipcRenderer.invoke('save-ssh-store', profiles);
    }, savedProfiles);
    await win.evaluate(() => window.closeModal());
    await win.waitForTimeout(200);
    await win.click(t('new-project'));
    await win.waitForTimeout(700);
    if (await win.isVisible(t('new-project-host'))) {
      await win.click('#new-project-host .kind-option');
      await win.waitForTimeout(400);
    }

    await win.click(t('kind-framework'));
    check('choosing a framework reveals the form and its footer',
      await win.isVisible('#new-project-form') && await win.isVisible('#new-project-footer'));

    // Assert against the CLI's catalogue, not a list copied into the test —
    // a hardcoded list here would drift exactly the way the form used to.
    const fwCatalog = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-framework-catalog')({})
    );
    check('framework catalogue loads from the CLI',
      !fwCatalog.error && fwCatalog.frameworks.length > 0,
      fwCatalog.error || `${fwCatalog.frameworks?.length} frameworks`);

    // Two dropdowns now, so "every framework is offered" means every one is
    // reachable through some runtime — not that they are all on screen at once.
    await win.waitForFunction(
      () => document.querySelectorAll('#framework-runtime option').length > 0,
      null, { polling: 250, timeout: 10000 }
    );

    const offered = await win.evaluate(() => {
      const runtimeSel = document.getElementById('framework-runtime');
      const seen = [];
      for (const opt of runtimeSel.options) {
        runtimeSel.value = opt.value;
        window.onRuntimeChange();
        for (const f of document.getElementById('framework-choice').options) seen.push(f.value);
      }
      return seen;
    });
    const expectedFw = fwCatalog.frameworks.map((f) => f.slug);
    check(`every framework the CLI has is reachable (${expectedFw.length})`,
      expectedFw.length === offered.length && expectedFw.every((s) => offered.includes(s)),
      `missing: ${expectedFw.filter((s) => !offered.includes(s)).join(',') || 'none'}`);

    // The runtime tiers come from the catalogue, not a list invented here — a
    // hardcoded three would silently hide a fourth if the CLI added one.
    const tiers = await win.evaluate(() =>
      [...document.querySelectorAll('#framework-runtime option')].map((o) => o.value));
    const catalogRuntimes = [...new Set(fwCatalog.frameworks.map((f) => f.runtime))];
    check('runtime tiers come from the catalogue',
      tiers.length === catalogRuntimes.length && catalogRuntimes.every((r) => tiers.includes(r)),
      `${tiers.join(', ')} vs ${catalogRuntimes.join(', ')}`);

    // Each framework must offer only the engines it actually supports. This is
    // the bug that made the form send `--database mysql` for all of them.
    for (const fw of fwCatalog.frameworks) {
      await win.selectOption(t('framework-runtime'), fw.runtime);
      await win.waitForTimeout(150);
      await win.selectOption(t('framework-choice'), fw.slug);
      const opts = await win.locator('#project-database option')
        .evaluateAll((els) => els.map((e) => e.value));

      // "" is the Auto entry, which sends no --database at all.
      const engines = opts.filter((v) => v !== '');
      const ok = engines.length === fw.databases.length
        && fw.databases.every((d) => engines.includes(d));
      if (!ok) {
        check(`${fw.slug} offers exactly its supported engines`, false,
          `expected [${fw.databases}] got [${engines}]`);
        break;
      }
    }
    check('every framework offers exactly its supported engines', true);

    // WordPress is the sharp case: MySQL only.
    await win.selectOption(t('framework-runtime'), 'PHP 8.3');
    await win.waitForTimeout(150);
    await win.selectOption(t('framework-choice'), 'wordpress');
    const wpEngines = await win.locator('#project-database option')
      .evaluateAll((els) => els.map((e) => e.value).filter((v) => v !== ''));
    check('wordpress offers only mysql', wpEngines.length === 1 && wpEngines[0] === 'mysql',
      wpEngines.join(','));

    // Version inputs only appear where --version means something.
    // Only laravel and wordpress genuinely honour --version. php's documented
    // "8 or 7" is dead (frameworks/php.sh reads no version and the only image is
    // nginx-php8), and octobercms pins its own, so offering a control for those
    // would be lying about what the CLI will do.
    await win.selectOption(t('framework-runtime'), 'PHP 8.3');
    await win.waitForTimeout(150);
    await win.selectOption(t('framework-choice'), 'laravel');
    check('laravel offers a version field', await win.isVisible('#laravel-version-group'));
    await win.selectOption(t('framework-runtime'), 'PHP 8.3');
    await win.waitForTimeout(150);
    await win.selectOption(t('framework-choice'), 'wordpress');
    check('wordpress offers a version field', await win.isVisible('#wordpress-version-group'));
    for (const fw of ['php', 'django', 'octobercms', 'express']) {
      const fwRuntime = fwCatalog.frameworks.find((f) => f.slug === fw)?.runtime;
      if (fwRuntime) {
        await win.selectOption(t('framework-runtime'), fwRuntime);
        await win.waitForTimeout(150);
      }
      await win.selectOption(t('framework-choice'), fw);
      const anyVersion = (await win.isVisible('#laravel-version-group'))
        || (await win.isVisible('#wordpress-version-group'));
      check(`${fw} offers no version field`, !anyVersion);
    }

    // The catalogue note is the only thing that explains an in-house framework.
    await selectFramework(win, fwCatalog, 'kavera');
    await win.waitForTimeout(200);
    const kaveraNote = await win.textContent('#framework-note');
    check('shows the catalogue note for an in-house framework',
      (kaveraNote || '').length > 20, kaveraNote || '<empty>');

    // Same trap as the install modal: 13 frameworks plus a long catalogue note
    // makes this form tall enough to push the submit button off screen.
    const submitVisible = await win.locator(t('create-project-submit')).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.bottom <= window.innerHeight && box.top >= 0 && box.height > 0;
    });
    check('create button stays within the viewport with the full catalogue', submitVisible);

    await screenshot(win, '05-new-project');
    await win.click('#new-project-modal .modal-close');

    // --- Main-process IPC, exercised directly ---------------------------
    console.log('\nipc');

    // Every packaged install failed with "spawn zeltro ENOENT" from the panel
    // launcher while working from a terminal, because a .desktop launch has no
    // /usr/local/bin on PATH. Testing it from this shell proves nothing — the
    // PATH has to actually be taken away.
    const zeltroCmd = await app.evaluate(async ({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('get-zeltro-command');
      if (!handler) return { error: 'get-zeltro-command not registered' };
      const before = process.env.PATH;
      process.env.PATH = '/nonexistent';
      const stripped = await handler({});
      process.env.PATH = before;
      const normal = await handler({});
      return { stripped, normal };
    });
    check('zeltro resolves from PATH when it is there',
      !zeltroCmd.error && zeltroCmd.normal?.command?.endsWith('zeltro'),
      zeltroCmd.error || JSON.stringify(zeltroCmd.normal));
    // The install check is a SEPARATE path from the resolver, and it was the one
    // still running a bare `zeltro`. It is the first decision the app makes: get
    // it wrong and the whole UI is replaced by the installer.
    //
    // The realistic failure is a .desktop launch, or a macOS app opened from
    // Finder — PATH without /usr/local/bin, not PATH empty. An empty PATH is not
    // a valid test: the CLI is a bash script that needs git, sed and awk, so it
    // fails for reasons that have nothing to do with how it was invoked.
    const statusMinimal = await app.evaluate(async ({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('get-zeltro-status');
      if (!handler) return { error: 'get-zeltro-status not registered' };
      const before = process.env.PATH;
      const normal = await handler({});
      process.env.PATH = '/usr/bin:/bin';   // what a .desktop launch gets
      const minimal = await handler({});
      process.env.PATH = before;
      return { normal, minimal };
    });
    check('the install check survives a launcher PATH without /usr/local/bin',
      !statusMinimal.error && statusMinimal.minimal === statusMinimal.normal,
      JSON.stringify(statusMinimal));

    // On this machine /usr/bin/zeltro happens to exist, so the check above
    // cannot tell a resolved call from a bare one. Assert the mechanism too, so
    // it holds on a machine where only /usr/local/bin has it.
    const statusSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const checkBody = statusSrc.slice(statusSrc.indexOf('function checkZeltroStatus'));
    check('the install check invokes zeltro by resolved path, not by name',
      /resolveZeltro\(\)/.test(checkBody.slice(0, 900))
      && !/execSync\('zeltro /.test(checkBody.slice(0, 900)));

    check('zeltro still resolves with PATH stripped, as a menu launch has it',
      !zeltroCmd.error &&
      (zeltroCmd.stripped?.command?.startsWith('/') || zeltroCmd.stripped?.command === 'bash'),
      JSON.stringify(zeltroCmd.stripped));

    const catalog = await app.evaluate(async ({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('get-app-catalog');
      if (!handler) return { error: 'get-app-catalog not registered' };
      return handler({});
    });
    check('get-app-catalog IPC returns the catalogue',
      !catalog.error && Array.isArray(catalog.apps) && catalog.apps.length > 50,
      catalog.error || `${catalog.apps?.length} apps`);

    const shaped = catalog.apps?.[0] || {};
    check('catalogue entries carry slug/display/database/note',
      ['slug', 'display', 'database', 'note'].every((k) => k in shaped),
      JSON.stringify(shaped));
    // --- Modal wiring ---------------------------------------------------
    console.log('\nmodal wiring');

    // The Help modal is gone, along with the functions that opened it. It had
    // already lost its button; leaving the markup and a window.showHelpModal
    // behind meant a help screen that was still reachable but unreferenced.
    const helpGone = await win.evaluate(() => ({
      markup: !!document.getElementById('help-modal'),
      opener: typeof window.showHelpModal === 'function',
      cliHelp: typeof window.showCliHelp === 'function'
    }));
    check('the help screen is gone, markup and openers alike',
      !helpGone.markup && !helpGone.opener && !helpGone.cliHelp,
      JSON.stringify(helpGone));

    // Action buttons must not sit flush against the modal's edges. .form-actions
    // carried only padding-top, so the modals using it had their buttons butted
    // against the bottom and right while the .modal-footer ones looked fine —
    // which is why it read as "some modals" rather than all of them.
    //
    // Measure the BUTTONS, not the row: the row's padding is inside it, so a row
    // flush with the modal edge can still hold buttons with plenty of clearance.
    const actionGaps = await win.evaluate(() => {
      const out = [];
      for (const m of document.querySelectorAll('.modal')) {
        const row = m.querySelector('.form-actions, .modal-footer');
        if (!row) continue;
        m.classList.add('show');
        const content = m.querySelector('.modal-content').getBoundingClientRect();
        const btns = [...row.querySelectorAll('button')]
          .filter((b) => b.getBoundingClientRect().width > 0);
        if (btns.length) {
          out.push({
            id: m.id,
            bottom: Math.round(content.bottom - Math.max(...btns.map((b) => b.getBoundingClientRect().bottom))),
            right: Math.round(content.right - Math.max(...btns.map((b) => b.getBoundingClientRect().right)))
          });
        }
        m.classList.remove('show');
      }
      return out;
    });
    const butted = actionGaps.filter((g) => g.bottom < 8 || g.right < 8);
    check('modal action buttons clear the modal edges',
      actionGaps.length > 0 && butted.length === 0,
      butted.length ? JSON.stringify(butted) : `${actionGaps.length} action rows checked`);

    // Every modal must be a top-level element for the same reason.
    const badlyNested = await win.evaluate(() =>
      [...document.querySelectorAll('.modal')]
        .filter((m) => m.parentElement && m.parentElement.closest('.modal'))
        .map((m) => m.id));
    check('no modal is nested inside another', badlyNested.length === 0, badlyNested.join(','));

    // Modals that should open from a standing start. About was here and is
    // gone; updates replaced it as the footer window.
    for (const id of ['updates-modal']) {
      await win.evaluate((m) => window.showModal(m), id);
      await win.waitForTimeout(400);
      check(`${id} actually becomes visible`, await win.isVisible(`#${id}`));
      await win.evaluate(() => window.closeModal());
      await win.waitForTimeout(300);
    }

    // showFieldError used to delete the markup's <div id="…-error"> and append
    // an id-less replacement, making every one of those ids dead weight.
    const errorSlots = await win.evaluate(() => {
      const before = [...document.querySelectorAll('[id$="-error"]')].map((e) => e.id);
      window.showFieldError('create-idea', 'test message');
      const after = [...document.querySelectorAll('[id$="-error"]')].map((e) => e.id);
      const filled = document.getElementById('create-idea-error')?.textContent || '';
      window.clearFieldErrors();
      const cleared = document.getElementById('create-idea-error')?.textContent || '';
      const survived = [...document.querySelectorAll('[id$="-error"]')].map((e) => e.id);
      return { before: before.length, after: after.length, filled, cleared, survived: survived.length };
    });
    check('showFieldError writes into the markup\'s own error slot',
      errorSlots.filled === 'test message', JSON.stringify(errorSlots));
    check('clearFieldErrors empties rather than destroys the slot',
      errorSlots.cleared === '' && errorSlots.survived === errorSlots.before,
      JSON.stringify(errorSlots));

    // --- AI agent settings ----------------------------------------------
    console.log('\nai agent settings');
    await win.click(t('settings-open'), { force: true });
    await win.waitForSelector('#settings-modal.show', { timeout: 8000 });
    check('Settings panel opens', await win.isVisible('#settings-modal'));


    // Settings opens on Appearance; the AI form lives behind the second tab.
    check('Settings opens on the Appearance tab',
      await win.isVisible('[data-settings-panel="appearance"]')
      && !(await win.isVisible('[data-settings-panel="ai"]')));

    // --- Layout customization is gone -------------------------------------
    //
    // Projects are a stacked list with the session beside them, so a tiles-per-
    // row setting and a choice of where the CLI opens both stopped meaning
    // anything. They were removed rather than left as controls that do nothing.
    check('Settings has no Layout tab', await win.locator(t('settings-tab-layout')).count() === 0);
    check('the per-row and terminal-location settings are gone',
      await win.locator('#layout-per-row, #layout-terminal-host').count() === 0);
    check('Settings has a Shared Services tab', await win.locator(t('settings-tab-services')).count() === 1);

    // Save/Cancel only belong to editing an AI profile. On every tab they used
    // to save the AI agent — Save on the Theme tab reinstalled an agent.
    check('no Save button on the Appearance tab', !(await win.isVisible(t('ai-settings-save'))));

    // --- SSH host profiles ------------------------------------------------
    await win.click(t('settings-tab-hosts'));
    await win.waitForTimeout(200);
    check('SSH Hosts tab reveals its panel',
      await win.isVisible('#ssh-profile-list') && await win.isVisible(t('ssh-add')));

    // Snapshot the REAL stored profiles, from the main process, which owns them.
    // The previous version counted the renderer's in-memory array and later
    // saved that array back — and if it was stale or not yet loaded, saving it
    // wiped the file. This machine has real hosts configured; a test must put
    // them back exactly, not approximately.
    const sshSnapshot = await app.evaluate(async ({ ipcMain }) => {
      const s = await ipcMain._invokeHandlers.get('get-ssh-store')({});
      return { credentials: s.credentials, hosts: s.hosts };
    });
    const sshBefore = sshSnapshot.hosts.length;

    await win.click(t('ssh-add'));
    await win.waitForTimeout(300);
    check('adding a host renders an editable row',
      await win.locator(t('ssh-profile-0')).count() === 1);

    // A new profile must default to something usable rather than blank —
    // port 22 and a key path are the same on nearly every host.
    const defaults = await win.evaluate(() => window.__sshProfiles().slice(-1)[0]);
    check('a new host defaults to port 22 and a key path',
      defaults.port === 22 && defaults.keyPath.includes('.ssh'),
      JSON.stringify(defaults));

    // Profiles live in the main process, because the executor does. A round
    // trip through disk is what proves the renderer is not the only owner.
    await win.fill(t('ssh-host-0'), '192.0.2.99');
    await win.waitForTimeout(300);
    const persisted = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-ssh-profiles')({}));
    check('edits persist through the main process, not just the renderer',
      persisted.some((p) => p.host === '192.0.2.99'),
      JSON.stringify(persisted.map((p) => p.host)));

    // The stored file must never contain key material — only a path to it.
    // Read from the test process: `require` is not defined inside
    // app.evaluate, which injects the electron module and nothing else.
    const userDataDir = await app.evaluate(async ({ app: a }) => a.getPath('userData'));
    let storedRaw = '';
    try {
      storedRaw = require('fs').readFileSync(
        require('path').join(userDataDir, 'ssh-hosts.json'), 'utf8');
    } catch { /* asserted below */ }
    check('no private key material is written to disk',
      storedRaw.length > 0 && !/BEGIN [A-Z ]*PRIVATE KEY/.test(storedRaw)
        && !/"password"/.test(storedRaw),
      storedRaw.slice(0, 60));

    // Editing connection details must clear a stale result: "reachable" beside
    // a host that has since been re-pointed is a claim about a different
    // machine.
    const staleCleared = await win.evaluate(async () => {
      const p = window.__sshProfiles().slice(-1)[0];
      const idx = window.__sshProfiles().length - 1;
      window.testSshProfile; // referenced so the hook is real
      // Simulate a completed test, then edit the host.
      // Scoped to the host list. The same status class is used elsewhere in
      // Settings now — the GitHub panel renders one — and an unscoped query
      // found that instead, so this passed or failed on an unrelated panel.
      const list = document.getElementById('ssh-profile-list');
      const before = list.querySelector('.ssh-status') !== null;
      window.updateSshProfile(idx, 'host', '192.0.2.100');
      return { before, after: list.querySelector('.ssh-status.ok') === null };
    });
    check('editing a host clears any stale reachability claim', staleCleared.after);

    // MULTIPLE hosts is the point of the feature — one host is the degenerate
    // case, and a list that silently overwrites instead of appending would pass
    // every single-host check above.
    await win.click(t('ssh-add'));
    await win.waitForTimeout(200);
    await win.click(t('ssh-add'));
    await win.waitForTimeout(300);
    // A username lives on a credential now, not on the host, so the hosts
    // reference one. That separation is the point: several machines reached with
    // the same account share one set of details instead of repeating them.
    // Created through the UI, then found by identity rather than by index.
    // Index arithmetic breaks the moment the list holds anything else, and a
    // real machine's list does.
    await win.click(t('remotes-tab-profiles'));
    await win.waitForTimeout(200);
    const credCountBefore = await win.evaluate(() => window.__sshCredentials().length);
    await win.click(t('cred-add'));
    await win.waitForTimeout(400);
    await win.fill(t(`cred-label-${credCountBefore}`), 'test account');
    await win.fill(t(`cred-user-${credCountBefore}`), 'ubuntu');
    await win.waitForTimeout(400);
    const testCredId = await win.evaluate(() =>
      window.__sshCredentials().find((c) => c.label === 'test account')?.id);
    check('a credential created in the UI is saved and findable',
      typeof testCredId === 'string' && testCredId.length > 0,
      String(testCredId));

    // Back to Hosts: the two lists are separate subtabs now, so only one set of
    // controls is on screen at a time.
    await win.click(t('remotes-tab-hosts'));
    await win.waitForTimeout(200);
    await win.fill(t('ssh-label-0'), 'ec2-ubuntu');
    await win.fill(t('ssh-host-0'), '44.202.33.176');
    await win.fill(t('ssh-label-1'), 'ec2-arch');
    await win.fill(t('ssh-host-1'), '52.23.206.186');
    await win.fill(t('ssh-label-2'), 'mac-m1');
    await win.fill(t('ssh-host-2'), '192.168.1.193');
    for (const i of [0, 1, 2]) {
      await win.selectOption(t(`ssh-cred-${i}`), testCredId);
    }
    await win.waitForTimeout(400);

    const rows = await win.locator('.ssh-profile').count();
    check('three hosts render as three independent rows', rows >= 3, `${rows} rows`);

    const multi = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-ssh-profiles')({}));
    const labels = multi.map((p) => p.label);
    check('all three persist, each keeping its own host',
      ['ec2-ubuntu', 'ec2-arch', 'mac-m1'].every((l) => labels.includes(l))
      && multi.find((p) => p.label === 'ec2-arch')?.host === '52.23.206.186'
      && multi.find((p) => p.label === 'mac-m1')?.host === '192.168.1.193',
      JSON.stringify(multi.map((p) => `${p.label}@${p.host}`)));

    // One credential serving several hosts is the reason it is a separate
    // thing; if each host copied it, editing an account would mean editing it
    // once per machine.
    check('several hosts can share one credential',
      [0, 1, 2].every((i) => multi[i]?.credentialId === testCredId),
      JSON.stringify(multi.map((p) => p.credentialId)));

    // Ids must be distinct, or a test result would attach to the wrong row.
    const ids = multi.map((p) => p.id);
    check('every host gets a distinct id', new Set(ids).size === ids.length, ids.join(','));

    // Removing the middle one must not disturb its neighbours.
    const middleIdx = multi.findIndex((p) => p.label === 'ec2-arch');
    await win.evaluate(async (i) => {
      window.confirm = () => true;
      await window.removeSshProfile(i);
    }, middleIdx);
    await win.waitForTimeout(300);
    const afterRemove = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-ssh-profiles')({}));
    const remaining = afterRemove.map((p) => p.label);
    check('removing one host leaves the others intact',
      !remaining.includes('ec2-arch')
      && remaining.includes('ec2-ubuntu') && remaining.includes('mac-m1'),
      remaining.join(','));

    // Two properties of the remote invocation, both found on a real Mac and
    // both invisible against a Linux host.
    // Required locally: fsMod/pathMod/ROOT are declared later in this file, so
    // referencing them here is a temporal-dead-zone error.
    const mainSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const sshBlock = mainSrc.slice(mainSrc.indexOf('REMOTE_ZELTRO_CANDIDATES'),
                                   mainSrc.indexOf("ipcMain.handle('get-zeltro-command'"));

    // zeltro is at /usr/local/bin from the script installers and /usr/bin from
    // the .deb, deliberately so they can coexist. Hardcoding either makes the
    // other report "command not found", which is indistinguishable from "not
    // installed" over a non-interactive ssh.
    check('the remote zeltro path is probed, not hardcoded',
      /\/usr\/local\/bin\/zeltro/.test(sshBlock) && /\/usr\/bin\/zeltro/.test(sshBlock)
      && /test -x/.test(sshBlock),
      'expected both candidate paths and an executable probe');

    // Resolving zeltro is necessary but not sufficient: zeltro itself shells
    // out to docker, and on the Mac that failed with "docker: command not
    // found" while /usr/local/bin/docker existed the whole time.
    check('remote commands set a PATH the CLI\'s own children can use',
      /PATH=\/usr\/local\/bin:\/opt\/homebrew\/bin:\$PATH/.test(sshBlock),
      'expected an explicit PATH prefix on remote exec');

    // `command -v zeltro` would need a login shell, and a login shell sources
    // rc files whose output lands in a stream being parsed as JSON.
    check('the probe avoids a login shell',
      !/command -v zeltro/.test(withoutComments(sshBlock)));

    // A remote host has the same three states the local one does, and the GUI
    // shows the installer for the middle one locally. Remotely it has to at
    // least SAY which state it is in: "0 projects" or an unparseable-output
    // error for an unconfigured host tells nobody to run `zeltro configure`.
    const sshSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const testBlock = sshSrc.slice(sshSrc.indexOf("ipcMain.handle('test-ssh-profile'"),
                                   sshSrc.indexOf('// Exposed so the resolution can be exercised'));
    check('the connection test distinguishes not-installed from not-configured',
      /stage: 'zeltro'|'zeltro',/.test(testBlock) && /'configure',/.test(testBlock)
      && /PROJECTS_DIR=/.test(testBlock),
      'expected separate zeltro-missing and not-configured outcomes');
    check('the unconfigured message names the command that fixes it',
      /zeltro configure/.test(testBlock));

    // --- Windows is remote-only -------------------------------------------
    //
    // Cannot be verified by running it here, so assert the decision rather than
    // the outcome. Zeltro is Docker plus bash scripts and the deliberate call is
    // remote hosts rather than WSL, so on Windows there is no local install to
    // make and the installer — which installs and configures a LOCAL CLI —
    // would offer something that cannot succeed.
    const winSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const chooser = winSrc.slice(winSrc.indexOf('const zeltroStatus: string = checkZeltroStatus()'),
                                 winSrc.indexOf('// Open DevTools in development'));
    check('Windows skips the installer and loads the dashboard',
      /win32/.test(chooser) && chooser.indexOf('win32') < chooser.indexOf('installer.html'),
      'expected the win32 branch to come before any installer.html load');

    const platformCaps = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-platform-capabilities')({}));
    check('the app reports whether it can run Zeltro locally',
      typeof platformCaps.localZeltro === 'boolean' && typeof platformCaps.remoteOnly === 'boolean'
      && platformCaps.remoteOnly === (platformCaps.platform === 'win32'),
      JSON.stringify(platformCaps));

    // Remote configure must not hang on a sudo password prompt nobody can
    // answer — `sudo -n` fails immediately instead, so the user is told the
    // real reason rather than "timed out".
    const cfgHandler = winSrc.slice(winSrc.indexOf("ipcMain.handle('configure-ssh-host'"));
    check('remote configure fails fast rather than waiting on a sudo prompt',
      /sudo -n true/.test(cfgHandler.slice(0, 1400))
      && /password/i.test(cfgHandler.slice(0, 1400)));

    // A probe against a blocked port is the slow case, and the one that makes a
    // GUI look frozen: a dropped SYN with no RST runs the timeout out in full.
    // Measured on a real security-group-blocked address — an unroutable IP errors
    // in 7ms and bad DNS in 11ms, but a blocked port takes the whole timeout.
    // So the timeout has to be a parameter, because install verification wants
    // patience and a clicked link wants a fast answer.
    const probeSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const probeBlock = probeSrc.slice(probeSrc.indexOf("ipcMain.handle('check-project-url'"),
                                      probeSrc.indexOf("ipcMain.handle('check-project-url'") + 1400);
    check('the URL probe takes a caller-supplied timeout',
      /timeoutMs/.test(probeBlock) && /timeout: timeoutMs/.test(probeBlock));

    // "Nothing answered in time" and "the network refused" are different facts,
    // and only one of them justifies telling someone about a firewall rule.
    check('a timed-out probe is distinguishable from a refused one',
      /timedOut: true/.test(probeBlock));

    // Both outcomes must be fast enough not to look like a hang, and the values
    // are asserted end to end rather than by reading the source.
    const probeTiming = await app.evaluate(async ({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('check-project-url');
      const t0 = Date.now();
      // TEST-NET-1, reserved and unroutable — no host can answer it.
      const r = await handler({}, '192.0.2.1:80', 1200);
      return { r, ms: Date.now() - t0 };
    });
    check('an unreachable probe returns within its timeout rather than hanging',
      probeTiming.ms < 3000 && probeTiming.r.code === 0,
      `${probeTiming.ms}ms, ${JSON.stringify(probeTiming.r)}`);

    // A remote project's agent runs on that host — Shawn's decision, and the
    // only coherent one: `zeltro resume` cds into the project directory and
    // starts the agent there, so files, container and agent share a machine.
    // It follows that the agent's install and API key live there too.
    const aiSrc = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
    // Bounded by the next function rather than a character count. A fixed
    // window cut off just before `hostId: host` and reported a real property as
    // missing — the assertion was measuring my guess at the function's length.
    const block = (name) => {
      const start = aiSrc.indexOf(name);
      const end = aiSrc.indexOf('\nasync function ', start + 10);
      return aiSrc.slice(start, end > 0 ? end : start + 3000);
    };
    const modifyBlock = block('async function modifyWithAI');
    const resumeBlock = block('async function startResumeSession');
    // Modify asks which profile first, and asks it of the project's host.
    check('Modify opens the profile chooser for the project\'s host',
      /hostOf\(projectName\)/.test(modifyBlock) && /showProfileChooser\(projectName, host\)/.test(modifyBlock));
    // What a profile can do is asked of the host it will run on.
    check('the agent check asks the host the agent will run on',
      /aiCapsFor\(hostId\)/.test(block('async function profileProblem')));
    check('the projects directory comes from that host too',
      /get-projects-dir-on', host/.test(resumeBlock));
    check('the terminal opens on the project\'s host',
      /hostId: host/.test(resumeBlock));
    // Two hosts can each have a project of this name; a shared session key
    // would focus the wrong machine's terminal.
    check('agent session keys are host-scoped',
      /resume-\$\{host\}-\$\{projectName\}/.test(resumeBlock));

    // --- Executor ---------------------------------------------------------
    //
    // Remote execution needs a reachable host, which a test suite cannot
    // guarantee, so the network path is verified by hand. What IS tested here
    // is the part that must hold with no network at all: a command must never
    // run against the wrong machine.
    const localExec = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('execute-zeltro-on')({}, 'local', 'status', ['--all', '--json-output']));
    check('the executor runs commands on the local host',
      localExec.code === 0 && localExec.stdout.startsWith('{'),
      `code ${localExec.code}: ${(localExec.stderr || '').slice(0, 80)}`);

    // The dangerous failure: a project pointing at a host that has since been
    // removed. Falling back to local would run the command against a different
    // machine and report success — worse than any error.
    const ghost = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('execute-zeltro-on')({}, 'no-such-host-id', 'status', ['--json-output']));
    check('an unknown host fails rather than silently running locally',
      ghost.code !== 0 && /no ssh host/i.test(ghost.stderr) && ghost.stdout === '',
      JSON.stringify(ghost).slice(0, 120));

    // Saving profiles must drop cached connections: a host or key edit means a
    // reused connection is talking to a machine the profile no longer
    // describes.
    const mainSrcExec = require('fs').readFileSync(
      require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
    const saveHandler = mainSrcExec.slice(mainSrcExec.indexOf("ipcMain.handle('save-ssh-store'"));
    check('saving profiles disposes cached connections',
      /disposeExecutors\(\)/.test(saveHandler.slice(0, 900)));

    // The pre-credential writer took a bare array. Leaving it registered would
    // let one stale caller wipe every credential and leave each host pointing at
    // an id that no longer exists.
    check('the legacy array writer is gone, not merely unused',
      !/ipcMain\.handle\('save-ssh-profiles'/.test(mainSrcExec));

    // Restore the exact snapshot rather than trimming whatever the renderer
    // happens to hold.
    await win.evaluate(async (profiles) => {
      await require('electron').ipcRenderer.invoke('save-ssh-store', profiles);
    }, sshSnapshot);
    await win.waitForTimeout(300);
    const cleaned = await app.evaluate(async ({ ipcMain }) => {
      const s = await ipcMain._invokeHandlers.get('get-ssh-store')({});
      return { credentials: s.credentials, hosts: s.hosts };
    });
    check('the suite restores the hosts exactly as it found them',
      JSON.stringify(cleaned.hosts) === JSON.stringify(sshSnapshot.hosts)
      && cleaned.credentials.length === sshSnapshot.credentials.length,
      `${cleaned.hosts.length} hosts / ${cleaned.credentials.length} creds vs `
      + `${sshSnapshot.hosts.length} / ${sshSnapshot.credentials.length}`);

    await win.click(t('settings-tab-ai'));
    await win.waitForTimeout(150);
    // The tab opens on the profile list; the form is one step in.
    check('AI tab opens on the profile list', await win.isVisible(t('ai-profile-list'))
      && !(await win.isVisible('#ai-agent')));
    // Add opens the AI setup screens (Nov 2026); the editor is for changing a
    // profile, so it is opened the way Edit does.
    await win.evaluate(() => window.editAiProfile(''));
    await win.waitForSelector('#ai-agent', { state: 'visible', timeout: 15000 });
    check('adding a profile reveals the agent form and how it signs in',
      await win.isVisible('#ai-agent') && await win.isVisible(t('ai-auth-choices')));
    // The form finishes loading from the host a moment after it is shown.
    await win.waitForSelector(t('ai-settings-save'), { state: 'visible', timeout: 15000 }).catch(() => {});
    const saveBox = await win.locator(t('ai-settings-save')).boundingBox();
    check('Save appears while editing, on screen without scrolling',
      !!saveBox && saveBox.y + saveBox.height <= (win.viewportSize()?.height || 10000), JSON.stringify(saveBox));

    const agentOptions = await win.locator('#ai-agent option:not([hidden])').evaluateAll((o) => o.map((x) => x.value));
    check('offers the agents, Antigravity CLI included, and hides deprecated Gemini CLI from a new profile',
      ['claude', 'codex', 'agy', 'aider'].every((a) => agentOptions.includes(a)) && !agentOptions.includes('gemini')
      && !agentOptions.includes(''), agentOptions.join(','));

    // aider is the only agent needing a model and an endpoint — ai-set --help
    // marks model and key required for it, and --api-base is aider-only.
    await win.selectOption('#ai-agent', 'aider');
    await win.waitForTimeout(250);
    check('aider reveals the API endpoint field', await win.isVisible('#ai-api-base-group'));
    check('aider marks the model required',
      /required/i.test((await win.textContent('#ai-model-req')) || ''));

    await win.fill(t('ai-model'), '');
    await win.click(t('ai-settings-save'));
    await win.waitForTimeout(600);
    check('aider without a model is rejected before shelling out',
      ((await win.textContent('#ai-model-error')) || '').length > 0,
      await win.textContent('#ai-model-error'));


    // qwen is the fifth agent, but only offered when the INSTALLED CLI has it.
    // The cheap-models support is on zeltro-cli `dev`, not its `master`, so a
    // current install has no qwen — offering it would produce "Unsupported AI
    // agent" at the point of use. The GUI adapts rather than assuming.
    const caps = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-cli-capabilities')({}));
    const qwenUsable = await win.evaluate(() => {
      const o = document.querySelector('#ai-agent option[value="qwen"]');
      return !!o && !o.hidden && !o.disabled;
    });
    check('qwen offered exactly when the installed CLI supports it',
      qwenUsable === caps.qwen, `cli.qwen=${caps.qwen} offered=${qwenUsable}`);

    // OpenCode and Hermes Agent likewise, and they take a model only when an
    // endpoint is set: against a provider they have defaults, a bare server has
    // none. Neither save below reaches ai-set, which would install the agent.
    for (const agent of ['opencode', 'hermes']) {
      const usable = await win.evaluate((a) => {
        const o = document.querySelector(`#ai-agent option[value="${a}"]`);
        return !!o && !o.hidden && !o.disabled;
      }, agent);
      check(`${agent} offered exactly when the installed CLI supports it`, usable === caps[agent], `cli=${caps[agent]} offered=${usable}`);
    }
    if (caps.hermes) {
      await win.evaluate(() => { document.getElementById('ai-api-base').value = ''; document.getElementById('ai-model').value = ''; });
      await win.selectOption('#ai-agent', 'hermes');
      await win.waitForTimeout(300);
      const noBase = await win.evaluate(() => ({
        req: document.getElementById('ai-model-req').textContent,
        format: document.getElementById('ai-model-format').textContent,
        prereq: getComputedStyle(document.getElementById('ai-node-warning')).display !== 'none'
          ? document.getElementById('ai-node-warning').textContent : '' }));
      check('Hermes Agent: model optional against a provider, with the provider/model format shown',
        /optional/i.test(noBase.req) && /provider\/model/.test(noBase.format), JSON.stringify(noBase));
      check('…and says its installer needs curl and git', /curl/.test(noBase.prereq) && /git/.test(noBase.prereq), noBase.prereq);
      await win.evaluate(() => revealApiBase && revealApiBase());
      await win.fill(t('ai-api-base'), 'http://localhost:11434/v1');
      await win.waitForTimeout(200);
      const withBase = await win.evaluate(() => ({
        req: document.getElementById('ai-model-req').textContent,
        format: document.getElementById('ai-model-format').textContent }));
      check('…but required once an endpoint is set, naming the server\'s model format',
        /required/i.test(withBase.req) && /qwen3-coder:30b/.test(withBase.format), JSON.stringify(withBase));
      await win.click(t('ai-settings-save'));
      await win.waitForTimeout(600);
      check('…and saving with an endpoint but no model is rejected before shelling out',
        ((await win.textContent('#ai-model-error')) || '').length > 0);
      await win.evaluate(() => { document.getElementById('ai-api-base').value = ''; apiBaseRevealed = false; });
    }

    // The Preset dropdown is gone — it reassigned the agent behind the user's
    // back and its "Custom" entry did nothing at all.
    check('the preset dropdown is gone', await win.locator('#ai-preset').count() === 0);

    // --api-base is no longer aider-only: the CLI passes it to whichever env var
    // each agent reads. agy (like the deprecated gemini) has no endpoint at all.
    // claude has one but keeps it folded behind a reveal.
    for (const [agent, shouldShow] of [['codex', true], ['qwen', true], ['agy', false]]) {
      await win.selectOption('#ai-agent', agent);
      await win.waitForTimeout(250);
      check(`${agent} endpoint field ${shouldShow ? 'shown' : 'hidden'}`,
        (await win.isVisible('#ai-api-base-group')) === shouldShow);
    }

    // Claude Code signs in to Anthropic on its own, so an empty URL field is
    // noise at best and an invitation to a wrong value at worst.
    await win.evaluate(() => { document.getElementById('ai-api-base').value = ''; });
    await win.selectOption('#ai-agent', 'claude');
    await win.waitForTimeout(250);
    check('claude hides the endpoint behind a reveal',
      !(await win.isVisible('#ai-api-base-group')) && await win.isVisible(t('ai-api-base-reveal')));

    await win.click(t('ai-api-base-reveal'));
    await win.waitForTimeout(250);
    check('the reveal opens the endpoint field', await win.isVisible('#ai-api-base-group'));

    // claude needs an Anthropic-compatible proxy — pointing it at a raw Ollama
    // URL is the obvious mistake, so the note has to say so.
    check('claude endpoint note warns it must be Anthropic-compatible',
      /anthropic/i.test((await win.textContent('#ai-api-base-help')) || ''),
      await win.textContent('#ai-api-base-help'));

    // An endpoint already in force must never be hidden — that would make the
    // panel show a configuration the CLI is not using.
    await win.evaluate(() => {
      document.getElementById('ai-api-base').value = 'https://proxy.example/v1';
      window.onAiAgentChange();
    });
    await win.waitForTimeout(250);
    check('a stored endpoint stays visible rather than folding away',
      await win.isVisible('#ai-api-base-group'));

    // Endpoint chips replace the presets: they fill the field they sit under
    // and are scoped to what the selected agent can actually talk to.
    await win.evaluate(() => { document.getElementById('ai-api-base').value = ''; });
    await win.selectOption('#ai-agent', 'claude');
    await win.waitForTimeout(250);
    // Only Anthropic-shaped addresses: OpenRouter's /api and Ollama's root
    // (0.14+), never an OpenAI-style /v1.
    check('claude is offered only Anthropic-shaped endpoint chips: OpenRouter and Ollama',
      JSON.stringify(await win.locator('#ai-endpoint-presets .endpoint-chip').evaluateAll((c) => c.map((x) => x.getAttribute('title'))))
        === JSON.stringify(['https://openrouter.ai/api', 'http://localhost:11434']));

    await win.selectOption('#ai-agent', 'codex');
    await win.waitForTimeout(250);
    const chips = await win.locator('#ai-endpoint-presets .endpoint-chip').count();
    check('OpenAI-compatible agents get endpoint chips', chips >= 3, `${chips} chips`);

    const agentBefore = await win.inputValue('#ai-agent');
    await win.click(t('endpoint-ollama'));
    await win.waitForTimeout(600);
    const ollama = await win.evaluate(() => ({
      agent: document.getElementById('ai-agent').value,
      base: document.getElementById('ai-api-base').value,
      warning: document.getElementById('ai-local-warning').style.display
    }));
    check('an endpoint chip fills the URL', /11434/.test(ollama.base), ollama.base);
    check('an endpoint chip leaves the agent alone',
      ollama.agent === agentBefore, `${agentBefore} -> ${ollama.agent}`);
    check('a local endpoint surfaces the VRAM warning', ollama.warning === 'block',
      'small models return confident wrong answers — this must be visible');

    await win.click(t('endpoint-openrouter'));
    await win.waitForTimeout(400);
    const remote = await win.evaluate(() => ({
      base: document.getElementById('ai-api-base').value,
      warning: document.getElementById('ai-local-warning').style.display
    }));
    check('a remote endpoint chip fills the URL', /openrouter/.test(remote.base), remote.base);
    check('a remote endpoint hides the VRAM warning', remote.warning === 'none');

    // --- AI autonomy ------------------------------------------------------
    //
    // This setting removes the approval prompt in front of every action the
    // agent takes, so the failure that matters is enabling it by accident or
    // failing to turn it back off.
    const unattendedShown = await win.isVisible('#ai-unattended-group');
    check('autonomy is offered exactly when the CLI supports it',
      unattendedShown === caps.unattended,
      `cli.unattended=${caps.unattended} shown=${unattendedShown}`);

    if (caps.unattended) {
      // The stored value is authoritative, and anything but an explicit "true"
      // must read as off — "unknown" shown as on would be the one dangerous
      // way to be wrong.
      const stored = await app.evaluate(async ({ ipcMain }) =>
        ipcMain._invokeHandlers.get('get-ai-agent-full')({}));
      const boxState = await win.isChecked('#ai-unattended');
      check('autonomy checkbox matches what the agent config actually stores',
        boxState === (stored.unattended === 'true'),
        `stored=${stored.unattended} checked=${boxState}`);

      // Enabling asks first; declining must leave it off.
      const declined = await win.evaluate(async () => {
        const real = window.confirm;
        window.confirm = () => false;
        const box = document.getElementById('ai-unattended');
        box.checked = true;
        window.onUnattendedChange();
        const after = box.checked;
        window.confirm = real;
        return after;
      });
      check('declining the autonomy prompt leaves it off', declined === false);

      // Accepting shows the warning, so the consequence is on screen while it
      // is on rather than only in the dialog that has since closed.
      const accepted = await win.evaluate(async () => {
        const real = window.confirm;
        window.confirm = () => true;
        const box = document.getElementById('ai-unattended');
        box.checked = true;
        window.onUnattendedChange();
        const state = {
          checked: box.checked,
          warning: document.getElementById('ai-unattended-warning').style.display
        };
        box.checked = false;
        window.onUnattendedChange();
        state.warningAfterOff = document.getElementById('ai-unattended-warning').style.display;
        window.confirm = real;
        return state;
      });
      check('accepting turns it on and shows the consequence',
        accepted.checked && accepted.warning === 'block', JSON.stringify(accepted));
      check('turning it off hides the warning again',
        accepted.warningAfterOff === 'none');

      // The flag must be sent in BOTH directions. Sending it only when enabling
      // would make the checkbox one-way — unticking it would silently leave the
      // agent unattended, which is the failure nobody would notice.
      const sent = await win.evaluate(async () => {
        const ipc = require('electron').ipcRenderer;
        const realInvoke = ipc.invoke.bind(ipc);
        const runs = {};
        for (const on of [true, false]) {
          document.getElementById('ai-unattended').checked = on;
          ipc.invoke = async (channel, a, b, c) => {
            // The save is routed to a HOST now rather than spawned locally — a
            // Windows install has no local CLI, which is what issue #64 hit. The
            // flags checked below are unchanged; only the channel moved.
            //   execute-zeltro-stream-on(hostId, subcommand, args)
            if (channel === 'execute-zeltro-stream-on' && b === 'ai-set') {
              runs[on ? 'on' : 'off'] = { host: a, args: (c || []).slice() };
              return { code: 1, stdout: '', stderr: 'intercepted by test' };
            }
            return realInvoke(channel, a, b, c);
          };
          await window.saveAiSettings();
        }
        ipc.invoke = realInvoke;
        return runs;
      });
      check('enabling sends --allow-unattended',
        JSON.stringify(sent.on?.args || []).includes('--allow-unattended'), JSON.stringify(sent.on));
      check('disabling sends --no-allow-unattended, not silence',
        JSON.stringify(sent.off?.args || []).includes('--no-allow-unattended'), JSON.stringify(sent.off));
      // Issue #64: this spawned `zeltro` locally, and a Windows install has no
      // local CLI by design — the report was `spawn zeltro ENOENT`.
      check('the AI settings save targets a host rather than spawning locally',
        typeof sent.on?.host === 'string' && sent.on.host.length > 0, JSON.stringify(sent.on));
    }

    // Switching agents must clear the previous agent's validation message —
    // "aider requires a model" sitting under a field marked (optional) was
    // visible in a screenshot while every assertion passed.
    check('switching agents clears the stale validation error',
      ((await win.textContent('#ai-model-error')) || '').trim() === '',
      await win.textContent('#ai-model-error'));

    await screenshot(win, '08-ai-settings');

    // --- Themes ----------------------------------------------------------
    // The risk here is not "does the attribute change" but "does the theme
    // leave anything unreadable". Contrast is asserted numerically rather than
    // eyeballed from the screenshots, because a low-contrast theme looks fine
    // in a thumbnail and is miserable to actually use.
    console.log('\nthemes');
    await win.click(t('settings-tab-appearance'));
    await win.waitForTimeout(150);

    const swatches = await win.locator('[data-theme-option]').evaluateAll((els) =>
      els.map((e) => e.dataset.themeOption));
    check('offers all five themes',
      ['retro', 'dark', 'light', 'matrix', 'zeltro'].every((x) => swatches.includes(x)),
      swatches.join(','));

    // Relative luminance per WCAG, so the ratio below is the real thing rather
    // than a rough proxy.
    const contrast = (hex1, hex2) => {
      const lum = (hex) => {
        const c = hex.replace('#', '');
        const v = [0, 2, 4].map((i) => {
          const s = parseInt(c.slice(i, i + 2), 16) / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
      };
      const [a, b] = [lum(hex1), lum(hex2)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    };

    for (const theme of ['retro', 'dark', 'light', 'matrix', 'zeltro']) {
      await win.click(t(`theme-${theme}`));
      await win.waitForTimeout(200);

      const applied = await win.evaluate(() =>
        document.documentElement.getAttribute('data-theme'));
      check(`${theme}: applies to the document`, applied === theme, applied);

      const readable = await win.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        return {
          bg: cs.getPropertyValue('--bg-primary').trim(),
          fg: cs.getPropertyValue('--text-primary').trim(),
          muted: cs.getPropertyValue('--text-muted').trim(),
          termBg: cs.getPropertyValue('--term-bg').trim(),
          termFg: cs.getPropertyValue('--term-fg').trim()
        };
      });

      // 4.5:1 is the WCAG AA threshold for body text.
      const bodyRatio = contrast(readable.bg, readable.fg);
      check(`${theme}: body text clears 4.5:1 (${bodyRatio.toFixed(1)}:1)`, bodyRatio >= 4.5);

      // Muted text is secondary, so 3:1 (AA large / UI) is the bar.
      const mutedRatio = contrast(readable.bg, readable.muted);
      check(`${theme}: muted text clears 3:1 (${mutedRatio.toFixed(1)}:1)`, mutedRatio >= 3);

      // The one the user explicitly called out: a theme that turns terminal
      // output into mush is worse than not having the theme.
      const termRatio = contrast(readable.termBg, readable.termFg);
      check(`${theme}: terminal text clears 4.5:1 (${termRatio.toFixed(1)}:1)`, termRatio >= 4.5);

      // A status light is a traffic light, not a theme accent. The Zeltro
      // theme's --accent-green is blue, and every running project's light
      // turned blue with it.
      const dot = await win.evaluate(() => {
        const running = document.querySelector('.project-status-dot.running');
        const stopped = document.querySelector('.project-status-dot.stopped');
        return { running: running && getComputedStyle(running).backgroundColor,
                 stopped: stopped && getComputedStyle(stopped).backgroundColor };
      });
      if (dot.running) check(`${theme}: a running project's light is green`, dot.running === 'rgb(16, 185, 129)', dot.running);
      if (dot.stopped) check(`${theme}: a stopped project's light is red`, dot.stopped === 'rgb(239, 68, 68)', dot.stopped);

      // Each theme has its own backdrop: Retro's mountains and Light's pattern
      // in CSS, the other three animated on the background canvas.
      const bg = await win.evaluate(() => ({
        ...window.__themeBackground(),
        mountains: getComputedStyle(document.body, '::after').display !== 'none',
        image: getComputedStyle(document.body).backgroundImage.slice(0, 40),
        repeat: getComputedStyle(document.body).backgroundRepeat
      }));
      // Retro's outrun sunset, Matrix's rain, Zeltro's glitch blocks and Dark's
      // night sky are animated; Light's Trapper Keeper pattern is static CSS.
      check(`${theme}: has its own background`,
        theme === 'light' ? !bg.canvas && !bg.mountains && /svg/.test(bg.image) && /^repeat/.test(bg.repeat)
        : bg.canvas && bg.running && bg.theme === theme && !bg.mountains,
        JSON.stringify(bg));

      await screenshot(win, `08-theme-${theme}`);
    }

    // Zeltro's accents are their own colours, not five shades of blue: Stop,
    // Trash and Start were all blue.
    {
      await win.evaluate(() => window.selectTheme('zeltro'));
      const zp = await win.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        return ['--neon-pink', '--neon-purple', '--neon-orange', '--accent-green', '--accent-blue']
          .map((v) => cs.getPropertyValue(v).trim().toLowerCase());
      });
      check('the Zeltro theme is not monochrome blue', new Set(zp).size === zp.length, zp.join(' '));
      // A glitch must be drawable without error, not just scheduled.
      const errsBefore = pageErrors.length;
      await win.evaluate(() => window.__zeltroGlitch());
      await win.waitForTimeout(400);
      check('a Zeltro glitch draws without errors', pageErrors.length === errsBefore, pageErrors.slice(errsBefore).join('; '));

      // Reduced motion gets a still frame, not an animation.
      await win.emulateMedia({ reducedMotion: 'reduce' });
      await win.evaluate(() => window.selectTheme('matrix'));
      await win.waitForTimeout(300);
      const still = await win.evaluate(() => window.__themeBackground());
      check('reduced motion draws the background once and stops', still.canvas && !still.running, JSON.stringify(still));
      await win.emulateMedia({ reducedMotion: 'no-preference' });
      await win.evaluate(() => window.selectTheme('retro'));
    }

    // Every ANSI colour must be legible on its own theme's terminal background.
    // Light is the one that breaks if the palette is copied from a dark theme:
    // bright yellow and bright white on white are invisible. A build printing
    // npm warnings is the first place a user would notice, so assert it here.
    const palettes = await win.evaluate(() => window.__terminalThemes || null);
    check('terminal palettes exposed for assertion', !!palettes);

    if (palettes) {
      const ansiNames = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
        'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta',
        'brightCyan', 'brightWhite'];
      for (const [theme, pal] of Object.entries(palettes)) {
        // 3:1 is the bar for coloured terminal output: it is decoration on top
        // of text that is already legible in the default foreground, and
        // holding ANSI green to 4.5:1 would force it grey-dark on every theme.
        const weak = ansiNames
          .map((n) => [n, contrast(pal.background, pal[n])])
          .filter(([, r]) => r < 3)
          .map(([n, r]) => `${n} ${r.toFixed(1)}:1`);
        check(`${theme}: every ANSI colour clears 3:1 on its terminal background`,
          weak.length === 0, weak.join(', '));
      }
    }

    // Back to the default so the rest of the run and the screenshots are
    // consistent with every previous baseline.
    await win.click(t('theme-retro'));
    await win.waitForTimeout(200);

    await win.click(t('settings-tab-ai'));
    await win.waitForTimeout(150);
    await win.click('#settings-modal .modal-close');
    await win.waitForTimeout(300);

    // --- Loading overlay output -----------------------------------------
    // Scaffolding runs composer/npm/pip for minutes; the overlay used to show a
    // spinner and nothing else, and it is what captured the nestjs failure.
    console.log('\nloading overlay');
    const overlay = await win.evaluate(async () => {
      window.showLoadingOverlay('Test', 'streaming', true);
      const before = document.getElementById('loading-output').style.display;
      // Simulate what execute-command-stream sends.
      window.__feedOverlay('hello from the CLI\n');
      await new Promise((r) => setTimeout(r, 200));
      const text = document.getElementById('loading-output').textContent;
      window.hideLoadingOverlay();
      const after = document.getElementById('loading-output').style.display;
      return { before, text, afterHidden: after };
    });
    check('overlay shows an output pane when streaming', overlay.before === 'block', overlay.before);
    check('overlay renders streamed output', /hello from the CLI/.test(overlay.text || ''), overlay.text);

    const quiet = await win.evaluate(() => {
      window.showLoadingOverlay('Test', 'no stream');
      const shown = document.getElementById('loading-output').style.display;
      window.hideLoadingOverlay();
      return shown;
    });
    check('overlay stays clean for short actions', quiet === 'none', quiet);

    // A failed create keeps the overlay up with its output, rather than
    // concatenating all of stdout — curl progress bars included — into a toast.
    const failState = await win.evaluate(async () => {
      window.showLoadingOverlay('Creating', 'working', true);
      window.__feedOverlay('some/output\nComposer could not find a composer.json file\n');
      window.failLoadingOverlay('Could not create the project', 'zeltro new exited with code 1.');
      await new Promise((r) => setTimeout(r, 200));
      const spinner = document.querySelector('#loading-overlay .loading-spinner');
      return {
        overlayVisible: document.getElementById('loading-overlay').style.display !== 'none',
        outputVisible: document.getElementById('loading-output').style.display === 'block',
        outputKept: document.getElementById('loading-output').textContent.includes('composer.json'),
        dismissShown: document.getElementById('loading-dismiss').style.display !== 'none',
        spinnerHidden: spinner.style.display === 'none',
        message: document.getElementById('loading-message').textContent
      };
    });
    check('failure keeps the overlay and its output on screen',
      failState.overlayVisible && failState.outputVisible && failState.outputKept,
      JSON.stringify(failState));
    check('failure swaps the spinner for a dismiss button',
      failState.spinnerHidden && failState.dismissShown, JSON.stringify(failState));

    await win.evaluate(() => window.hideLoadingOverlay());
    const restored = await win.evaluate(() => ({
      spinner: document.querySelector('#loading-overlay .loading-spinner').style.display,
      dismiss: document.getElementById('loading-dismiss').style.display
    }));
    check('dismissing restores the overlay for next time',
      restored.spinner !== 'none' && restored.dismiss === 'none', JSON.stringify(restored));

    // The Terminals window is gone. Sessions live in project tiles, which the
    // tile-terminal section below covers — a separate window that tracked
    // sessions in tabs was a second home for something that already had one.

// --- AI sessions in the workspace -----------------------------------
    //
    // Projects are a list on the left; the selected project's session fills
    // everything to the right. The list is rebuilt on every poll and the
    // workspace never is, so the old tile-terminal hazards cannot recur — these
    // checks make sure they don't, and cover what replaced them.
    if (expectedProjects > 0) {
      console.log('\nworkspace sessions');
      const names = await win.evaluate(() => window.__visibleProjects().filter((p) => !window.isDisabled(p)).map((p) => p.name));
      const [first, second] = names;
      if (!first) check('a visible project exists to host a session', false, 'no visible projects');

      // The project page shows the idea it was created from, folded away and
      // escaped. Seeded in the cache: the suite never writes into a project.
      if (first) {
        const shownIdea = await win.evaluate((n) => {
          const key = projectKey('local', n);
          ideaCache.set(key, 'Catch webhooks <b>raw</b>\nline two');
          selectProject(key);
          const el = document.querySelector('[data-testid="workspace-idea"]');
          const out = el ? { open: el.open, text: el.querySelector('.workspace-idea-text').textContent,
            bold: !!el.querySelector('b') } : null;
          if (el) el.open = true;
          return out;
        }, first);
        check('the project page shows the idea it was created from, folded and escaped',
          !!shownIdea && !shownIdea.open && !shownIdea.bold && shownIdea.text === 'Catch webhooks <b>raw</b>\nline two',
          JSON.stringify(shownIdea));
        await screenshot(win, '08a-project-idea');
        await win.evaluate((n) => { ideaCache.delete(projectKey('local', n)); selectProject(''); }, first);
      }

      const echoLoop = 'stty -echo; echo ws-hello; while IFS= read -r l; do printf "GOT: %s\\n" "$l"; done';
      const open = (name) => win.evaluate(async ([n, cmd]) => {
        await window.openAgentTerminal({ title: '✨ ' + n, status: 'test', cwd: '/tmp', command: 'bash',
          args: ['-c', cmd], sessionKey: 'ws-' + n, project: n });
        await new Promise((r) => setTimeout(r, 700));
      }, [name, echoLoop]);

      if (first) {
        await open(first);
        const placed = await win.evaluate((n) => {
          const view = document.querySelector(`[data-testid="session-${CSS.escape(n)}"]`);
          const dock = document.querySelector(`[data-testid="dock-${CSS.escape(n)}"]`);
          const tabView = document.querySelector(`[data-testid="project-view-${CSS.escape(n)}"]`);
          const ws = document.getElementById('workspace').getBoundingClientRect();
          const t = tabView?.getBoundingClientRect();
          const list = document.getElementById('projects-grid');
          return {
            inDock: !!view && !!dock && dock.contains(view),
            inList: !!view && list.contains(view),
            // The tab fills the workspace, give or take a pixel.
            fills: !!t && Math.abs(t.width - ws.width) < 2 && Math.abs(t.height - ws.height) < 2,
            tab: !!document.querySelector(`[data-testid="tab-${CSS.escape(n)}"].active`),
            badge: !!document.querySelector(`[data-testid="row-session-${CSS.escape(n)}"]`),
            homeHidden: getComputedStyle(document.getElementById('home-view')).display === 'none'
          };
        }, first);
        check('a session opens in its project\'s tab, in the dock, not on Home',
          placed.inDock && !placed.inList && placed.homeHidden, JSON.stringify(placed));
        check('the project\'s tab fills the workspace top to bottom, edge to edge', placed.fills, JSON.stringify(placed));
        check('its tab is showing and its card carries a session badge', placed.badge && placed.tab, JSON.stringify(placed));
        await screenshot(win, '08-workspace-session');

        // The list is rebuilt on every poll; the terminal must not notice.
        const survived = await win.evaluate(async (n) => {
          const before = document.querySelector('#workspace .xterm-screen');
          window.renderProjects();
          await new Promise((r) => setTimeout(r, 300));
          const after = document.querySelector('#workspace .xterm-screen');
          return { sameNode: !!before && before === after, sessions: window.__terminalCount() };
        }, first);
        check('a session survives the project list being rebuilt',
          survived.sameNode && survived.sessions === 1, JSON.stringify(survived));

        // Typing in the compose box survives a poll without any focus juggling,
        // because nothing around it is rebuilt.
        const composeSel = `[data-testid="compose-input-${first}"]`;
        await win.click(composeSel);
        await win.type(composeSel, 'still typing', { delay: 10 });
        await win.evaluate(() => window.loadProjects());
        await win.waitForTimeout(1500);
        const kept = await win.evaluate((sel) => {
          const el = document.querySelector(sel);
          return { focused: document.activeElement === el, value: el?.value };
        }, composeSel);
        check('the compose box keeps its text and focus through a refresh',
          kept.value === 'still typing' && kept.focused, JSON.stringify(kept));
        check('the attach button is rendered, not just defined',
          await win.locator(`[data-testid="compose-attach-${first}"]`).count() === 1);

        // Sending types it into the session, which echoes it back.
        await win.fill(composeSel, 'a line from compose');
        await win.click(`[data-testid="compose-send-${first}"]`);
        await win.waitForTimeout(700);
        check('sending the compose box delivers it to the session',
          /GOT: a line from compose/.test(await win.evaluate((n) => window.__terminalText(n), first) || ''));

        // A second project's session hides the first rather than ending it.
        if (second) {
          await open(second);
          const two = await win.evaluate(([a, b]) => ({
            count: window.__terminalCount(),
            active: window.__activeSession()?.project,
            firstHidden: document.querySelector(`[data-testid="session-${CSS.escape(a)}"]`).offsetParent === null
          }), [first, second]);
          check('opening another project hides the first session without ending it',
            two.count === 2 && two.active === second && two.firstHidden, JSON.stringify(two));

          // Its tab brings it back. (Not the card on Home: that would start a
          // stopped project.)
          await win.click(`[data-testid="tab-${first}"]`);
          await win.waitForTimeout(300);
          check('selecting a project\'s tab brings its session back',
            (await win.evaluate(() => window.__activeSession()?.project)) === first);
        }

        // The message box: open by default, folds to a bar, and grows upward
        // when its bar is dragged up — out of the terminal's room, never all
        // of it.
        {
          await win.evaluate(() => { localStorage.removeItem('zeltro-gui-compose'); window.setComposeCollapsed(false);
            window.setComposeHeight(96); });
          await win.waitForTimeout(300);
          const cm = () => win.evaluate(() => {
            const v = document.querySelector('.session-view.active');
            return { input: Math.round(v.querySelector('.tile-compose-input').getBoundingClientRect().height),
                     body: getComputedStyle(v.querySelector('.compose-body')).display,
                     viewport: Math.round(v.querySelector('.session-viewport').getBoundingClientRect().height) };
          });
          const opened = await cm();
          check('the message box is open by default', opened.body !== 'none' && opened.input === 96, JSON.stringify(opened));
          await win.click(`[data-testid="compose-toggle-${first}"]`);
          await win.waitForTimeout(300);
          const folded = await cm();
          check('the message box folds to its bar, giving the terminal the room',
            folded.body === 'none' && folded.viewport > opened.viewport + 80, JSON.stringify({ opened, folded }));
          // The unfold click must reach the bar: an unclipped terminal once
          // drew over it and took the click.
          await win.click(`[data-testid="compose-toggle-${first}"]`);
          await win.waitForTimeout(300);
          check('it unfolds again from the bar', (await cm()).body !== 'none');

          const grip = await win.locator(`[data-testid="compose-bar-${first}"] .compose-grip`).boundingBox();
          await win.mouse.move(grip.x + grip.width / 2, grip.y + 2);
          await win.mouse.down();
          await win.mouse.move(grip.x + grip.width / 2, grip.y - 120, { steps: 6 });
          await win.mouse.up();
          await win.waitForTimeout(300);
          const dragged = await cm();
          check('dragging its bar up grows it upward', Math.abs(dragged.input - 216) <= 3, JSON.stringify(dragged));
          check('the height is remembered', (await win.evaluate(() => JSON.parse(localStorage.getItem('zeltro-gui-compose')).height)) === dragged.input);
          await win.evaluate(() => window.setComposeHeight(99999));
          await win.waitForTimeout(200);
          check('it can never take the whole terminal', (await cm()).viewport > 100);
          await win.evaluate(() => { window.setComposeHeight(96); window.saveComposeLayout(); });
        }

        // Text size: every session, clamped, remembered.
        const sizes = await win.evaluate(async () => {
          window.setTerminalFontSize(13);
          document.querySelector('.session-view.active [data-testid="font-larger"]').click();
          document.querySelector('.session-view.active [data-testid="font-larger"]').click();
          await new Promise((r) => setTimeout(r, 100));
          const after = { size: window.__terminalFontSize(), all: window.__terminalFontSizes(),
            stored: localStorage.getItem('zeltro-gui-terminal-font') };
          window.setTerminalFontSize(99);
          const clamped = window.__terminalFontSize();
          window.setTerminalFontSize(13);
          return { ...after, clamped };
        });
        check('A+ grows the text in every session, not just the visible one',
          sizes.size === 15 && sizes.all.every((n) => n === 15), JSON.stringify(sizes));
        check('the text size is remembered', sizes.stored === '15', JSON.stringify(sizes));
        check('an out-of-range size is refused, leaving the size as it was', sizes.clamped === 15, JSON.stringify(sizes));

        const wheel = await win.evaluate(async () => {
          const vp = document.querySelector('.session-view.active .session-viewport');
          vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 50));
          const n = window.__terminalFontSize();
          window.setTerminalFontSize(13);
          return n;
        });
        check('Ctrl+scroll over the terminal grows the text', wheel === 14, String(wheel));

        // A filter must never hide a project whose agent is still running.
        const pinned = await win.evaluate(async (n) => {
          window.toggleEmojiFilter('⛔');
          await new Promise((r) => setTimeout(r, 200));
          const still = !!document.querySelector(`[data-testid="project-row-${CSS.escape(n)}"]`);
          window.resetFilters();
          return still;
        }, first);
        check('a filter cannot hide a project with a live session', pinned);

        // --- Agent bus, both ends real ---------------------------------------
        //
        // The CLI's `zeltro send` against peers.json this app publishes, into
        // the scratch bus directory the suite launched with.
        const busCaps = await win.evaluate(() => require('electron').ipcRenderer.invoke('get-ai-caps', 'local'));
        if (busCaps.bus && second) {
          await win.waitForTimeout(800);
          const projectsDir = await win.evaluate(() => require('electron').ipcRenderer.invoke('get-projects-dir-on', 'local'));
          const send = require('child_process').spawnSync('zeltro',
            ['send', second, '--', 'hello over the bus'],
            { cwd: require('path').join(projectsDir, first), env: { ...process.env, ZELTRO_BUS_DIR: TEST_BUS_DIR }, encoding: 'utf8' });
          check('zeltro send accepts a session this app published', send.status === 0, send.stdout + send.stderr);
          await win.waitForTimeout(3500);
          const got = await win.evaluate((n) => window.__terminalText(n), second) || '';
          check('a message from one project arrives in another\'s terminal, marked with its sender',
            new RegExp(`GOT: \\[Zeltro message from ${first}@\\S+\\] hello over the bus`).test(got), got.slice(-400));

          // --- Agents asking the app (`zeltro gui`) ----------------------------
          //
          // The suite plays the CLI: a request file in <bus>/gui/requests, as
          // `zeltro gui` writes it, and the reply read back from gui/replies.
          {
            const fsG = require('fs');
            const pathG = require('path');
            const guiDir = pathG.join(TEST_BUS_DIR, 'gui');
            let seq = 0;
            const ask = async (action, args, session = '') => {
              const id = `suite-${Date.now()}-${++seq}`;
              fsG.mkdirSync(pathG.join(guiDir, 'requests'), { recursive: true });
              const tmp = pathG.join(guiDir, 'requests', `.${id}.tmp`);
              fsG.writeFileSync(tmp, JSON.stringify({ version: 1, id, action, args,
                from: { project: first, host: 'suite', session }, sent_at: new Date().toISOString() }));
              fsG.renameSync(tmp, pathG.join(guiDir, 'requests', `${id}.json`));
              return id;
            };
            const reply = async (id, ms = 10000) => {
              const f = pathG.join(guiDir, 'replies', `${id}.json`);
              for (let i = 0; i < ms / 250; i++) {
                if (fsG.existsSync(f)) { const r = JSON.parse(fsG.readFileSync(f, 'utf8')); fsG.unlinkSync(f); return r; }
                await win.waitForTimeout(250);
              }
              return null;
            };

            // Questions go in the chat now (Shawn, Nov 2026): `gui ask` is
            // refused, with that said, and no dialog opens.
            let id = await ask('ask', { question: 'Push to the new repo now?', options: ['Yes', 'Not yet'], default: 'Yes' });
            let r = await reply(id);
            check('an agent\'s pop-up question is refused, telling it to ask in the chat',
              r?.status === 'refused' && /chat/i.test(r.error || '') && !(await win.isVisible('#gui-dialog-modal.show')), JSON.stringify(r));
            const perm = (fsG.statSync(pathG.join(guiDir, 'replies')).mode & 0o777).toString(8);
            check('replies are private to the user', perm === '700', perm);

            // Withdrawn: the CLI gave up waiting after the app had picked the
            // request up, and left gui/cancel/<id>. The dialog closes, unanswered.
            id = await ask('secret', { name: 'WITHDRAWN_KEY', file: '.env' });
            await win.waitForSelector('#gui-dialog-modal.show', { timeout: 8000 });
            fsG.mkdirSync(pathG.join(guiDir, 'cancel'), { recursive: true });
            fsG.writeFileSync(pathG.join(guiDir, 'cancel', id), '');
            await win.waitForSelector('#gui-dialog-modal.show', { state: 'hidden', timeout: 8000 }).catch(() => {});
            r = await reply(id, 2500);
            check('a request the agent withdrew closes its dialog, and gets no reply',
              !(await win.isVisible('#gui-dialog-modal.show')) && r === null
              && !fsG.existsSync(pathG.join(guiDir, 'cancel', id)), JSON.stringify(r));

            id = await ask('secret', { name: 'STRIPE_KEY', file: '.env', reason: 'Payments need it' });
            await win.waitForSelector('#gui-dialog-modal.show', { timeout: 8000 });
            check('a secret is asked for in a masked field',
              (await win.getAttribute(t('gui-dialog-input'), 'type')) === 'password');
            await win.fill(t('gui-dialog-input'), 'sk_test_suite');
            await win.click(t('gui-dialog-button-1'));
            r = await reply(id);
            check('the secret goes to the CLI in the reply, for it to write to the file', r?.status === 'ok' && r.result?.value === 'sk_test_suite');
            check('the field is cleared once used', (await win.inputValue(t('gui-dialog-input'))) === '');

            id = await ask('settings', { tab: 'github', reason: 'Sign in so I can create the repo' });
            await win.waitForSelector('#settings-modal.show', { timeout: 8000 });
            r = await reply(id);
            const banner = await win.textContent(t('settings-agent-request'));
            check('an agent can open a Settings tab, and says why',
              r?.status === 'ok' && await win.isVisible('[data-settings-panel="github"]')
              && banner.includes(first) && banner.includes('Sign in so I can create the repo'), banner);
            await screenshot(win, '34-agent-settings');
            await win.evaluate(() => window.closeAllModals());

            await ask('notify', { level: 'danger', title: 'Deploy failed', message: 'The build exited with code 1.' });
            await win.waitForSelector(t('agent-toast-danger'), { timeout: 8000 });
            check('a danger notification shows, titled with the project',
              (await win.textContent(t('agent-toast-danger'))).includes(`${first}: Deploy failed`));
            await ask('notify', { level: 'warning', title: 'Low disk' });
            await ask('notify', { level: 'info', title: 'Admin login', message: 'user: admin  password: suite' });
            await ask('notify', { level: 'success', title: 'Header is blue now' });
            await win.waitForSelector(t('agent-toast-success'), { timeout: 8000 });
            check('info, success, warning and danger each look different',
              await win.locator(t('agent-toast-warning')).count() === 1 && await win.locator(t('agent-toast-info')).count() === 1);
            check('…and each is kept in the project\'s Notices list',
              await win.evaluate((n) => (projectNotices.get(projectKey('local', n)) || []).map((x) => x.level).join(','), first) === 'success,info,warning,danger');
            await screenshot(win, '35-agent-notifications');
            await win.evaluate(() => document.querySelectorAll('.agent-toast').forEach((e) => e.remove()));

            // Events only mark a project the user is not looking at.
            await win.evaluate((n) => window.selectProject(window.projectKey('local', n)), second);
            await ask('event', { event: 'needs-input' });
            await win.waitForSelector(`[data-testid="row-attention-${first}"]`, { timeout: 8000 });
            check('an agent that needs you marks its project', await win.getAttribute(`[data-testid="row-attention-${first}"]`, 'class') === 'row-attention input');
            await win.evaluate((n) => window.selectProject(window.projectKey('local', n)), first);
            check('looking at the project clears the mark', await win.locator(`[data-testid="row-attention-${first}"]`).count() === 0);
            await win.evaluate(() => document.querySelectorAll('.agent-toast').forEach((e) => e.remove()));

            id = await ask('open', { url: 'file:///etc/passwd' });
            r = await reply(id);
            check('open refuses anything but http and https', r?.status === 'refused', JSON.stringify(r));
            id = await ask('delete-project', {});
            r = await reply(id);
            check('an action the app does not offer is refused, not guessed at', r?.status === 'refused', JSON.stringify(r));

            // Both ends real: the CLI's own `zeltro gui`, run as the agent in
            // that session would run it.
            {
              const sid = await win.evaluate((n) => [...terminalSessions.values()].find((s) => s.project === n)?.id, first);
              const dir = await win.evaluate(() => require('electron').ipcRenderer.invoke('get-projects-dir-on', 'local'));
              const env = { ...process.env, ZELTRO_BUS_DIR: TEST_BUS_DIR, ZELTRO_GUI_SESSION: sid };
              const cwd = pathG.join(dir, first);
              const note = require('child_process').spawnSync('zeltro',
                ['gui', 'notify', '--level', 'warning', 'From the real CLI'], { cwd, env, encoding: 'utf8' });
              await win.waitForSelector(t('agent-toast-warning'), { timeout: 8000 }).catch(() => {});
              check('zeltro gui notify shows in the app', note.status === 0
                && (await win.locator(t('agent-toast-warning')).allTextContents()).some((x) => x.includes('From the real CLI')),
                note.stdout + note.stderr);
              await win.evaluate(() => document.querySelectorAll('.agent-toast').forEach((e) => e.remove()));
              const caps = await win.evaluate(() => require('electron').ipcRenderer.invoke('get-ai-caps', 'local'));
              check('the host probe reports gui actions and which agents report their own turns',
                caps.gui === true && Array.isArray(caps.guiEventAgents), JSON.stringify(caps));
            }

            await win.evaluate(() => window.setAgentGuiEnabled(false));
            await win.waitForTimeout(500);
            id = await ask('ask', { question: 'Anyone?', options: ['Yes'] });
            r = await reply(id);
            check('turned off in Settings, requests are refused at once', r?.status === 'refused' && !(await win.isVisible('#gui-dialog-modal.show')), JSON.stringify(r));
            await win.evaluate(() => window.setAgentGuiEnabled(true));
          }

          const many = await win.evaluate(([a, b]) => window.__formatBusMessage(
            { id: 'x', from: { project: 'hub', host: 'h' }, to: [`${a}@h`, `${b}@h`], body: 'all hands', sent_at: '' }, `${a}@h`), [first, second]);
          check('a one-to-many message names the group and gives a reply-all',
            /to \S+, \S+\] all hands/.test(many) && /reply to all: zeltro send hub@h \S+ -- /.test(many), many);

          const bounce = await win.evaluate(([a]) => window.__deliverBusMessage({ id: 'y', from: { project: a, host: window.__busAddress(a).split('@')[1] },
            to: ['ghost@nowhere'], body: 'anyone?', sent_at: '' }), [first]);
          await win.waitForTimeout(500);
          check('an undeliverable message is bounced back to its sender',
            bounce.missing[0] === 'ghost@nowhere'
            && /Your message was not delivered to ghost@nowhere/.test(await win.evaluate((n) => window.__terminalText(n), first) || ''));
        } else {
          console.log('  – installed CLI has no agent bus; skipping the end-to-end message check');
        }

        await win.evaluate(() => window.__killAllTerminals());
        await win.waitForTimeout(600);
        check('closing sessions removes their views and badges',
          await win.evaluate(() => document.querySelectorAll('.session-view, .row-session').length === 0
            && window.__terminalCount() === 0));
      }
    }

    // --- Interface size ---------------------------------------------------
    //
    // Everything, not just the terminal: Electron's zoom factor, owned by the
    // page so it is remembered and shown in Appearance, with the View menu,
    // Ctrl+=/−/0 and Ctrl+scroll all going through it.
    console.log('\ninterface size');
    {
      await win.evaluate(() => window.setUiZoom(1));
      await win.evaluate(() => window.showSettings('appearance'));
      await win.click(t('ui-zoom-in'));
      await win.waitForTimeout(250);
      const z1 = await win.evaluate(() => ({ ...window.__uiZoom(), stored: localStorage.getItem('zeltro-gui-ui-zoom') }));
      check('A+ in Appearance scales the whole interface',
        z1.setting === 1.1 && Math.abs(z1.actual - 1.1) < 0.01, JSON.stringify(z1));
      check('the interface size is remembered', z1.stored === '1.1', JSON.stringify(z1));
      check('the readout shows it', (await win.textContent('#ui-zoom-readout')) === '110%');

      // What the View menu and Ctrl+= send.
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('ui-zoom', 1));
      await win.waitForTimeout(250);
      check('the menu / keyboard steps it through the same setting',
        (await win.evaluate(() => window.__uiZoom().setting)) === 1.25);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('ui-zoom', 0));
      await win.waitForTimeout(250);
      check('Ctrl+0 resets it', Math.abs((await win.evaluate(() => window.__uiZoom().actual)) - 1) < 0.01);

      const zoomMenu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items
        .find((i) => i.label === 'View').submenu.items.map((i) => `${i.label}:${i.accelerator || ''}:${i.role || ''}`));
      check('the View menu drives the setting, not Chromium\'s own zoom',
        zoomMenu.includes('Zoom In:CmdOrCtrl+=:') && zoomMenu.includes('Zoom Out:CmdOrCtrl+-:')
        && zoomMenu.includes('Actual Size:CmdOrCtrl+0:') && !zoomMenu.some((m) => /zoomin|zoomout|resetzoom/i.test(m)),
        zoomMenu.join(' | '));
      const headHtml = require('fs').readFileSync(require('path').join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
      check('the stored size is applied before first paint',
        /<head>[\s\S]*zeltro-gui-ui-zoom[\s\S]*setZoomFactor[\s\S]*<\/head>/.test(headHtml));
      await win.evaluate(() => { window.setUiZoom(1); window.closeAllModals(); });
    }

    // --- The terminals window and tile terminals are gone ---------------------
    {
      const rendererSrcT = require('fs').readFileSync(
        require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
      const htmlSrcT = require('fs').readFileSync(
        require('path').join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
      check('the terminals window is removed, not just hidden',
        !/build-terminal-modal|terminals-button|terminal-tabs/.test(htmlSrcT)
        && !/function showTerminals|function activateTerminal/.test(rendererSrcT));
      check('tile-hosted terminals are removed, not just unused',
        !/function (detachTileTerminals|reattachTileTerminals|toggleTileTerminal|anchorSliver)/.test(rendererSrcT));
      check('plain Enter does not send the compose box',
        /e\.key === 'Enter' && \(e\.ctrlKey \|\| e\.metaKey\)/.test(rendererSrcT));
      const enCatT = JSON.parse(require('fs').readFileSync(
        require('path').join(require('./helpers').ROOT, 'src/i18n/en.json'), 'utf8'));
      check('the send chord is stated in the placeholder',
        rendererSrcT.includes("'panel.session.composePlaceholder'")
        && /Ctrl\+Enter to send/.test(enCatT['panel.session.composePlaceholder'] || ''));
      const attachBlock = rendererSrcT.slice(rendererSrcT.indexOf('async function attachFiles'),
                                             rendererSrcT.indexOf('function sendCompose'));
      check('an attachment lands in the compose box, not straight at the agent',
        /compose-input-/.test(attachBlock) && !/sendCompose\(/.test(attachBlock));
      check('attachments are named in the message, not counted', /result\.attached\.join/.test(attachBlock));
      const attachMain = require('fs').readFileSync(
        require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
      const attachHandler = attachMain.slice(attachMain.indexOf("ipcMain.handle('attach-files'"),
                                             attachMain.indexOf("ipcMain.handle('choose-files'"));
      check('remote attachments go over sftp to the project host',
        /fastPut/.test(attachHandler) && /projects-dir/.test(attachHandler));
      check('an attachment cannot escape the uploads folder', /safeUploadName/.test(attachHandler));
      // A classic script's top-level function IS a window property. An export
      // under the same name but a different value replaces the real function —
      // which is how bus delivery once typed nothing at all.
      const funcs = new Set([...rendererSrcT.matchAll(/^(?:async\s+)?function\s+(\w+)/gm)].map((m) => m[1]));
      const shadowing = [...rendererSrcT.matchAll(/^\(window as any\)\.(\w+)\s*=\s*([^;\n]+)/gm)]
        .filter((m) => funcs.has(m[1]) && m[2].trim() !== m[1]).map((m) => m[1]);
      check('no window export replaces the function it is named after', shadowing.length === 0, shadowing.join(', '));
    }

    // --- Languages --------------------------------------------------------
    //
    // The GUI is translated; the CLI's own output stays English. These check
    // the catalogues themselves, that switching works everywhere it should,
    // and — with the pseudo-language, which brackets every translated string —
    // that no visible text slipped past tr().
    console.log('\nlanguages');
    {
      const fsL = require('fs');
      const pathL = require('path');
      const ROOTL = require('./helpers').ROOT;
      const i18nMod = require(pathL.join(ROOTL, 'dist/i18n.js'));
      const readCat = (code) => JSON.parse(fsL.readFileSync(pathL.join(ROOTL, 'src/i18n', `${code}.json`), 'utf8'));
      const en = readCat('en');
      const PLURAL = /_(zero|one|two|few|many|other)$/;
      const placeholders = (v) => [...String(v).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
      const tags = (v) => [...String(v).matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1].toLowerCase()).sort().join(',');
      const bases = new Set(Object.keys(en).filter((k) => PLURAL.test(k)).map((k) => k.replace(PLURAL, '')));
      const singles = Object.keys(en).filter((k) => !PLURAL.test(k));

      check('the English catalogue is not empty', Object.keys(en).length > 100, `${Object.keys(en).length} keys`);
      check('no English value is empty', !Object.entries(en).some(([, v]) => !String(v).trim()));
      check('only _html keys carry markup in English',
        Object.entries(en).filter(([k, v]) => /<[a-z]/i.test(v) && !/_html(_(one|other))?$/.test(k)).length === 0,
        Object.entries(en).filter(([k, v]) => /<[a-z]/i.test(v) && !/_html(_(one|other))?$/.test(k)).map(([k]) => k).slice(0, 5).join(', '));

      for (const lang of i18nMod.LANGUAGES.filter((l) => l.code !== 'en')) {
        let cat = {};
        try { cat = readCat(lang.code); } catch { /* reported below */ }
        const missing = singles.filter((k) => !(k in cat))
          .concat([...bases].filter((b) => !(`${b}_other` in cat)).map((b) => `${b}_other`));
        check(`${lang.code}: every string is translated`, missing.length === 0,
          `${missing.length} missing, e.g. ${missing.slice(0, 4).join(', ')}`);
        const badVars = Object.keys(cat).filter((k) => {
          const base = k.replace(PLURAL, '');
          const ref = en[k] ?? en[`${base}_other`] ?? en[`${base}_one`];
          if (ref === undefined) return false;
          // A plural form may drop {count} (Japanese "items" needs none), but
          // may not invent or lose any other placeholder.
          const want = placeholders(ref).split(',').filter((p) => p && !(PLURAL.test(k) && p === 'count')).join(',');
          const got = placeholders(cat[k]).split(',').filter((p) => p && !(PLURAL.test(k) && p === 'count')).join(',');
          return want !== got;
        });
        check(`${lang.code}: placeholders match English`, badVars.length === 0, badVars.slice(0, 4).join(', '));
        const badTags = Object.keys(cat).filter((k) => /_html/.test(k) && en[k] !== undefined && tags(en[k]) !== tags(cat[k]));
        check(`${lang.code}: markup matches English`, badTags.length === 0, badTags.slice(0, 4).join(', '));
        const extra = Object.keys(cat).filter((k) => !(k in en) && !bases.has(k.replace(PLURAL, '')));
        check(`${lang.code}: no stale keys`, extra.length === 0, extra.slice(0, 4).join(', '));
        const same = singles.filter((k) => cat[k] === en[k]).length;
        check(`${lang.code}: actually translated (not English copied through)`,
          same < singles.length * 0.25, `${same}/${singles.length} identical to English`);
      }

      // Switching: the window, the menu, and what is remembered.
      await win.evaluate(() => window.setUiLanguage('es'));
      await win.waitForTimeout(400);
      const es = readCat('es');
      const switched = await win.evaluate(() => ({
        lang: document.documentElement.lang,
        create: document.querySelector('[data-testid="create-ai"]')?.textContent?.trim(),
        state: window.__i18n()
      }));
      check('switching language relabels the window',
        switched.lang === 'es' && switched.create === (es['common.createWithAi'] || '').trim(), JSON.stringify(switched));
      const menuLabel = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map((i) => i.label));
      check('the app menu follows the language', menuLabel.includes(es['menu.file']) && menuLabel.includes(es['menu.help']),
        menuLabel.join(' | '));
      const stored = JSON.parse(fsL.readFileSync(pathL.join(require('./helpers').testUserDataDir(), 'ui-settings.json'), 'utf8'));
      check('the choice is remembered', stored.language === 'es' && stored.languageChosen === true, JSON.stringify(stored));

      // The agent is asked to reply in it — the CLI turns this into each
      // agent's own instruction (zeltro-cli#78).
      if (expectedProjects > 0) {
        const target = await win.evaluate(() => window.__visibleProjects().filter((p) => !window.isDisabled(p))[0]?.name);
        const envOf = async () => {
          await win.evaluate(async (n) => {
            await window.openAgentTerminal({ title: 'lang', status: 't', cwd: '/tmp', command: 'sh',
              args: ['-c', 'echo "LANGVAR=[${ZELTRO_AI_LANGUAGE-unset}]"; sleep 30'], sessionKey: 'lang-' + Math.random(), project: n });
            await new Promise((r) => setTimeout(r, 900));
          }, target);
          const text = await win.evaluate((n) => window.__terminalText(n), target) || '';
          await win.evaluate(() => window.__killAllTerminals());
          await win.waitForTimeout(300);
          return (text.match(/LANGVAR=\[([^\]]*)\]/) || [])[1];
        };
        check('an agent session is asked to reply in the chosen language', (await envOf()) === 'Spanish');
        await win.evaluate(() => window.setAgentLanguage(false));
        check('…unless that is switched off', (await envOf()) === 'unset');
        await win.evaluate(() => window.setAgentLanguage(true));
      }

      // Pseudo-language: every string bracketed ⟦…⟧. Any visible text left
      // WITHOUT brackets never went through tr(). Project names, URLs, host
      // labels and the like are data, not interface, and are allowed.
      await win.evaluate(() => window.setUiLanguage('qps'));
      await win.waitForTimeout(400);
      const unbracketed = async (label) => win.evaluate((lbl) => {
        const data = new Set(window.__allProjects().flatMap((p) => [p.name, p.display_name, p.description].filter(Boolean)));
        // A folder tile shows its path (shortened, ~ for home): data too.
        const isPath = (t) => /^(~|\/|[A-Za-z]:\\)/.test(t);
        window.__dashboardHosts().forEach((h) => data.add(h.label));
        const bad = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const el = node.parentElement;
          const text = node.textContent.trim();
          if (!el || !/[A-Za-z]{3}/.test(text)) continue;
          // Commands and names in <code> stay literal in every language.
          if (el.closest('script, style, code, .xterm, #theme-bg, [data-no-i18n], .session-viewport')) continue;
          if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
          if (text.includes('⟦') || text.includes('⟧')) continue;
          if (data.has(text) || isPath(text) || /^(https?:|[\w.-]+@[\w.-]+|\d)/.test(text)) continue;
          // The brand, and the copyright holder's name, are the same in every language.
          if (/^(Zeltro|GitHub)$/.test(text) || text.includes('©')) continue;
          bad.push(`${lbl}: "${text.slice(0, 60)}"`);
        }
        return bad;
      }, label);
      const misses = [...await unbracketed('dashboard')];
      for (const tab of ['general', 'appearance', 'services', 'hosts', 'ai', 'github']) {
        await win.evaluate((tb) => window.showSettings(tb), tab);
        await win.waitForTimeout(tab === 'services' ? 1500 : 500);
        misses.push(...await unbracketed(`settings/${tab}`));
      }
      await win.evaluate(() => window.closeAllModals());
      await win.evaluate(() => window.showCreateWithAI());
      await win.waitForTimeout(600);
      misses.push(...await unbracketed('create-with-ai'));
      await win.evaluate(() => window.closeAllModals());
      await screenshot(win, '10-pseudo-language');
      check('every visible string goes through translation', misses.length === 0,
        `${misses.length}: ${misses.slice(0, 12).join(' · ')}`);

      // First launch asks once, with the OS language pre-selected, previews
      // each choice, and remembers the one confirmed.
      await win.evaluate(() => window.setUiLanguage('en'));
      await win.evaluate(() => { window.__forgetLanguageChoice(); window.maybeAskLanguage(); });
      await win.waitForTimeout(300);
      const suggested = (await win.evaluate(() => window.__i18n())).suggested;
      check('first launch asks for the language', await win.isVisible('#language-modal.show'));
      check('…with the OS language pre-selected', (await win.inputValue(t('first-language'))) === suggested, suggested);
      await win.selectOption(t('first-language'), 'de');
      await win.waitForTimeout(300);
      const de = readCat('de');
      check('picking a language previews it straight away',
        (await win.textContent(t('first-language-confirm')))?.trim() === (de['language.firstRun.continue'] || '').trim());
      await win.click(t('first-language-confirm'));
      await win.waitForTimeout(400);
      const confirmed = JSON.parse(fsL.readFileSync(pathL.join(require('./helpers').testUserDataDir(), 'ui-settings.json'), 'utf8'));
      check('confirming saves the choice and closes the window',
        confirmed.language === 'de' && confirmed.languageChosen === true && !(await win.isVisible('#language-modal.show')),
        JSON.stringify(confirmed));
      const firstRun = suggested;

      // The first-run SETUP page (shown when the CLI is not configured yet)
      // leads with the same choice. Loaded in a hidden window of its own so
      // the real flow is not disturbed.
      const setupPage = await app.evaluate(async ({ BrowserWindow }, file) => {
        const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
        await w.loadFile(file);
        await new Promise((r) => setTimeout(r, 1000));
        const res = await w.webContents.executeJavaScript(`(() => {
          const s = document.querySelector('[data-testid="setup-language"]');
          return { options: s ? s.options.length : 0, value: s ? s.value : '', lang: document.documentElement.lang,
                   visible: !!(s && s.offsetParent) };
        })()`);
        w.destroy();
        return res;
      }, pathL.join(ROOTL, 'src/installer.html'));
      {
        const instSrc = require('fs').readFileSync(pathL.join(ROOTL, 'src/installer.ts'), 'utf8');
        const instHtml = require('fs').readFileSync(pathL.join(ROOTL, 'src/installer.html'), 'utf8');
        check('first-run setup shows the time going by and the latest output line, so a quiet minute is not a hang',
          /id="progress-live"/.test(instHtml) && /const ticker = setInterval\(showLive, 1000\)/.test(instSrc)
          && /clearInterval\(ticker\)/.test(instSrc));
      }
      check('the first-run setup page leads with a language choice',
        setupPage.visible && setupPage.options === i18nMod.LANGUAGES.length && setupPage.value === 'de' && setupPage.lang === 'de',
        JSON.stringify(setupPage));
      // What it says is today's Zeltro: no PHP-platform copy (Laravel,
      // WordPress, LAN demos), and no Git step, which lives in Settings now.
      const setupCopy = await app.evaluate(async ({ BrowserWindow }, { file, shots }) => {
        const w = new BrowserWindow({ show: false, width: 1100, height: 900,
          webPreferences: { nodeIntegration: true, contextIsolation: false } });
        await w.loadFile(file);
        await new Promise((r) => setTimeout(r, 1000));
        await w.webContents.executeJavaScript(`window.setUiLanguage ? 0 : 0`);
        const text = await w.webContents.executeJavaScript(`document.body.innerText`);
        const gitFields = await w.webContents.executeJavaScript(`!!document.getElementById('git-name') || !!document.getElementById('git-email')`);
        const shot1 = (await w.webContents.capturePage()).toPNG();
        await w.webContents.executeJavaScript(`document.querySelectorAll('.installer-step').forEach((s) => s.classList.remove('active')); document.getElementById('step-configuration').classList.add('active')`);
        await new Promise((r) => setTimeout(r, 300));
        const configText = await w.webContents.executeJavaScript(`document.getElementById('step-configuration').innerText`);
        const shot2 = (await w.webContents.capturePage()).toPNG();
        w.destroy();
        return { text, configText, gitFields, shot1: shot1.toString('base64'), shot2: shot2.toString('base64') };
      }, { file: pathL.join(ROOTL, 'src/installer.html') });
      fsL.writeFileSync(pathL.join(require('./helpers').DEBUG_DIR, '40-setup-welcome.png'), Buffer.from(setupCopy.shot1, 'base64'));
      fsL.writeFileSync(pathL.join(require('./helpers').DEBUG_DIR, '41-setup-config.png'), Buffer.from(setupCopy.shot2, 'base64'));
      const stale = /PHP|Laravel|WordPress|WP-CLI|Composer|Artisan|Boss|LAN/;
      check('the setup page describes today\'s Zeltro, with no PHP-platform copy', !stale.test(setupCopy.text + setupCopy.configText),
        (setupCopy.text + setupCopy.configText).match(stale)?.[0] || '');
      check('…and no Git step: Git lives in Settings', !setupCopy.gitFields && !/Git (name|Configuration)/i.test(setupCopy.configText.split('Settings')[0]));
      const catalogues = fsL.readdirSync(pathL.join(ROOTL, 'src/i18n')).filter((f) => f.endsWith('.json'));
      const staleIn = catalogues.filter((f) => {
        const cat = JSON.parse(fsL.readFileSync(pathL.join(ROOTL, 'src/i18n', f), 'utf8'));
        return Object.entries(cat).some(([k, v]) => k.startsWith('setup.') && stale.test(String(v)));
      });
      check('…in every language', staleIn.length === 0, staleIn.join(', '));
      check('the OS language is matched to a supported one',
        i18nMod.LANGUAGES.some((l) => l.code === firstRun), firstRun);
      check('OS locales map sensibly',
        i18nMod.matchLanguage('es-MX') === 'es' && i18nMod.matchLanguage('pt_BR.UTF-8') === 'pt'
        && i18nMod.matchLanguage('zh-CN') === 'zh-Hans' && i18nMod.matchLanguage('zh-TW') === 'en'
        && i18nMod.matchLanguage('hi-IN') === 'en' && i18nMod.matchLanguage('xx') === 'en');
      await win.evaluate(() => window.setUiLanguage('en'));
      await win.waitForTimeout(300);
    }

    // --- AI profiles ------------------------------------------------------
    console.log('\nai profiles');
    {
      const ipc = (ch, ...a) => win.evaluate(([c, args]) => require('electron').ipcRenderer.invoke(c, ...args), [ch, a]);
      await win.evaluate(() => window.showSettings('ai'));
      await win.waitForSelector(t('ai-profile-list'), { state: 'visible', timeout: 8000 });
      // No "Host default" any more (Oct 2026): with no profiles there is no AI,
      // and the list says Zeltro works without it.
      check('with no profiles, there is no default and the list says AI is optional',
        await win.isVisible(t('ai-profiles-empty')) && (await win.evaluate(() => window.__defaultAiProfile())) === '');

      // Add: the AI setup screens, the same ones as the first run.
      await win.click(t('ai-profile-add'));
      await win.waitForSelector('#ai-setup-modal.show', { timeout: 8000 });
      check('Add opens the AI setup screens, starting with the AI, Claude first and recommended',
        await win.evaluate(() => {
          const first = document.querySelector('.ai-pick');
          // Clicking a card only selects it; Continue (always on screen) goes on.
          return first?.getAttribute('data-testid') === 'ai-choice-claude' && first.classList.contains('selected')
            && !!first.querySelector('.ai-badge') && /selectAiSetupChoice/.test(first.getAttribute('onclick') || '')
            && !!document.querySelector('#ai-setup-modal .form-actions [data-testid="ai-setup-continue"]')
            && !/\bCLI\b/.test(document.getElementById('ai-setup-step')?.textContent || '');
        }));
      await win.evaluate(() => window.closeAiSetup());

      // The free start comes first, "use our key to try it out" (Nov 2026), and the GitHub step
      // after the AI. The main-process answers are stood in for: no claim and
      // no GitHub sign-in leave this machine.
      const stub = (handlers) => app.evaluate(({ ipcMain, BrowserWindow }, list) => {
        global.__stubbed = global.__stubbed || {};
        for (const [name, body] of Object.entries(list)) {
          if (!global.__stubbed[name]) global.__stubbed[name] = ipcMain._invokeHandlers.get(name);
          ipcMain.removeHandler(name);
          // eslint-disable-next-line no-new-func
          ipcMain.handle(name, new Function('BrowserWindow', `return async (e, ...a) => { ${body} }`)(BrowserWindow));
        }
      }, handlers);
      const unstub = () => app.evaluate(({ ipcMain }) => {
        for (const [name, h] of Object.entries(global.__stubbed || {})) { ipcMain.removeHandler(name); ipcMain.handle(name, h); }
        global.__stubbed = {};
      });
      await stub({ 'starter-status': 'return { available: true };', 'starter-claim': "return { ok: false, reason: 'used_up' };" });
      await win.click(t('ai-profile-add'));
      await win.waitForSelector(t('ai-gift'), { state: 'visible', timeout: 8000 });
      check('with the free start there, the setup opens on it: use Zeltro\'s key, or no thanks',
        await win.evaluate(() => /Zeltro's key/.test(document.querySelector('[data-testid="ai-setup-continue"]')?.textContent || '')
          && !!document.querySelector('[data-testid="ai-gift-decline"]')
          && getComputedStyle(document.getElementById('ai-setup-skip')).display === 'none'
          && !/\$|dollar|gift|\bCLI\b/i.test(document.getElementById('ai-setup-step')?.textContent || '')));
      await screenshot(win, '38-ai-gift');
      await win.click(t('ai-gift-decline'));
      await win.waitForSelector(t('ai-choice-claude'), { state: 'visible', timeout: 5000 });
      check('"no thanks" goes on to choosing an AI, Claude selected, with a way back',
        await win.evaluate(() => document.querySelector('[data-testid="ai-choice-claude"]')?.classList.contains('selected')
          && getComputedStyle(document.getElementById('ai-setup-back')).display !== 'none'));
      await win.click(t('ai-setup-back'));
      await win.waitForSelector(t('ai-gift'), { state: 'visible', timeout: 5000 });
      await win.click(t('ai-setup-continue'));
      await win.waitForSelector(t('ai-choice-claude'), { state: 'visible', timeout: 8000 });
      check('a gift that turns out to be gone says so and goes on to choosing an AI',
        (await win.textContent(t('ai-setup-error'))).length > 0, await win.textContent(t('ai-setup-error')));
      await win.evaluate(() => window.closeAiSetup());

      await stub({
        'github-setup-asked': 'return false;',
        'get-github-status': "return { installed: true, loggedIn: !!global.__ghDone, login: 'octo-test' };",
        'github-web-login-start': `const w = BrowserWindow.getAllWindows()[0];
          setTimeout(() => w.webContents.send('github-login-event', { id: 'x', event: 'code', code: 'ABCD-1234' }), 100);
          setTimeout(() => { global.__ghDone = true; w.webContents.send('github-login-event', { id: 'x', event: 'done' }); }, 900);
          return { ok: true, id: 'x' };`
      });
      await win.evaluate(() => window.maybeOfferGithub());
      await win.waitForSelector('#ai-setup-modal.show', { timeout: 5000 });
      check('the GitHub step: recommended, skippable, one button to connect',
        await win.evaluate(() => /GitHub/.test(document.getElementById('ai-setup-title')?.textContent || '')
          && /Lovable/.test(document.getElementById('ai-setup-step')?.textContent || '') && !!document.querySelector('.github-hero svg') && !!document.querySelector('.badge-recommended') && !/GitHub CLI/.test(document.getElementById('ai-setup-step')?.textContent || '')
          && getComputedStyle(document.getElementById('ai-setup-skip')).display !== 'none'
          && /Connect GitHub/.test(document.querySelector('[data-testid="ai-setup-continue"]')?.textContent || '')));
      await win.click(t('ai-setup-continue'));
      await win.waitForSelector(t('github-code'), { state: 'visible', timeout: 5000 });
      check('…which shows the one-time code while GitHub waits', (await win.textContent(t('github-code'))) === 'ABCD-1234'
        && await win.evaluate(() => document.querySelector('[data-testid="ai-setup-continue"]').disabled));
      await screenshot(win, '39-github-code');
      await win.waitForSelector(t('github-connected'), { state: 'visible', timeout: 5000 });
      check('…and says who is connected once GitHub has approved', /octo-test/.test(await win.textContent(t('github-connected'))));
      await win.click(t('ai-setup-continue'));
      await win.waitForTimeout(400);
      check('…then the step closes', !(await win.isVisible('#ai-setup-modal.show')));
      await unstub();
      await app.evaluate(() => { delete global.__ghDone; });

      await win.evaluate(() => window.editAiProfile(''));
      await win.waitForSelector(t('ai-profile-name'), { state: 'visible' });
      check('a new profile does not offer "None" as its agent',
        await win.evaluate(() => !document.querySelector('#ai-agent option[value=""]')));
      await win.selectOption('#ai-agent', 'aider');
      await win.waitForTimeout(100);
      check('a key-only agent offers no subscription sign-in',
        (await win.locator(t('ai-auth-subscription')).count()) === 0 && (await win.locator(t('ai-auth-api_key')).count()) === 1);
      await win.selectOption('#ai-agent', 'claude');
      await win.click(t('ai-auth-subscription'));
      await win.waitForTimeout(100);
      check('a subscription profile asks for no key or endpoint',
        await win.isChecked(`${t('ai-auth-subscription')} input`) && !(await win.isVisible(t('ai-api-key'))) && !(await win.isVisible(t('ai-api-base'))));
      check('a profile does not offer autonomy, which belongs to a host',
        !(await win.isVisible('#ai-unattended-group')));
      check('an untouched name follows the agent', (await win.inputValue(t('ai-profile-name'))) === 'Claude Code');
      await win.fill(t('ai-profile-name'), '');
      await win.click(t('ai-settings-save'));
      check('a profile needs a name', ((await win.textContent('#ai-profile-name-error')) || '').length > 0);

      await win.fill(t('ai-profile-name'), 'Suite Haiku');
      await win.selectOption('#ai-agent', 'claude');
      await win.click(t('ai-auth-api_key'));
      await win.click(t('ai-settings-save'));
      check('an API-key profile needs its key', ((await win.textContent('#ai-api-key-error')) || '').length > 0);
      await win.fill(t('ai-model'), 'claude-haiku-4-5');
      await win.fill(t('ai-api-key'), 'sk-ant-suite-000');
      await win.click(t('ai-settings-save'));
      await win.waitForSelector(t('ai-profile-list'), { state: 'visible', timeout: 5000 });
      const created = (await win.evaluate(() => window.__aiProfiles())).find((p) => p.name === 'Suite Haiku');
      check('saving adds the profile to the list', !!created && created.hasKey && created.model === 'claude-haiku-4-5'
        && created.auth === 'api_key', JSON.stringify(created));
      check('the first profile becomes the default', (await win.evaluate(() => window.__defaultAiProfile())) === created.id);
      const store = await ipc('get-ai-profiles');
      check('a profile\'s key never comes back to the page', !JSON.stringify(store).includes('sk-ant-suite'));
      const onDisk = require('fs').readFileSync(require('path').join(require('./helpers').testUserDataDir(), 'ai-profiles.json'), 'utf8');
      check('a profile\'s key is not stored in the clear', !onDisk.includes('sk-ant-suite'));

      await win.click(t(`ai-profile-default-${created.id}`));
      await win.waitForTimeout(300);
      check('a profile can be made the default', (await win.evaluate(() => window.__defaultAiProfile())) === created.id);
      await win.evaluate(() => window.closeAllModals());

      // A project runs as its own profile, else the default, with no question asked.
      if (expectedProjects > 0) {
        const target = await win.evaluate(() => window.__visibleProjects().filter((p) => !window.isDisabled(p))[0]?.name);
        check('a project with no profile of its own uses the default',
          (await win.evaluate((n) => projectProfileId(hostOf(n), n), target)) === created.id);
      }
      await win.evaluate(() => window.showCreateWithAI());
      await win.waitForSelector('#create-ai-modal.show', { timeout: 8000 });
      await win.waitForTimeout(500);
      check('Create with AI pre-selects the default profile, as a card with its logo',
        await win.evaluate((id) => { const c = document.querySelector('#create-profiles .create-profile-card.selected');
          return c?.dataset.id === id && !!c.querySelector('.ai-logo'); }, created.id));
      await win.evaluate(() => window.closeAllModals());

      // Deleting the only (default) profile leaves Zeltro with no AI.
      await win.evaluate(() => window.showSettings('ai'));
      await win.waitForSelector(t(`ai-profile-delete-${created.id}`), { state: 'visible' });
      await win.evaluate(() => { window.__realConfirm = window.confirm; window.confirm = () => true; });
      await win.click(t(`ai-profile-delete-${created.id}`));
      await win.waitForTimeout(400);
      await win.evaluate(() => { window.confirm = window.__realConfirm; });
      check('deleting the only profile leaves no default',
        (await win.evaluate(() => window.__defaultAiProfile())) === ''
        && !(await win.evaluate(() => window.__aiProfiles())).some((p) => p.name === 'Suite Haiku'));
      await win.evaluate(() => window.closeAllModals());

      // A profile only goes to a CLI that understands one. An older CLI ignores
      // the environment and runs its OWN agent: the wrong agent, no error.
      const mainSrcP = require('fs').readFileSync(require('path').join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
      check('the per-session override names match the CLI contract',
        ['ZELTRO_AI_AGENT', 'ZELTRO_AI_MODEL', 'ZELTRO_AI_API_BASE', 'ZELTRO_AI_API_KEY', 'ZELTRO_AI_API_KEY_FILE']
          .every((v) => mainSrcP.includes(`'${v}'`)));
      const rendSrcP = require('fs').readFileSync(require('path').join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
      check('a profile is refused on a CLI without session overrides',
        /if \(!caps\.overrides\)/.test(rendSrcP.slice(rendSrcP.indexOf('async function profileProblem'))));
      check('a remote key travels in a file, never on the command line',
        /writeSecretFile/.test(mainSrcP) && /apiKeyFile/.test(mainSrcP.slice(mainSrcP.indexOf('async function profileLaunch'))));
    }

    // --- Zeltro on this PC through WSL2 (Windows) -------------------------
    //
    // The decisions are pure and tested directly; the host itself is driven
    // through fake-wsl.sh, which runs each command here the way wsl.exe runs it
    // in a distro. What this cannot cover is Windows itself — features,
    // elevation, the reboot — which is verified on a real machine.
    console.log('\nwsl');
    {
      const pathW = require('path');
      const fsW = require('fs');
      const osW = require('os');
      const W = require(pathW.join(require('./helpers').ROOT, 'dist/wsl.js'));

      const utf16 = Buffer.from('Ubuntu-24.04\r\nError code: Wsl/InstallDistro/HCS_E_HYPERV_NOT_INSTALLED\r\n', 'utf16le');
      const decoded = W.decodeWslOutput(utf16);
      check('wsl.exe\'s UTF-16 output is decoded, so its errors can be matched',
        W.classifyInstallFailure(decoded) === 'wsl.error.hypervisor' && W.distroListed(decoded, 'ubuntu-24.04')
        && !decoded.includes('\0'), JSON.stringify(decoded.slice(0, 40)));
      check('a Linux program\'s UTF-8 output is left as it is', W.decodeWslOutput(Buffer.from('héllo')) === 'héllo');
      // Two of the first three real Windows users stopped at the Ubuntu
      // download or the admin prompt (Oct 2026).
      check('a blocked or failed Ubuntu download is named as one, not as this PC',
        W.classifyInstallFailure('Error code: Wsl/InstallDistro/WININET_E_NAME_NOT_RESOLVED') === 'wsl.error.download'
        && W.classifyInstallFailure('Error: 0x80072efd') === 'wsl.error.download'
        && W.classifyInstallFailure('Error: 0x80070422') === 'wsl.error.download'
        && W.classifyInstallFailure('Error: 0x80370102 HCS_E_HYPERV_NOT_INSTALLED') === 'wsl.error.hypervisor'
        && W.classifyInstallFailure('Error code: Wsl/InstallDistro/E_UNEXPECTED') === null);
      // A real user's five setups (Oct 2026) all stopped here, on a WSL too old
      // to find Ubuntu-24.04 in Microsoft's list.
      check('setup output keeps only the latest drawing of a progress bar, and shows it under the running step',
        await win.evaluate(() => {
          const saved = [wslLogText, wslLastLine, wslPendingCr];
          wslLogText = ''; wslPendingCr = false;
          appendWslLog('Downloading\r\n[== 7%]\r'); appendWslLog('\r[==== 38%]'); appendWslLog('\n');
          const ok = wslLogText === 'Downloading\n[==== 38%]\n' && wslLastLine === '[==== 38%]';
          [wslLogText, wslLastLine, wslPendingCr] = saved;
          return ok;
        }));
      {
        // Updates (Shawn, Oct 2026): checked at launch and every few hours,
        // downloaded straight away, put in with one restart, never restarted
        // for the person; a brew upgrade waits for Zeltro to quit.
        const rendU = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
        const mainU = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
        check('a new Zeltro is found every few hours, downloaded by itself, and installed with one restart',
          /setInterval\(\(\) => \{ if \(autoUpdateCheckEnabled\(\)\) void checkUpdatesInBackground\(\); \}, UPDATE_RECHECK_MS\)/.test(rendU)
          && /appRow\?\.appState === 'available' && autoUpdateCheckEnabled\(\)\) void downloadAppUpdate\(true\)/.test(rendU)
          && /data-testid="update-banner-restart"/.test(rendU)
          && /macBrewPending = brew;/.test(mainU) && !/spawn\(brew, \['upgrade'/.test(mainU));
        // app.relaunch() on Linux starts the new copy with "no new privileges"
        // (Electron restarts through a helper that has it), so sudo could never
        // run in it again: creating a project failed after an update (Oct 2026).
        const linuxInstall = mainU.slice(mainU.indexOf('async function installLinuxUpdate'), mainU.indexOf('// Start a fresh Zeltro once this one has quit'));
        check('after a Linux update Zeltro restarts itself, not through app.relaunch, so sudo still works in it',
          /restartLinuxApp\(\);/.test(linuxInstall) && !/app\.relaunch\(/.test(linuxInstall)
          && /spawn\('\/bin\/sh', \['-c', script, process\.execPath, \.\.\.process\.argv\.slice\(1\)\], \{ detached: true/.test(mainU));
        check('installing an update covers the window with a spinner until Zeltro restarts, and lifts it if the install fails',
          /showLoadingOverlay\(tr\('flow\.updates\.installingTitle'\)[^]*?if \(result && result\.ok === false\) \{\s*hideLoadingOverlay\(\);/.test(rendU));
        check('a Linux update installs with sudo when it needs no password, and asks through pkexec only when it does',
          /spawn\('sudo', \['-n', \.\.\.pkg\.install\(linuxUpdateFile\)\]/.test(mainU)
          && /password is required\|[^\n]*\.test\(result\.stderr\)\) \{\s*result = await collect\(spawn\('pkexec'/.test(mainU));
      }
      {
        const mainA = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
        check('the Linux account is made even when a group by its name already exists',
          /useradd -m -s \/bin\/bash -G sudo \$\(getent group \$\{user\} >\/dev\/null && echo "-g \$\{user\}"\) \$\{user\}/.test(mainA));
      }
      check('a distro WSL can\'t find is named as one',
        W.classifyInstallFailure('Error code: Wsl/InstallDistro/WSL_E_DISTRO_NOT_FOUND') === 'wsl.error.distroNotFound');
      {
        const mainW = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
        const htmlW = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'src/index.html'), 'utf8');
        check('a failed Ubuntu install is tried again with --web-download, except when WSL can\'t start a VM',
          /'--install', '--web-download', '-d', distro, '--no-launch'/.test(mainW)
          && /lastFailure !== 'wsl\.error\.hypervisor' && lastFailure !== 'wsl\.error\.distroNotFound'\) \{\s*log\(/.test(mainW));
        check('a distro WSL can\'t find makes setup update WSL and try again',
          /=== 'wsl\.error\.distroNotFound'\) \{\s*log\([^\n]*updateForDistro[^\n]*\n\s*const updated = await updateWsl\(\);/.test(mainW));
        check('setup says up front that Windows will ask for admin, and offers a first project when done',
          /id="wsl-setup-intro"/.test(htmlW) && /id="wsl-first-project"[^>]*showCreateProject\(\)/.test(htmlW));
        // The top blocker for real Windows users (Oct 2026): virtualization off
        // in the firmware, which Windows can't change but can restart into.
        const rendW = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
        check('virtualization off offers a restart into the firmware settings, and setup checks again after it',
          /shutdown\.exe \/r \/fw/.test(mainW) && /id="wsl-bios-help"/.test(htmlW)
          && /wslFailReason === 'wsl\.check\.vtDisabled'/.test(rendW) && /if \(s\.afterFirmware\)/.test(rendW)
          && /wslAfterFirmware: false/.test(mainW));
        // Windows first run, Nov 2026: the per-machine installer does the
        // admin-only part, so the app asks nothing and just carries on.
        const pkgW = JSON.parse(fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'package.json'), 'utf8'));
        const nshW = fsW.readFileSync(pathW.join(require('./helpers').ROOT, 'packaging/installer.nsh'), 'utf8');
        const prepW = W.parseWindowsPrepare('﻿{"version":1,"at":1000,"virtualization":"off","features":"enabled","restart":true,"wslUpdate":"updated","error":""}');
        check('the installer is per-machine and turns on WSL on a fresh install only, with the restart on its finish page',
          pkgW.build.nsis.perMachine === true && /\$\{ifNot\} \$\{isUpdated\}[\s\S]*windows-prepare\.ps1[\s\S]*\$\{If\} \$0 == 3010\s*SetRebootFlag true/.test(nshW)
          && /Sysnative\\WindowsPowerShell/.test(nshW)
          && fsW.existsSync(pathW.join(require('./helpers').ROOT, 'packaging/windows-prepare.ps1')));
        // The progress page shows it on one line and cut the first version off
        // mid-word (seen on the HP laptop, Nov 2026).
        const prepLinesW = [...nshW.matchAll(/LangString zeltroPrepareWsl \d+ "(.*)"/g)].map(m => m[1]);
        check('the installer\'s WSL status line fits on its progress page, in all 7 installer languages',
          prepLinesW.length === 7 && prepLinesW.every(l => l.length <= 85));
        check('what the installer did is read back: its restart is pending until Windows boots after it',
          prepW && prepW.virtualization === 'off' && W.prepareStatus(prepW, 999).restartPending
          && !W.prepareStatus(prepW, 1001).restartPending && W.prepareStatus(prepW, 1001).prepared
          && !W.prepareStatus(W.parseWindowsPrepare('{"at":1,"features":"enabled","wslUpdate":"failed"}'), 2).prepared
          && W.parseWindowsPrepare('nonsense') === null && !W.prepareStatus(null, 1).prepared);
        check('the app asks for admin once, for the features and the WSL update together',
          /const alsoUpdate = !\(await runtimeCurrent\(\)\);/.test(mainW) && /\.\.\.\(alsoUpdate \? \['try \{'/.test(mainW)
          && /prepPending && !saved/.test(mainW) && /'wsl\.setup\.rebootBodyAdmin'/.test(rendW));
        // Shawn, Nov 2026: no lead line and no marketing bullets, just the steps.
        check('the first screen is just the steps, and carries on by itself after the installer',
          !/id="wsl-setup-lead"/.test(htmlW) && !/id="wsl-setup-payoff"/.test(htmlW) && /class="wsl-what"/.test(htmlW)
          && !/list\.style\.display = wslPhase === 'idle'/.test(rendW)
          && /s\.prepared && localStorage\.getItem\('zeltro-wsl-autostart'\) !== 'done'/.test(rendW));
        check('the setup screen counts being shown, the choice made, and the BIOS help and its outcome',
          /track\('wsl_setup_shown'/.test(rendW) && /track\('wsl_setup_choice'/.test(rendW)
          && /track\('wsl_bios_shown'/.test(rendW) && /track\('wsl_bios_after'/.test(rendW)
          && /wslSetupClosed\(\);\n\}/.test(rendW) && /reportUsage\('wsl_installer'/.test(mainW));
        const signW = require(pathW.join(require('./helpers').ROOT, 'scripts/azure-sign.js'));
        const fullW = { endpoint: 'e', account: 'a', profile: 'p', publisher: 'CN=x' };
        const credsW = { AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's' };
        check('Windows builds are code signed only when the Azure account and credentials are all there',
          pkgW.build.win.sign === 'scripts/azure-sign.js' && !pkgW.build.win.publisherName
          && /AZURE_TENANT_ID/.test(signW.whyNotSigning({ endpoint: '' }, {}, 'win32'))
          && signW.whyNotSigning(fullW, credsW, 'win32') === '' && signW.whyNotSigning(fullW, credsW, 'linux') !== '');
      }
      {
        // The app preview shows whatever page a project serves, inside an app
        // whose own window runs Node: the page must get none of that.
        const R = require('./helpers').ROOT;
        const mainP = fsW.readFileSync(pathW.join(R, 'src/main.ts'), 'utf8');
        const rendP = fsW.readFileSync(pathW.join(R, 'src/renderer.ts'), 'utf8');
        check('the app preview gets no Node, no preload and a sandbox, and opens new windows in the browser',
          /webviewTag: true/.test(mainP) && /will-attach-webview/.test(mainP) && /delete prefs\.preload/.test(mainP)
          && /prefs\.nodeIntegration = false/.test(mainP) && /prefs\.sandbox = true/.test(mainP)
          && /setWindowOpenHandler[\s\S]{0,160}action: 'deny'/.test(mainP));
        // Tabs since Nov 2026 (Shawn): Home's grid only opens projects; each
        // project's tab is its app, with a dock beside it (right, bottom or
        // its own window) holding the controls, the terminal and the message
        // box. A folder project is all dock. A hidden terminal is never fitted.
        check('a project\'s tab is its app with a dock beside it, and folder projects get only the dock',
          /<div class="tab-body">\s*<div class="session-preview">/.test(rendP) && /<div class="dock-session"><\/div>/.test(rendP)
          && /if \(isFolder\(project\)\) return null;/.test(rendP)
          && /\.session-view\.no-preview \.tab-body > \.tab-dock \{ flex: 1 1 auto;/.test(fsW.readFileSync(pathW.join(R, 'src/styles.css'), 'utf8'))
          && /if \(!session\.view\.classList\.contains\('active'\)\) return;/.test(rendP));
        check('the dock\'s own window is the only one the page may open, and it gets the page\'s styles, theme and functions',
          /frameName === 'zeltro-dock' && \(url === '' \|\| url === 'about:blank'\)/.test(mainP)
          && /window\.open\('', 'zeltro-dock'/.test(rendP) && /querySelectorAll\('link\[rel="stylesheet"\], style'\)/.test(rendP)
          && /new MutationObserver\(\(\) => mirrorTheme\(\)\)/.test(rendP) && /typeof v === 'function' && !\(k in w\)/.test(rendP)
          && /session\.term\.open\(session\.pane\)/.test(rendP));
        check('closing a project\'s AI session keeps its tab; closing the tab ends the session',
          /function killTerminal[^]*?renderDockIdle\(tab\)/.test(rendP) && /function closeProjectTab[^]*?killTerminal\(session\.id\)/.test(rendP));
        check('a preview of a dev server still starting (502/503/504) says so and retries',
          /\[502, 503, 504\]\.includes\(e\.httpResponseCode\) && startingTries < 20/.test(rendP));
        check('the agent can refresh the preview, and a finished turn refreshes it',
          /case 'preview': \{[^]*?refreshSessionPreview\(src\.session, path\)/.test(rendP)
          && /if \(event === 'turn-done' \|\| event === 'build-done'\) refreshSessionPreview\(src\.session\);/.test(rendP));
        // The message box says the agent is working; the panel beside it with
        // what the agent said it was doing was dropped (Shawn, Nov 2026), and
        // `zeltro gui status` is still accepted, quietly.
        check('the message box shows when the agent is working; no "what it is doing" panel; gui status still accepted',
          /session\.view\.classList\.toggle\('agent-busy', working\)/.test(rendP)
          && !/agent-summary/.test(rendP) && /case 'status': \{[^}]*return;/.test(rendP));
        check('an agent can screenshot its app (off screen when another project is showing) and file a bug in Bugsink',
          /case 'screenshot': \{[^]*?screenshotForAgent\(src\.session, path\)/.test(rendP)
          && /classList\.add\('capturing'\)/.test(rendP) && /Promise\.race\(\[page\.capturePage\(\)/.test(rendP)
          && /case 'report': \{[^]*?type: 'AgentReport'[^]*?redact: \[src\.project\]/.test(rendP));
        check('the uploads folder is kept out of git through .git/info/exclude, never the project\'s .gitignore',
          /EXCLUDE_UPLOADS_SCRIPT\(path\.dirname\(dir\)\)/.test(mainP) && /\.git\/info\/exclude/.test(mainP)
          && /EXCLUDE_UPLOADS_SCRIPT\(`\$\{projectsDir\}\/\$\{projectName\}`\)/.test(mainP));
        check('a session opened before the first capability check still gets ZELTRO_GUI_SESSION',
          /if \(!hostGuiActions\.has\(hostId\)\) await aiCapsOf\(hostId\)/.test(mainP));
        // "Chat about element": the picker runs in a world of its own inside
        // the page, only in a preview this window owns, and freezes the page.
        const P = require(pathW.join(R, 'dist/element-picker.js'));
        const tr = (k, v) => ({ 'flow.pick.lead': `About ({page}):`, 'flow.pick.source': 'Source', 'flow.pick.element': 'Element', 'flow.pick.text': 'Text',
          'flow.pick.inside': 'Inside', 'flow.pick.path': 'CSS path', 'flow.pick.screenshot': 'Screenshot' }[k] || k)
          .replace('{page}', v?.page ?? '');
        const note = P.describePick({ page: '/pricing', tag: '<button class="cta">', text: 'Buy now', inside: 'section#pricing',
          path: '#pricing > div > button', source: 'resources/views/pricing.blade.php', rect: { x: 0, y: 0, width: 1, height: 1 }, viewport: { width: 1, height: 1 } }, tr, '.zeltro-uploads/pick-1.png');
        const script = P.pickerScript({ hint: 'Click' });
        check('a pick becomes a readable note with the source file, text, section, path and screenshot',
          note === 'About (/pricing):\n- Source: resources/views/pricing.blade.php\n- Element: <button class="cta">\n- Text: “Buy now”\n- Inside: section#pricing'
            + '\n- CSS path: #pricing > div > button\n- Screenshot: .zeltro-uploads/pick-1.png', note);
        check('the picker runs isolated from the page, only in this window\'s preview, and freezes it',
          /executeJavaScriptInIsolatedWorld\(PICKER_WORLD/.test(mainP) && /guest\.hostWebContents === event\.sender/.test(mainP)
          && /'submit'\]/.test(script) && /stopImmediatePropagation/.test(script) && !/addEventListener\('mousemove'/.test(script));
        // Electron runs no script in a page until it has finished loading, so
        // on a page that never finished the picker never started and the click
        // pressed the page's button (Shawn, Oct 2026).
        check('a page still loading is stopped so the picker starts, and the spinner stops once the page is up',
          /pageSettled\(guest, \(\) => over\)/.test(mainP) && /guest\.isLoadingMainFrame\(\)\) guest\.stop\(\);/.test(mainP)
          && /page\.addEventListener\('dom-ready', loaded\);/.test(rendP)
          && /querySelector\('webview'\)\?\.remove\(\);\s*\/\/[^\n]*\n\s*session\.view\.classList\.remove\('preview-loading'\);/.test(rendP));
        // Electron cancels the reload of a page that answered a form POST
        // without a word (Bugsink ZELTRO-GUI-9).
        check('a refresh of a page that answered a POST loads the page the form came from, since Electron will not reload it',
          /details\.method === 'POST'\) \{\s*previewPosted\.add/.test(mainP)
          && /if \(previewPosted\.has\(guest\.id\)\) await guest\.loadURL\(previewLastGet\.get\(guest\.id\) \|\| guest\.getURL\(\)\)/.test(mainP)
          && /function refreshSessionPreview[^]*?reloadPreviewPage\(page\);[^]*?\n}/.test(rendP)
          && !/function (refreshSessionPreview|previewReload)\([^]*?page\.reload\(\);[^]*?\n}/.test(rendP.replace(/function reloadPreviewPage[^]*?\n}/, '')));
      }
      // A failed WSL setup reports why, as a code: the step alone left a real
      // user's two failures unexplained (Oct 2026).
      check('a WSL setup failure reports a usable reason code',
        W.wslReason('Wsl/InstallDistro/0x80370102') === 'Wsl.InstallDistro.0x80370102'
        && W.wslReason('wsl.error.hypervisor') === 'wsl.error.hypervisor' && W.wslReason('exit_1') === 'exit_1'
        && W.wslReason('') === 'unknown' && W.wslReason('C:\\Users\\me secret') === 'CUsersmesecret'
        && W.wslReason('x'.repeat(60)).length === 40);
      {
        const mainSrc = require('fs').readFileSync(pathW.join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
        const fails = mainSrc.match(/return fail\('[a-z]+', [^\n]*\);/g) || [];
        check('…every way setup can fail gives one', fails.length >= 12 && fails.every((f) => /\), [^)]*\);$|, '[a-z_]+'\);$|`\);$|\)\);$/.test(f) && f.split(',').length >= 3),
          fails.filter((f) => f.split(',').length < 3).join(' | '));
        const TELW = require(pathW.join(require('./helpers').ROOT, 'dist/telemetry.js'));
        check('…and the usage report keeps it, and nothing else new',
          JSON.stringify(TELW.usageData({ step: 'distro', result: 'failed', reason: 'Wsl.InstallDistro.0x80370102', detail: 'C:/Users/me' }))
            === '{"step":"distro","result":"failed","reason":"Wsl.InstallDistro.0x80370102"}');
      }
      {
        const dec = new W.WslStreamDecoder();
        const whole = Buffer.from('Installing: Ubuntu 24.04 LTS', 'utf16le');
        const text = dec.write(whole.subarray(0, 7)) + dec.write(whole.subarray(7));
        check('a UTF-16 character split across chunks is not cut in half', text === 'Installing: Ubuntu 24.04 LTS', JSON.stringify(text));
      }
      check('installer colour codes and progress returns are cleaned for the log',
        W.stripAnsi('\x1b[0;32m✓ Docker\x1b[0m\r 50%\r100%\n') === '✓ Docker\n 50%\n100%\n');

      const b = (n) => W.assessBuild(n);
      check('Windows builds are judged as the CLI\'s installer judges them',
        b(18000).reason === 'wsl.check.tooOldForWsl2' && b(18363).reason === 'wsl.check.tooOldForInstall'
        && b(19045).ok && b(19045).edition === 'Windows 10' && b(22631).edition === 'Windows 11'
        && W.windowsBuild('10.0.22631') === 22631);
      const v = W.assessVirtualization;
      check('a running hypervisor passes even though the CPU flags then read false',
        v({ hypervisor: true, vtFirmware: false, slat: false }).ok);
      check('firmware virtualization off is refused; missing SLAT only warns',
        v({ hypervisor: false, vtFirmware: false, slat: true }).reason === 'wsl.check.vtDisabled'
        && v({ hypervisor: false, vtFirmware: true, slat: false }).warning === 'wsl.check.noSlat');
      check('a Windows user name becomes a safe Linux one',
        W.linuxUserName('John Smith') === 'johnsmith' && W.linuxUserName('1st') === 'u1st'
        && W.linuxUserName('') === 'zeltro' && W.linuxUserName("o'brien; rm") === 'obrienrm');
      check('declining UAC is recognised', W.uacDeclined('This command cannot be run due to the error: The operation was canceled by the user.'));
      {
        const script = `echo "it's" '$HOME' \\ done`;
        const args = W.wslArgs('Ubuntu-24.04', 'shawn', script);
        const last = args[args.length - 1];
        const b64 = (last.match(/printf %s (\S+) \|/) || [])[1] || '';
        check('commands reach bash through --exec, with nothing in them any layer can re-quote',
          args.includes('--exec') && args.indexOf('--exec') < args.indexOf('bash')
          && !/["'\\]/.test(last) && Buffer.from(b64, 'base64').toString('utf8') === script, last);
      }
      {
        const tmp = fsW.mkdtempSync(pathW.join(osW.tmpdir(), 'zeltro-wsl-'));
        const files = W.wslFiles(tmp);
        W.writeSetupState(files, { stage: 'reboot', distro: 'Ubuntu-24.04', user: 'u', bootedAt: 1_000_000 });
        const st = W.readSetupState(files);
        check('setup remembers it is waiting on a restart, and knows when one happened',
          st && !W.rebootedSince(st, 1_030_000) && W.rebootedSince(st, 1_000_000 + 10 * 60_000));
        fsW.rmSync(tmp, { recursive: true, force: true });
      }

      // The host itself, through the stand-in.
      const hostFile = pathW.join(require('./helpers').testUserDataDir(), 'wsl-host.json');
      fsW.writeFileSync(hostFile, JSON.stringify({ distro: 'TestDistro', user: osW.userInfo().username }));
      const ipcW = (ch, ...a) => win.evaluate(([c, args]) => require('electron').ipcRenderer.invoke(c, ...args), [ch, a]);
      try {
        const caps = await ipcW('get-platform-capabilities');
        check('a set-up WSL distro is reported as a host', caps.wsl === true && caps.wslSupported === true);

        const status = await ipcW('execute-zeltro-on', 'wsl', 'status', ['--all', '--json-output']);
        let parsed = null;
        try { parsed = JSON.parse(status.stdout); } catch { /* checked below */ }
        check('zeltro runs in the distro through wsl.exe', status.code === 0 && parsed !== null,
          `exit ${status.code}: ${(status.stderr || status.stdout || '').slice(0, 160)}`);
        const names = await ipcW('bus-host-names', ['wsl']);
        check('the agent bus can name the WSL host', names.wsl === osW.hostname().split('.')[0], JSON.stringify(names));
        const cliStatus = await ipcW('cli-host-status', 'wsl');
        check('a host\'s Zeltro CLI version is read over whatever reaches it',
          cliStatus.kind === 'git' && /^[0-9a-f]{7,}$/.test(cliStatus.local) && typeof cliStatus.behind === 'number', JSON.stringify(cliStatus));
        const aiCaps = await ipcW('get-ai-caps', 'wsl');
        check('AI profiles can be probed on the WSL host', typeof aiCaps.overrides === 'boolean' && aiCaps.overrides === true);

        // A terminal: node-pty running wsl.exe. The argument is every quoting
        // hazard at once, and must arrive exactly as sent.
        const tricky = `it's "quoted" $HOME \\ ; done`;
        const pty = await app.evaluate(async ({ ipcMain }, arg) => {
          const handler = ipcMain._invokeHandlers.get('pty-start-on');
          let out = '';
          let exited = null;
          const sender = { isDestroyed: () => false, send: (ch, p) => {
            if (ch === 'pty-data') out += p.data;
            if (ch === 'pty-exit') exited = p.exitCode;
          } };
          const started = await handler({ sender }, 'wsl', 'suite-wsl-pty', '/tmp', 'printf', ['%s\\n', arg], '', 80, 24);
          for (let i = 0; i < 50 && exited === null; i++) await new Promise((r) => setTimeout(r, 100));
          return { started, out, exited };
        }, tricky);
        check('a terminal opens in the distro, and arguments arrive exactly as sent',
          pty.started.ok && pty.exited === 0 && pty.out.includes(tricky), JSON.stringify(pty).slice(0, 200));

        await win.evaluate(() => window.refreshDashboardHosts());
        check('the dashboard lists "This PC (WSL)" as a host',
          (await win.evaluate(() => window.__dashboardHosts())).some((h) => h.id === 'wsl' && h.label === 'This PC (WSL)'));

        await win.evaluate(() => window.showSettings('hosts'));
        await win.waitForSelector(t('wsl-card'), { state: 'visible', timeout: 8000 });
        check('Settings shows the WSL host as ready', await win.isVisible(t('wsl-ready')));
        await screenshot(win, '30-wsl-ready');
        await win.evaluate(() => window.closeAllModals());
      } finally {
        fsW.rmSync(hostFile, { force: true });
        await win.evaluate(() => window.refreshDashboardHosts());
      }

      // Not set up: the card offers setup, and setup refuses a machine that is
      // not Windows at its first step — here, that is every machine.
      await win.evaluate(() => window.showSettings('hosts'));
      await win.waitForSelector(t('wsl-setup-open'), { state: 'visible', timeout: 8000 });
      await win.click(t('wsl-setup-open'));
      await win.waitForSelector('#wsl-setup-modal.show', { timeout: 8000 });
      check('the setup window lists every step before it starts',
        await win.locator('#wsl-setup-steps .wsl-step').count() === 7);
      await win.click(t('wsl-setup-start'));
      await win.waitForSelector(`${t('wsl-step-check')}[data-status="failed"]`, { timeout: 15000 });
      const msg = await win.textContent(t('wsl-setup-message'));
      check('a Windows build too old for WSL2 is refused before anything changes',
        /1903/.test(msg || '') && await win.getAttribute(t('wsl-step-features'), 'data-status') === 'pending', msg || '');
      await screenshot(win, '31-wsl-setup-refused');
      check('the setup window asks nothing first, and offers a remote host instead',
        await win.locator('#wsl-setup-modal input').count() === 0
        && await win.locator('#wsl-setup-modal .stage-intro').count() === 0
        && await win.locator(t('wsl-remote-instead')).count() === 1);
      await win.evaluate(() => window.closeAllModals());

      // With nowhere to run a project (no WSL, no remote host), setup opens by
      // itself at launch: every first run on Windows. Here "local" is a host,
      // so the list is emptied for the check and restored after.
      await win.evaluate(async () => { dashboardHosts = []; wslPhase = 'idle'; wslSteps = {}; wslMessage = ''; await maybeResumeWslSetup(); });
      await win.waitForTimeout(500);
      check('setup opens by itself when there is nowhere to run a project',
        await win.isVisible('#wsl-setup-modal.show'));
      await win.evaluate(async () => { closeAllModals(); await refreshDashboardHosts(); });
      await win.evaluate(async () => { await maybeResumeWslSetup(); });
      await win.waitForTimeout(300);
      check('and stays closed once there is somewhere to run one',
        !(await win.isVisible('#wsl-setup-modal.show')));

      // Git identity moved out of setup, into Settings → GitHub, per host. Read
      // for real; never written, since this is the machine's own git config.
      {
        const own = (k) => { try { return require('child_process').execSync(`git config --global ${k}`).toString().trim(); } catch { return ''; } };
        const id = await ipcW('get-git-identity', 'local');
        check('Settings reads a host\'s git identity', id.ok && id.name === own('user.name') && id.email === own('user.email'),
          JSON.stringify(id));
        const empty = await ipcW('set-git-identity', 'local', ' ', '');
        check('an empty git identity is refused rather than written', empty.ok === false && !!empty.detail);
        await win.evaluate(() => window.showSettings('github'));
        await win.waitForSelector(t('git-identity-name'), { state: 'visible', timeout: 8000 });
        await win.waitForTimeout(800);
        check('the GitHub tab shows the host\'s git identity',
          (await win.inputValue(t('git-identity-name'))) === own('user.name'));
        await screenshot(win, '32-git-identity');
        await win.evaluate(() => window.closeAllModals());
      }
      check('WSL is dropped from the hosts once forgotten',
        !(await win.evaluate(() => window.__dashboardHosts())).some((h) => h.id === 'wsl'));
    }

    // --- Sign in with OpenRouter (OAuth PKCE) ----------------------------------
    // Pure pieces here. The handler itself was driven in the real app with the
    // browser step intercepted (Nov 2026): a wrong state is refused and keeps
    // waiting, a code reaches OpenRouter's exchange, and a second click replaces
    // the first.
    console.log('\nsign in with OpenRouter');
    {
      const pathO = require('path');
      const fsO = require('fs');
      const OR = require(pathO.join(require('./helpers').ROOT, 'dist/openrouter.js'));
      const pk = OR.newPkce();
      const au = new URL(OR.authUrl(51423, pk));
      const sha = require('crypto').createHash('sha256').update(pk.verifier).digest('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      check('the sign-in sends an S256 challenge of its verifier and a localhost callback',
        au.origin + au.pathname === 'https://openrouter.ai/auth' && au.searchParams.get('code_challenge') === sha
        && au.searchParams.get('code_challenge_method') === 'S256'
        && au.searchParams.get('callback_url') === 'http://localhost:51423/callback');
      check('the callback takes a code with our state or none, and refuses another state',
        OR.readCallback(`/callback?code=c1&state=${pk.state}`, pk.state).code === 'c1'
        && OR.readCallback('/callback?code=c2', pk.state).code === 'c2'
        && OR.readCallback('/callback?code=c3&state=other', pk.state).error === 'state'
        && OR.readCallback(`/callback?state=${pk.state}`, pk.state).error === 'no_code'
        && OR.readCallback('/favicon.ico', pk.state).error === 'not_callback');
      check('only a successful exchange with a key in it gives a key',
        OR.keyFromExchange(200, '{"key":"sk-or-v1-0123456789abcdef"}') === 'sk-or-v1-0123456789abcdef'
        && OR.keyFromExchange(400, '{"key":"sk-or-v1-0123456789abcdef"}') === ''
        && OR.keyFromExchange(200, 'not json') === '' && OR.keyFromExchange(200, '{"key":""}') === ''
        && JSON.parse(OR.exchangeBody('c', pk)).code_verifier === pk.verifier);
      const mainO = fsO.readFileSync(pathO.join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
      check('the callback server listens on loopback only, and the button shows only for an OpenRouter endpoint',
        /server\.listen\(0, '127\.0\.0\.1'/.test(mainO)
        && /editingAuth === 'endpoint' && \/\(\^\|\\\/\\\/\)openrouter\\\.ai\\\/\/i/.test(fsO.readFileSync(pathO.join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8')));
    }

    // --- AI setup screens (Nov 2026) ------------------------------------------
    console.log('\nAI setup screens');
    {
      const fsA = require('fs'); const pathA = require('path'); const R = require('./helpers').ROOT;
      const rendA = fsA.readFileSync(pathA.join(R, 'src/renderer.ts'), 'utf8');
      const mainA = fsA.readFileSync(pathA.join(R, 'src/main.ts'), 'utf8');
      const after = rendA.slice(rendA.indexOf('function afterTermsAccepted'), rendA.indexOf('function afterTermsAccepted') + 600);
      check('first run: language, terms, license, then the AI, then GitHub, then WSL',
        !/maybeSetUpAi/.test(after) && /closeLicenseNag[\s\S]{0,200}afterLicenseStep\(\)/.test(rendA)
        && /async function afterLicenseStep[\s\S]{0,300}afterAiStep\(\)/.test(rendA)
        && /async function afterAiStep[\s\S]{0,200}maybeOfferGithub\(\)[\s\S]{0,80}maybeResumeWslSetup/.test(rendA)
        && /async function finishAiSetup[\s\S]{0,500}maybeOfferGithub\(\)[\s\S]{0,200}if \(firstRun\) void maybeResumeWslSetup\(\)/.test(rendA)
        && /async function finishGithubSetup[\s\S]{0,600}maybeResumeWslSetup\(\)/.test(rendA));
      check('GitHub waits for a host: offered after the Windows setup when there was none',
        /if \(!host\) return false;/.test(rendA) && /wslPhase = 'done';[\s\S]{0,250}afterSetupSteps\(\)/.test(rendA));
      check('a first run ends on Add Project, after GitHub and the PC\'s setup, when there are no projects yet',
        /async function afterSetupSteps[\s\S]{0,600}maybeOfferGithub\(\)[\s\S]{0,300}if \(!dashboardHosts\.length \|\| projects\.length\) return;[\s\S]{0,120}createNewProject\(\)/.test(rendA)
        && /if \(firstLaunch\) \{ setSetupCurtain\(true\); firstRunActive = true; \}/.test(rendA));
      check('connecting GitHub is gh\'s browser sign-in on the host: code copied, GitHub opened here, git set up after',
        /gh auth login --web /.test(mainA) && /clipboard\.writeText\(code\)/.test(mainA)
        && /shell\.openExternal\(GITHUB_DEVICE_URL\)/.test(mainA) && /gh auth setup-git/.test(mainA));
      check('Claude reaches OpenRouter at its Anthropic-style /api, the others at /api/v1',
        /'openrouter-claude': \{[^}]*base: 'https:\/\/openrouter\.ai\/api' \}/.test(rendA)
        && /openrouter: +\{[^}]*base: 'https:\/\/openrouter\.ai\/api\/v1' \}/.test(rendA)
        && /claude: \['anthropic', 'openrouter-claude', 'custom'\]/.test(rendA));
      const status = mainA.slice(mainA.indexOf("ipcMain.handle('starter-status'"), mainA.indexOf("ipcMain.handle('starter-claim'"));
      check('the free start is offered without asking the server, and only claimed on the click',
        status.length > 0 && !/postJson|fetch|https?:/.test(status) && /readUiSettings\(\)\.starterDone !== true/.test(status)
        && /chooseAiStarter[\s\S]{0,500}'starter-claim'/.test(rendA));
      check('a first run always shows the AI screens; only an update carries a signed-in AI over silently',
        /const firstLaunch = !i18nState\.chosen;/.test(rendA)
        && /agent && !firstLaunch \? await ipcRenderer\.invoke\('agent-status'/.test(rendA)
        && /signedInAs[\s\S]{0,200}aiSetup\.how\.signedInAs/.test(rendA));
      check('changed terms are shown again, saying they changed and what changed',
        /const TERMS_VERSION = '2026-11-07'/.test(mainA) && /previous: before && before !== TERMS_VERSION/.test(mainA)
        && /tr\(updated \? 'terms\.updatedTitle' : 'terms\.title'\)/.test(rendA));
      check('a new FIRST_RUN_VERSION walks every install through the first run once, keeping its data',
        /const FIRST_RUN_VERSION = '[\d-]+';/.test(mainA)
        && /writeUiSettings\(\{ firstRunVersion: FIRST_RUN_VERSION, languageChosen: false, termsAccepted: '',\s*aiSetupAsked: false, githubSetupAsked: false \}\)/.test(mainA)
        && /forceFirstRunOnce\(\); applyStoredLanguage\(\); createWindow\(\);/.test(mainA)
        && /if \(aiProfiles\.length && !forced\)/.test(rendA));
      check('the first run has one backdrop under all its windows, down when it ends; slow host checks never hold up a screen',
        /if \(firstLaunch\) setSetupCurtain\(true\);/.test(rendA)
        && /try \{ await resumeWslSetup\(\); \} finally \{ setSetupCurtain\(false\); \}/.test(rendA)
        && /const caps = !firstLaunch \? await aiCapsFor/.test(rendA)
        && /aiSetupGo\('how'\);\s*const host = dashboardHosts\[0\]\?\.id;/.test(rendA)
        && /if \(firstRun\) prefetchGithubStatus\(\);/.test(rendA));
      {
        const G = require(pathA.join(R, 'dist/github.js'));
        const older = "github.com\n  ✓ Logged in to github.com account octo (keyring)\n  - Active account: true\n  - Token scopes: 'gist', 'repo'\n";
        const oldest = 'github.com\n  ✓ Logged in to github.com as octo (/x/hosts.yml)\n  ✓ Token scopes: gist, repo\n';
        check('GitHub counts as connected on any gh, including ones without auth status --json (Ubuntu\'s 2.45)',
          G.parseGhAuthText(older).login === 'octo' && G.parseGhAuthText(older).scopes.includes('repo')
          && G.parseGhAuthText(oldest).login === 'octo' && !G.parseGhAuthText('You are not logged into any GitHub hosts.').loggedIn
          && G.parseGhAuthJson('{"hosts":{"github.com":[{"login":"a","active":true,"state":"success","scopes":"repo, gist"}]}}').login === 'a'
          && /account = parseGhAuthText\(/.test(mainA));
      }
      check('Report a problem goes to Bugsink as a UserReport, scrubbed, the reply email kept, from the footer and the Help menu',
        /ipcMain\.handle\('user-report'/.test(mainA) && /type: 'UserReport'/.test(mainA) && /contact: email \|\| undefined/.test(mainA)
        && /L\('reportProblem'\)/.test(mainA) && /showReportProblem\(\)/.test(fsA.readFileSync(pathA.join(R, 'src/index.html'), 'utf8')));
      {
        const instHtml = fsA.readFileSync(pathA.join(R, 'src/installer.html'), 'utf8');
        const instTs = fsA.readFileSync(pathA.join(R, 'src/installer.ts'), 'utf8');
        check('no way back or out while setup runs: the installer\'s Back, and the Windows setup\'s Close and ×',
          /id="back-btn"[^>]*style="display: none;"/.test(instHtml) && /getElementById\('back-btn'\)[^;]*;\s*if \(backBtn\) backBtn\.style\.display = 'none';/.test(instTs)
          && /el\.style\.display = wslPhase === 'running' \? 'none' : ''/.test(rendA)
          && /m\.id === 'wsl-setup-modal' && wslPhase === 'running'/.test(rendA));
      }
      check('when Zeltro\'s key runs out: one styled window per computer, then the AI setup, and the new AI replaces the key',
        /ipcMain\.handle\('starter-balance'/.test(mainA) && /starter credit is used up\|starter token is not valid/.test(rendA)
        && /if \(await ipcRenderer\.invoke\('starter-out-notified'\)/.test(rendA) && /showModal\('starter-out-modal'\)/.test(rendA)
        && /await openAiSetup\(false, true\)/.test(rendA) && /if \(s\.replaceStarter\) void replaceStarterProfiles\(result\.id\)/.test(rendA));
      check('setup work can\'t be closed mid-way (Create with AI building, an app installing), and Buy a license opens on top of it, and of the overlay',
        /setModalBusy\('create-ai-modal', stage === 'building'\)/.test(rendA) && /setModalBusy\('install-app-modal', true\)/.test(rendA)
        && /if \(m\.id === 'terms-modal' \|\| modalLocked\(m\)\) return;/.test(rendA)
        && /overlay\.style\.display !== 'none' && modalZ < 2001\) modalZ = 2001/.test(rendA));
      check('Home always has its Add Project button, projects or not', /grid\.innerHTML = homeAddProject\(\) \+ hostBanner/.test(rendA));
      check('after the agent\'s turn, Zeltro checks the preview (failed files, error/login/blank page) and tells the agent, never the same findings twice',
        /ipcMain\.handle\('preview-health'/.test(mainA) && /ses\.webRequest\.onCompleted\(/.test(mainA)
        && /void checkPreviewHealth\(src\.session\)/.test(rendA) && /signature === state\.last \|\| state\.sent >= 3/.test(rendA));
      check('"works without asking" is per project, on by default, passed to each session; no per-host switches',
        /ipcMain\.handle\('set-project-unattended'/.test(mainA) && /launch\.env\.ZELTRO_AI_UNATTENDED = unattended \? '1' : '0'/.test(mainA)
        && /term\.cols, term\.rows, projectUnattended\(hostId, project\)\)/.test(rendA) && !/autonomyBlock\(/.test(rendA));
      check('agent notices (info/success/warning/danger) pop up and stay in the project\'s Notices list; gui ask is retired',
        /addProjectNotice\(src\.key, level, title, message\)/.test(rendA) && /\['info', 'success', 'warning', 'danger'\]/.test(rendA)
        && /case 'ask': \{[^}]*refuse\('Ask the person in the chat instead\.'\)/.test(rendA));
      check('a question in any agent\'s terminal raises "answer in the terminal", unless switched off in Settings',
        /notifyPref\('ask'\) && \(!!session\.askEvent \|\| terminalAsking\(session\)\)/.test(rendA)
        && /if \(seen === 0 && LINE_QUESTION\.test\(line\)\) return true;/.test(rendA));
      check('a used-up or spent free start is never offered again',
        /reason === 'used_up' \|\| reason === 'pool_exhausted'[^\n]*starterDone: true/.test(mainA));
    }

    // --- License key, terms, usage counts and error reports -------------------
    console.log('\nlicense and telemetry');
    {
      const pathT = require('path');
      const LIC = require(pathT.join(require('./helpers').ROOT, 'dist/license.js'));
      const TEL = require(pathT.join(require('./helpers').ROOT, 'dist/telemetry.js'));
      check('only zeltro-gui-key- plus 32 letters and digits is a key',
        LIC.looksLikeKey(VALID_KEY) && !LIC.looksLikeKey('zeltro-gui-key-short') && !LIC.looksLikeKey('sk-' + 'x'.repeat(40))
        && LIC.looksLikeKey(`  ${VALID_KEY}\n`));
      {
        const payload = JSON.stringify({ status: 'valid', licensee: 'X', license_type: 'commercial-lifetime', install_id: 'i1',
          key_last4: 'Te5t', issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 864e5).toISOString() });
        const signature = cryptoT.sign(null, Buffer.from(payload), licenseKeys.privateKey).toString('base64');
        check('a signed answer is accepted, for this install only',
          !!LIC.verifyAnswer({ payload, signature }, LICENSE_PUB, 'i1') && !LIC.verifyAnswer({ payload, signature }, LICENSE_PUB, 'i2'));
        check('an answer changed after signing is rejected',
          !LIC.verifyAnswer({ payload: payload.replace('"X"', '"Y"'), signature }, LICENSE_PUB, 'i1'));
        const expired = JSON.parse(payload); expired.expires_at = new Date(Date.now() - 1000).toISOString();
        check('a valid answer past its expiry needs checking again',
          LIC.licenseState(VALID_KEY, expired, Date.now()).kind === 'unverified'
          && LIC.licenseState(VALID_KEY, JSON.parse(payload), Date.now()).kind === 'licensed'
          && LIC.licenseState('', null, Date.now()).kind === 'none');
      }
      const dirty = 'ENOENT: open /home/shawn/zeltro-projects/acme-corp/.env for shawn@build-server.lan at 192.168.1.40 '
        + `key ${VALID_KEY} token ghp_${'a'.repeat(36)} mail jane@acme.com C:\\Users\\Jane\\x getaddrinfo ENOTFOUND build-server.lan`;
      const clean = TEL.scrub(dirty, { home: '/home/shawn', user: 'shawn' });
      check('error text is scrubbed of paths, users, hosts, IPs, emails and keys',
        !/shawn|acme-corp|build-server|192\.168|jane@|Jane|ghp_a|AAAA/.test(clean), clean);
      check('WSL error codes survive scrubbing: they are the useful part',
        TEL.scrub('Error code: Wsl/InstallDistro/WSL_E_DISTRO_NOT_FOUND') === 'Error code: Wsl/InstallDistro/WSL_E_DISTRO_NOT_FOUND'
        && TEL.scrub('Wsl/Service/CreateInstance/CreateVm/HCS/HCS_E_HYPERV_NOT_INSTALLED').endsWith('HCS_E_HYPERV_NOT_INSTALLED'));
      {
        // Shown errors and failed setups go too (Shawn, Oct 2026: be liberal),
        // with the output the person saw, minus what only that report knows.
        const env = TEL.errorEnvelope({ type: 'WslSetupFailed', message: 'distro: x', process: 'main', handled: true,
          details: 'Installing as Jane Doe for my-secret-app\nError code: Wsl/InstallDistro/WSL_E_DISTRO_NOT_FOUND' },
          { installId: 'i', release: '1', platform: 'win32', arch: 'x64', osVersion: '10', language: 'en' },
          { redact: ['Jane Doe', 'my-secret-app'] });
        const ev = JSON.parse(env.split('\n')[2]);
        check('a handled report is marked handled and carries its scrubbed output',
          ev.exception.values[0].mechanism.handled === true && ev.tags.handled === 'true'
          && /WSL_E_DISTRO_NOT_FOUND/.test(ev.extra.details) && !/Jane|my-secret/.test(ev.extra.details), ev.extra?.details);
        const mainR = require('fs').readFileSync(pathT.join(require('./helpers').ROOT, 'src/main.ts'), 'utf8');
        const rendR = require('fs').readFileSync(pathT.join(require('./helpers').ROOT, 'src/renderer.ts'), 'utf8');
        check('every shown error and warning is reported, and a failed Windows setup with its log',
          /if \(type === 'error' \|\| type === 'warning'\) reportShown\(/.test(rendR)
          && /type: 'WslSetupFailed'[^]*?details: `\$\{message\}\\n\\n\$\{setupLog\}`/.test(mainR));
        check('a retried setup that fails again with new output is reported again, not dropped as a repeat',
          /createHash\('sha1'\)\.update\(err\.details/.test(mainR) && /\$\{output\}`;/.test(mainR));
      }
      {
        const SVC = require(pathT.join(require('./helpers').ROOT, 'dist/services.js'));
        const tmp = require('fs').mkdtempSync(pathT.join(require('os').tmpdir(), 'zeltro-svc-'));
        require('fs').writeFileSync(pathT.join(tmp, 'services.json'),
          JSON.stringify({ licenseUrl: 'http://fake/verify', licensePublicKey: 'ZmFrZWtleWZha2VrZXlmYWtla2V5ZmFrZWtleWZha2U=' }));
        const packaged = SVC.loadServices(tmp, {}, true);
        const dev = SVC.loadServices(tmp, {}, false);
        check('a packaged build ignores any override of the license key, so nobody can license themselves',
          packaged.licensePublicKey === 'ygP7E6vb5aekoHiI3nOvLqJF8EzTwc2DbCW1JvofvLk=' && packaged.licenseUrl === 'http://fake/verify'
          && SVC.loadServices(tmp, { ZELTRO_LICENSE_PUBLIC_KEY: 'x' }, true).licensePublicKey === packaged.licensePublicKey);
        check('…while a development run may still point at a test key', dev.licensePublicKey.startsWith('ZmFrZ'));
        require('fs').rmSync(tmp, { recursive: true, force: true });
      }
      check('usage events carry only listed, plain fields',
        JSON.stringify(TEL.usageData({ framework: 'laravel', project: 'acme-corp', app: 'has space', count: 3 })) === '{"framework":"laravel","count":3}');
      // Umami's session id rotates; the install id is what tells one returning
      // install from several new ones (Oct 2026).
      {
        const ev = TEL.usageEvent('app_start', { days_since_install: 4 }, 'site',
          { installId: '0f0e0d0c-0b0a-4908-8706-050403020100', release: '1', platform: 'linux', arch: 'x64', osVersion: '6', language: 'en' });
        check('every usage event carries the install id, and app_start can say how old the install is',
          ev?.payload?.data?.install_id === '0f0e0d0c-0b0a-4908-8706-050403020100' && ev.payload.data.days_since_install === 4);
      }

      // The app itself, against the stand-in servers.
      await win.waitForTimeout(1500);
      const start = received.usage.find((u) => u.body?.payload?.name === 'app_start');
      check('launch is counted once the terms are accepted, to the configured site',
        !!start && start.body.payload.website === 'suite-site' && /ZeltroGUI\//.test(start.ua || ''), JSON.stringify(received.usage[0] || {}));
      check('a usage event holds no project, host or path', !received.usage.some((u) => /shawn|zeltro-projects|\/home\//.test(JSON.stringify(u.body))));

      await win.evaluate(() => refreshLicense());
      check('the license bar shows across the top while unlicensed', await win.isVisible(t('license-panel'))
        && await win.evaluate(() => document.getElementById('license-panel').getBoundingClientRect().width > window.innerWidth * 0.9));
      await screenshot(win, '36-license-panel');
      await win.evaluate(() => window.showSettings('license'));
      await win.waitForSelector(t('license-key'), { state: 'visible', timeout: 8000 });
      await win.waitForTimeout(400);
      check('Settings → License shows the install id', /^[0-9a-f-]{36}$/.test((await win.textContent(t('license-install-id'))) || ''));

      await win.fill(t('license-key'), 'not-a-key');
      await win.click(t('license-activate'));
      await win.waitForTimeout(600);
      check('a malformed key is refused before anything is sent', received.license.length === 0);

      await win.fill(t('license-key'), VALID_KEY);
      await win.click(t('license-activate'));
      await win.waitForFunction(() => /Acme Test Co/.test(document.getElementById('license-status')?.textContent || ''), null, { polling: 250, timeout: 8000 });
      const sent = received.license[received.license.length - 1] || {};
      check('the key is checked with the license server: key, install id, version and OS only',
        sent.key === VALID_KEY && /^[0-9a-f-]{36}$/.test(sent.install_id) && !!sent.app_version && !!sent.platform
        && Object.keys(sent).sort().join() === 'app_version,install_id,key,platform', JSON.stringify(Object.keys(sent)));
      check('a valid key hides the license panel', !(await win.isVisible(t('license-panel'))));
      check('…and the reminder on the project-creation screens',
        await win.evaluate(() => [...document.querySelectorAll('[data-license-nag]')].every((e) => e.style.display === 'none')));
      await screenshot(win, '37-license-settings');
      const stored = require('fs').readFileSync(pathT.join(require('./helpers').testUserDataDir(), 'license.json'), 'utf8');
      check('the key is not stored in plain text', !stored.includes(VALID_KEY.slice(15)));

      await win.evaluate(() => { window.__realConfirm = window.confirm; window.confirm = () => true; });
      await win.click(t('license-remove'));
      await win.waitForTimeout(500);
      check('removing the key brings the panel back', await win.isVisible(t('license-panel'))
        && await win.evaluate(() => [...document.querySelectorAll('[data-license-nag]')].every((e) => e.style.display === '')));
      await win.fill(t('license-key'), DISABLED_KEY);
      await win.click(t('license-activate'));
      await win.waitForTimeout(1200);
      check('a disabled key says so, and the panel stays',
        /disabled/i.test((await win.textContent(t('license-status'))) || '') && await win.isVisible(t('license-panel')));
      await win.click(t('license-remove'));
      await win.waitForTimeout(400);
      await win.evaluate(() => { window.confirm = window.__realConfirm; window.closeAllModals(); });

      // An error in the page is reported, scrubbed.
      await win.evaluate(() => setTimeout(() => { throw new Error('boom reading /home/shawn/zeltro-projects/acme-corp/app.js'); }, 0));
      await win.waitForTimeout(2000);
      const report = received.errors.find((e) => e.body.includes('boom reading'));
      check('an uncaught error in the page is reported to the error tracker',
        !!report && /sentry_key=suitekey/.test(report.auth || ''), String(received.errors.length));
      check('…with no username, path or project in it', !!report && !/shawn|acme-corp/.test(report.body));

      // The terms: shown when not yet agreed to, and not closable any other way.
      const uiPath = pathT.join(require('./helpers').testUserDataDir(), 'ui-settings.json');
      const ui = JSON.parse(require('fs').readFileSync(uiPath, 'utf8'));
      require('fs').writeFileSync(uiPath, JSON.stringify({ ...ui, termsAccepted: 'an-older-version' }));
      await win.evaluate(() => maybeAskTerms());
      await win.waitForTimeout(300);
      check('terms not yet agreed to are asked for', await win.isVisible('#terms-modal.show'));
      await screenshot(win, '38-terms');
      await win.evaluate(() => { window.closeAllModals(); closeModal(); });
      check('the terms cannot be closed without an answer', await win.isVisible('#terms-modal.show'));
      await win.click(t('terms-accept'));
      await win.waitForTimeout(300);
      check('agreeing records the current terms and closes the window',
        !(await win.isVisible('#terms-modal.show'))
        && JSON.parse(require('fs').readFileSync(uiPath, 'utf8')).termsAccepted === ui.termsAccepted);
    }

    // --- Installers -----------------------------------------------------
    //
    // Shell, not UI, but they belong in the same gate: each behaviour below was
    // found by running installers on clean machines, and each is invisible
    // until it bites. A syntax slip or a dropped guard should fail here rather
    // than on someone's fresh install.
    // --- Packaging: does the build actually include the UI? -----------------
  // The suite runs against dist/main.js in a dev checkout, where src/ is simply
  // present on disk — so every renderer assertion passes even when the built
  // package contains no UI at all. That is exactly what shipped in
  // 1.0.0-beta.1: main.ts loaded '../src/index.html', the files glob matched
  // only root-level *.html, and every package on every platform opened a window
  // with nothing in it. The window even had the right title, because that is
  // set on BrowserWindow rather than coming from the page.
  //
  // Static check, no build required: every file main.ts loads must be covered
  // by one of the build.files globs.
  console.log('\npackaging');
  {
    const fs = require('fs');
    const path = require('path');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const globs = (pkg.build.files || []).filter((g) => !g.startsWith('!'));

    // loadFile is written as path.join(__dirname, '..', 'src', 'x.html'), so
    // rebuild the real relative path from the quoted segments rather than
    // grabbing the basename — 'index.html' alone matches no glob and would
    // fail this test for the wrong reason.
    const loaded = [...mainSrc.matchAll(/loadFile\(([^)]*)\)/g)]
      .map((m) => [...m[1].matchAll(/['"]([^'"]+)['"]/g)]
        .map((q) => q[1])
        .filter((seg) => seg !== '..' && seg !== '.')
        .join('/'))
      .filter((f) => f.endsWith('.html'));
    check('main.ts loads at least one page', loaded.length > 0, loaded.join(','));

    // A glob covers the file if its leading directory segment matches.
    const covered = (file) => globs.some((g) => {
      const root = g.split('/')[0].replace(/\*+/g, '');
      return root && file.startsWith(root);
    });

    for (const page of loaded) {
      check(`build packages ${page}`, covered(page), `globs: ${globs.join(' ')}`);
    }

    // The stylesheet is referenced from the HTML rather than from main.ts, so
    // it needs its own assertion or it silently drops out of the package.
    check('build packages src/styles.css', covered('src/styles.css'), globs.join(' '));
  }

  console.log('\ninstallers');
    const { execSync } = require('child_process');
    const fsMod = require('fs');
    const pathMod = require('path');
    const { ROOT } = require('./helpers');

    const REQUIRED = [
      // Cloud images and CI grant NOPASSWD alongside a password-requiring rule,
      // and plain `sudo -v` prompts anyway — which aborted the CLI installer.
      ['probes sudo -n before sudo -v', /sudo -n true/],
      // set -e is inherited by the subshell; without `|| true` the keepalive
      // dies instantly and the trap kills a dead PID.
      ['guards the sudo keepalive', /sudo -n -v 2>\/dev\/null \|\| true/],
      // A bare `exit` returns the status of `kill`, reporting failure after a
      // fully successful install.
      ['trap preserves the exit status', /trap 'rc=\$\?;/],
      // The checkout is found from the script's own path, so running it from
      // the parent directory still uses the checkout it sits in.
      ['finds its checkout from its own path', /BASH_SOURCE\[0\]/],
      // The CLI is installed by the CLI's own installer, from its checkout.
      ['installs the CLI with its own installer', /bash "\$CLI_DIR\/install-ubuntu\.sh"/],
      // Node through nvm at the version the workstation runs.
      ['pins Node through nvm', /nvm alias default "\$NODE_MAJOR"/],
      // node-pty must match Electron's ABI or the embedded terminal fails.
      ['rebuilds native modules for Electron', /electron\/rebuild/]
    ];

    // Developer setup only (Nov 2026): people install the packaged app, which
    // installs the CLI itself; the per-platform source installers are gone.
    for (const file of ['setup-dev.sh']) {
      const full = pathMod.join(ROOT, file);
      check(`${file} exists and is executable`,
        fsMod.existsSync(full) && (fsMod.statSync(full).mode & 0o111) !== 0);

      let syntaxOk = true;
      try {
        execSync(`bash -n ${JSON.stringify(full)}`, { stdio: 'pipe' });
      } catch (error) {
        syntaxOk = false;
      }
      check(`${file} parses`, syntaxOk);

      const body = fsMod.readFileSync(full, 'utf8');
      const missing = REQUIRED.filter(([, re]) => !re.test(body)).map(([label]) => label);
      check(`${file} keeps every hard-won guard`, missing.length === 0, missing.join('; '));
    }

    // Metadata writes go through `zeltro set-metadata` now. The guarantee is
    // unchanged — only emoji/name/description are touched, and the CLI's own
    // last_on and status survive — but it is the CLI's guarantee to keep, so
    // this asserts the GUI delegates rather than editing the file itself.
    const mainBody = fsMod.readFileSync(pathMod.join(ROOT, 'src/main.ts'), 'utf8');
    const writer = mainBody.slice(
      mainBody.indexOf("ipcMain.handle('update-project-metadata'"),
      mainBody.indexOf("ipcMain.handle('update-project-metadata'") + 1200);
    check('metadata writes delegate to zeltro set-metadata',
      /'set-metadata'/.test(writer)
      && ['--emoji', '--name', '--description'].every((f) => writer.includes(f))
      && !/writeFileSync/.test(writer),
      writer.slice(0, 80));

    // The source launcher travels with the repo, so the other machines get it
    // by pulling rather than by having a copy installed alongside them.
    const launcher = pathMod.join(ROOT, 'scripts/zeltro-gui-dev.sh');
    check('source launcher exists and is executable',
      fsMod.existsSync(launcher) && (fsMod.statSync(launcher).mode & 0o111) !== 0);
    let launcherOk = true;
    try { execSync(`bash -n ${JSON.stringify(launcher)}`, { stdio: 'pipe' }); }
    catch (error) { launcherOk = false; }
    check('source launcher parses', launcherOk);

    const launcherBody = fsMod.readFileSync(launcher, 'utf8');
    // It is symlinked from ~/scripts and from /usr/local/bin, so a hardcoded
    // path would resolve to the wrong checkout on three of the four machines.
    // Resolves its own location rather than hardcoding one — it is symlinked
    // from ~/scripts, /usr/local/bin and /opt/homebrew/bin, so a fixed path
    // would point at the wrong checkout on three of the four machines. The
    // resolution goes through a helper now, because `readlink -f` is missing on
    // older macOS; assert the intent, not the spelling.
    check('source launcher finds its own checkout rather than a fixed path',
      /_resolve "\$\{BASH_SOURCE\[0\]\}"/.test(launcherBody)
      && /readlink -f/.test(launcherBody));
    // A .desktop launch never sources .bashrc, so npm is missing from the menu
    // even though it works fine from a terminal.
    check('source launcher recovers npm from nvm', /NVM_DIR/.test(launcherBody));

    // The sync script also ships in the repo, which is what puts it on the
    // workstation — where running it would hard-reset the source of truth.
    const sync = pathMod.join(ROOT, 'scripts/zeltro-sync.sh');
    check('sync script exists and is executable',
      fsMod.existsSync(sync) && (fsMod.statSync(sync).mode & 0o111) !== 0);
    let syncOk = true;
    try { execSync(`bash -n ${JSON.stringify(sync)}`, { stdio: 'pipe' }); }
    catch (error) { syncOk = false; }
    check('sync script parses', syncOk);

    const syncBody = fsMod.readFileSync(sync, 'utf8');
    for (const [label, re] of [
      // Running it on the workstation would reset the source of truth to itself
      // and discard uncommitted work.
      ['refuses to sync the workstation to itself', /hostname.*=.*SRC_HOST|SRC_HOST.*=.*hostname/s],
      // npm exiting 0 says nothing about node-pty matching Electron's ABI; a
      // wrong build installs cleanly and only fails when a terminal is opened.
      ['verifies node-pty by loading it under Electron', /ELECTRON_RUN_AS_NODE=1 npx electron/],
      // Root-owned node_modules breaks the next interactive npm run.
      ['builds as the user, not root', /su - shawn -c/],
      // Otherwise every future change needs an SSH session to each machine.
      ['installs its own next version', /SELF_SRC|SELF_DST/]
    ]) {
      check(`sync script ${label}`, re.test(syncBody));
    }

    // --- Optional services -----------------------------------------------
    //
    // The GUI no longer keeps its own catalogue: the CLI publishes one via
    // `zeltro enable-service --json-output`. This asserts the window renders
    // exactly what the CLI declares — the earlier version of this test compared
    // the GUI's hardcoded copy against the CLI's shell source, and existed only
    // because that copy did.
    const cliCatalog = await app.evaluate(async ({ ipcMain }) =>
      ipcMain._invokeHandlers.get('get-service-catalog')({}));

    check('the CLI publishes a machine-readable service listing',
      !cliCatalog.error && Array.isArray(cliCatalog.services) && cliCatalog.services.length > 0,
      cliCatalog.error || `${cliCatalog.services?.length} services`);

    if (!cliCatalog.error) {
      const shaped = cliCatalog.services[0] || {};
      check('listing entries carry slug/group/description/address/state',
        ['slug', 'group', 'description', 'address', 'state'].every((k) => k in shaped),
        JSON.stringify(shaped));

      // Every state the CLI can report must map to something the window shows.
      const states = [...new Set(cliCatalog.services.map((s) => s.state))];
      check('every reported state is one the GUI understands',
        states.every((st) => ['disabled', 'enabled_not_running', 'running'].includes(st)),
        states.join(','));

      const guiServices = (await win.evaluate(() => window.__optionalServices())).sort();
      const cliServices = cliCatalog.services.map((s) => s.slug).sort();
      check('the manager offers exactly the services the CLI declares',
        JSON.stringify(guiServices) === JSON.stringify(cliServices),
        `cli=${cliServices.join(',')} gui=${guiServices.join(',')}`);

      // Always-on services must never appear as toggles — they cannot move.
      const offered = guiServices.filter((s) => (cliCatalog.always_on || []).includes(s));
      check('the always-on services are not offered as toggles',
        offered.length === 0, offered.join(','));
    }

    // macOS ships bash 3.2.57 and always will — Apple froze it at the last
    // GPLv2 release. Every script here uses `#!/usr/bin/env bash`, which on a
    // Mac resolves to that unless Homebrew's bash is installed, and on the test
    // rig it is not. `bash -n` alone does NOT catch this: `mapfile` parses fine
    // and fails at runtime with "command not found", which is exactly how the
    // CLI's `zeltro configure` broke on the Mac.
    const BASH4 = [
      ['mapfile', /\bmapfile\b/],
      ['readarray', /\breadarray\b/],
      ['associative arrays', /declare\s+-A\b/],
      ['case conversion \${v,,}', /\$\{[A-Za-z_][A-Za-z0-9_]*,,?\}/],
      ['case conversion \${v^^}', /\$\{[A-Za-z_][A-Za-z0-9_]*\^\^?\}/],
      ['negative array index', /\$\{[A-Za-z_][A-Za-z0-9_]*\[-[0-9]+\]\}/],
      ['coproc', /\bcoproc\b/],
      ['|& pipe', /\|&/]
    ];
    for (const file of ['scripts/zeltro-sync.sh', 'scripts/zeltro-gui-dev.sh',
                        'packaging/after-install.sh']) {
      const full = pathMod.join(ROOT, file);
      if (!fsMod.existsSync(full)) { check(`${file} exists`, false); continue; }
      // Strip full-line comments before matching. A comment explaining WHY
      // mapfile is banned would otherwise trip the guard on its own rationale —
      // confirmed by adding one — and a lint that fails on its own explanation
      // is a lint someone disables within a week. (Flagged by the CLI session,
      // which hit it first.)
      //
      // Full-line only: stripping trailing comments means deciding whether a #
      // is inside a string, and getting that wrong would silently stop matching
      // real code. A ban explained in a trailing comment is the rarer case and
      // failing loudly there is the safer error.
      const body = withoutComments(fsMod.readFileSync(full, 'utf8'), '#');
      const found = BASH4.filter(([, re]) => re.test(body)).map(([label]) => label);
      check(`${file} avoids bash 4+ constructs (macOS has 3.2)`,
        found.length === 0, found.join('; '));
    }

    // The Linux packages' post-install. electron-builder replaces its own with
    // this file and expands every ${word} as a macro, failing the build on one
    // it does not know. Up to beta.5 it also dropped electron-builder's own
    // steps, so chrome-sandbox was never setuid and Electron would not start.
    {
      const post = fsMod.readFileSync(pathMod.join(ROOT, 'packaging/after-install.sh'), 'utf8');
      const macros = [...new Set((post.match(/\$\{([a-zA-Z]+)\}/g) || []))];
      check('the Linux post-install uses only macros electron-builder defines',
        macros.every((m) => ['${executable}', '${sanitizedProductName}'].includes(m)), macros.join(' '));
      check('…makes chrome-sandbox setuid and links the command, as electron-builder\'s own did',
        /chmod 4755 '\/opt\/\$\{sanitizedProductName\}\/chrome-sandbox'/.test(post) && /\/usr\/bin\/\$\{executable\}/.test(post));
      check('…and adds the signed Zeltro repo for apt and dnf, so system updates update it',
        /packages\.zeltro\.ai\/apt stable main/.test(post) && /baseurl=https:\/\/packages\.zeltro\.ai\/rpm/.test(post)
          && /gpgcheck=1/.test(post) && /BEGIN PGP PUBLIC KEY BLOCK/.test(post));
    }

    // The Linux launcher icon is the app's icon. packaging/icons was left on
    // the old product's logo through beta.15, so a panel showed it for Zeltro.
    {
      const same = await app.evaluate(async ({ nativeImage }, files) => {
        const app512 = nativeImage.createFromPath(files.app);
        const linux512 = nativeImage.createFromPath(files.linux);
        const a = app512.toBitmap(); const b = linux512.toBitmap();
        let diff = 0;
        for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i] - b[i]));
        return { size: linux512.getSize(), sameLength: a.length === b.length, diff };
      }, { app: pathMod.join(ROOT, 'assets/icon.png'), linux: pathMod.join(ROOT, 'packaging/icons/512x512.png') })
        .catch((e) => ({ error: String(e) }));
      check('the Linux launcher icon is the app\'s own icon', same.sameLength && same.diff <= 2, JSON.stringify(same));
      const post = fsMod.readFileSync(pathMod.join(ROOT, 'packaging/after-install.sh'), 'utf8');
      check('…and the post-install refreshes the icon cache, so it shows at once', /gtk-update-icon-cache/.test(post));
    }

    // Removing the package (Oct 2026, a Mint uninstall): the command goes
    // before the app does, and the repository it added goes on purge/erase only.
    {
      const build = JSON.parse(fsMod.readFileSync(pathMod.join(ROOT, 'package.json'), 'utf8')).build;
      const pre = fsMod.readFileSync(pathMod.join(ROOT, 'packaging/before-remove.sh'), 'utf8');
      const postrm = fsMod.readFileSync(pathMod.join(ROOT, 'packaging/after-remove.sh'), 'utf8');
      check('deb and rpm remove the command before the app, and their repository only on purge or erase',
        ['deb', 'rpm'].every((t) => build[t].afterRemove === 'packaging/after-remove.sh'
          && build[t].fpm.join(' ') === '--before-remove packaging/before-remove.sh')
        && /remove\|0\) ;;\s*\*\) exit 0 ;;/.test(pre) && /--remove zeltro-gui \/opt\/Zeltro\/zeltro-gui/.test(pre)
        && /^\s*purge\)[^]*sources\.list\.d\/zeltro\.list[^]*^\s*0\)[^]*yum\.repos\.d\/zeltro\.repo/m.test(postrm)
        && !/\$\{/.test(postrm));
    }

    // The package no longer installs the CLI itself: the CLI's installer runs
    // apt/dnf, whose lock the package manager holds, so it failed on Ubuntu and
    // hung on Fedora. The app installs the CLI and Docker on first run instead.
    {
      const post = fsMod.readFileSync(pathMod.join(ROOT, 'packaging/after-install.sh'), 'utf8');
      check('the Linux post-install no longer runs the CLI installer inside the package manager',
        !/install-(ubuntu|fedora|arch)\.sh/.test(post) && !/\|\s*bash/.test(post), '');
      const handler = (name) => app.evaluate(async ({ ipcMain }, n) => typeof ipcMain._invokeHandlers.get(n) === 'function', name);
      check('the app has its own installer for this computer and SSH hosts',
        await handler('host-setup') && await handler('host-sudo-needs-password'));
      // On a machine that already has Zeltro, configured, setup is a no-op.
      const setup = await app.evaluate(async ({ ipcMain }) => {
        const sent = [];
        const res = await ipcMain._invokeHandlers.get('host-setup')(
          { sender: { isDestroyed: () => false, send: (ch, p) => sent.push(p) } }, 'local', {});
        return { res, sent: sent.length };
      });
      const needsPw = await app.evaluate(async ({ ipcMain }) => ipcMain._invokeHandlers.get('host-sudo-needs-password')({}, 'local'));
      check('…which leaves an installed, configured computer as it is',
        setup.res.ok === true || (setup.res.reason === 'password' && needsPw === true), JSON.stringify(setup));
    }

    // A target's `depends` REPLACES electron-builder's defaults, so each must
    // name Electron's own runtime libraries too. Without them the app dies at
    // launch with "libnss3.so: cannot open shared object file" on any machine
    // that did not already have them (found on minimal Fedora and Arch).
    {
      const build = JSON.parse(fsMod.readFileSync(pathMod.join(ROOT, 'package.json'), 'utf8')).build;
      const need = { deb: ['libnss3', 'libgbm1', 'libgtk-3-0', 'libasound2'], rpm: ['nss', 'mesa-libgbm', 'gtk3', 'alsa-lib'],
        pacman: ['nss', 'mesa', 'gtk3', 'alsa-lib'] };
      for (const [target, libs] of Object.entries(need)) {
        const deps = (build[target]?.depends || []).join(' ');
        const missing = libs.filter((l) => !deps.includes(l));
        check(`the ${target} package depends on Electron's runtime libraries`, missing.length === 0, missing.join(', '));
      }
    }

    // --- The Windows installer ------------------------------------------
    //
    // A real NSIS .exe built on GitHub's Windows runner, replacing the
    // PowerShell route for customers. Unsigned by choice, so SmartScreen warns;
    // everything else should be as a proper install is.
    {
      const pkg = JSON.parse(fsMod.readFileSync(pathMod.join(ROOT, 'package.json'), 'utf8'));
      const nsis = pkg.build?.nsis || {};
      check('the Windows build is an NSIS installer',
        (pkg.build?.win?.target || []).some((x) => (x.target || x) === 'nsis'), JSON.stringify(pkg.build?.win));
      check('it installs for the current user by default, with no admin prompt',
        nsis.oneClick === false && nsis.perMachine === false, JSON.stringify(nsis));
      check('it makes Start Menu and Desktop shortcuts and offers to launch',
        nsis.createStartMenuShortcut && nsis.createDesktopShortcut && nsis.runAfterFinish);
      check('uninstalling keeps the person\'s settings', nsis.deleteAppDataOnUninstall === false);
      check('the installer asks for a language, in every one NSIS has of ours',
        nsis.multiLanguageInstaller && nsis.displayLanguageSelector
        && ['en_US', 'es_ES', 'pt_BR', 'fr_FR', 'de_DE', 'zh_CN', 'ja_JP'].every((l) => (nsis.installerLanguages || []).includes(l)));
      const nsh = fsMod.readFileSync(pathMod.join(ROOT, nsis.include || 'packaging/installer.nsh'), 'utf8');
      check('the installer hands its language to the app', /installer-language\.txt/.test(nsh) && /\$LANGUAGE/.test(nsh));
      const mainW = fsMod.readFileSync(pathMod.join(ROOT, 'src/main.ts'), 'utf8');
      check('the app maps each installer language back to its own',
        [[1033, 'en'], [3082, 'es'], [1046, 'pt'], [1036, 'fr'], [1031, 'de'], [2052, 'zh-Hans'], [1041, 'ja']]
          .every(([id, code]) => new RegExp(`${id}: '${code}'`).test(mainW)));
      check('installed copies update from the public zeltro-releases repo',
        (pkg.build?.publish || []).some((p) => p.provider === 'github' && p.repo === 'zeltro-releases')
        && !!(pkg.dependencies || {})['electron-updater']);
      // Otherwise moving from the PowerShell install to the installer loses
      // every SSH host and AI profile: Electron names the folder after the app.
      // Run for real against scratch folders: this is the difference between
      // an upgrade and someone's SSH hosts appearing to vanish.
      {
        const { prepareUserData } = require(pathMod.join(ROOT, 'dist/userdata.js'));
        const osU = require('os');
        const scratch = () => fsMod.mkdtempSync(pathMod.join(osU.tmpdir(), 'zeltro-userdata-'));
        const write = (f, body = '{}') => { fsMod.mkdirSync(pathMod.dirname(f), { recursive: true }); fsMod.writeFileSync(f, body); };

        const a = scratch();   // a source/PowerShell install: settings under "Electron"
        write(pathMod.join(a, 'Electron', 'ssh-hosts.json'), '{"hosts":["kept"]}');
        const ra = prepareUserData(a, fsMod);
        check('settings from a source install ("Electron") are carried over',
          ra.dir === pathMod.join(a, 'zeltro-gui')
          && fsMod.readFileSync(pathMod.join(a, 'zeltro-gui', 'ssh-hosts.json'), 'utf8').includes('kept')
          && fsMod.existsSync(pathMod.join(a, 'Electron', 'ssh-hosts.json')), JSON.stringify(ra));

        const b = scratch();   // "Electron" belonging to some other app
        write(pathMod.join(b, 'Electron', 'Preferences'));
        prepareUserData(b, fsMod);
        check('another app\'s "Electron" folder is not taken over',
          !fsMod.existsSync(pathMod.join(b, 'zeltro-gui', 'Preferences')));

        const c = scratch();   // a packaged build: settings under "Zeltro"
        write(pathMod.join(c, 'Zeltro', 'ai-profiles.json'));
        prepareUserData(c, fsMod);
        check('settings from a packaged install ("Zeltro") are carried over',
          fsMod.existsSync(pathMod.join(c, 'zeltro-gui', 'ai-profiles.json')));

        const d = scratch();   // already migrated: nothing is overwritten
        write(pathMod.join(d, 'zeltro-gui', 'ssh-hosts.json'), 'current');
        write(pathMod.join(d, 'Electron', 'ssh-hosts.json'), 'older');
        prepareUserData(d, fsMod);
        check('an existing settings folder is never overwritten',
          fsMod.readFileSync(pathMod.join(d, 'zeltro-gui', 'ssh-hosts.json'), 'utf8') === 'current');
        for (const dir of [a, b, c, d]) fsMod.rmSync(dir, { recursive: true, force: true });
      }
      check('the suite\'s own --user-data-dir is left alone',
        /hasSwitch\('user-data-dir'\)/.test(mainW) && /prepareUserData\(app\.getPath\('appData'\), fs\)/.test(mainW));
      // Closed source (Shawn, 2026-09-28): an EULA, free for personal use and a
      // lifetime commercial license. The metadata and the app's links agree.
      {
        const lic = fsMod.readFileSync(pathMod.join(ROOT, 'LICENSE'), 'utf8');
        const html = fsMod.readFileSync(pathMod.join(ROOT, 'src/index.html'), 'utf8');
        check('the license is the closed-source EULA, everywhere it is stated',
          /END USER LICENSE AGREEMENT/.test(lic) && /zeltro\.ai\/commercial/.test(lic) && !/99[.,]99|for US\$\d/.test(lic) && !/PolyForm/.test(lic)
          && pkg.license === 'SEE LICENSE IN LICENSE'
          && /data-testid="footer-commercial"[^>]*zeltro\.ai\/commercial/.test(html)
          && /data-testid="license-buy"[\s\S]{0,80}showBuyLicense\(\)/.test(html)
          && !/patreon|ko-fi|github\.com\/sponsors/i.test(html));
        const cats = fsMod.readdirSync(pathMod.join(ROOT, 'src/i18n')).map((f) => fsMod.readFileSync(pathMod.join(ROOT, 'src/i18n', f), 'utf8'));
        check('no price anywhere in the app: it lives on zeltro.ai only',
          !/\$\s?\d|\d\s?\$|US\$|99[.,]99/.test(html) && cats.every((c) => !/\$\s?\d|\d\s?\$|US\$|99[.,]99|美元|米ドル/.test(c)));
      }
      check('the taskbar matches the installed shortcuts', /setAppUserModelId\('com\.canebaycomputers\.zeltro'\)/.test(mainW));

      // Releases are built on our own machines by scripts/release.sh (Linux
      // here, macOS and Windows over ssh) and published from here: no CI.
      const rel = fsMod.readFileSync(pathMod.join(ROOT, 'scripts/release.sh'), 'utf8');
      const relMac = fsMod.readFileSync(pathMod.join(ROOT, 'scripts/release-mac.sh'), 'utf8');
      const relWin = fsMod.readFileSync(pathMod.join(ROOT, 'scripts/release-windows.ps1'), 'utf8');
      check('releases are built locally, with no GitHub Actions workflow',
        !fsMod.existsSync(pathMod.join(ROOT, '.github/workflows/build-packages.yml')) && /build_linux/.test(rel) && /build_mac/.test(rel) && /build_windows/.test(rel));
      check('the Windows installer is built on Windows, as NSIS', /--win nsis --x64/.test(relWin));
      check('macOS builds both architectures, x64 under Rosetta with an x64 Node',
        /for arch in arm64 x64/.test(rel) && /arch -x86_64/.test(relMac) && /node-\$ARCH/.test(relMac) && /lipo -archs/.test(relMac));
      check('a release carries what installed copies need to update',
        /Zeltro-Setup-\$VERSION\.exe\.blockmap/.test(rel) && /windows\/latest\.yml/.test(rel) && /Zeltro-Setup-\$VERSION\.exe/.test(rel));
      check('every release also carries the installer as Zeltro-Setup.exe, for the website\'s download link',
        /cp "\$OUT\/windows\/Zeltro-Setup-\$VERSION\.exe" "\$OUT\/windows\/Zeltro-Setup\.exe"/.test(rel));
      check('each package\'s version is the release tag\'s',
        /npm version --no-git-tag-version --allow-same-version "\$VERSION"/.test(rel)
        && /npm version --no-git-tag-version --allow-same-version "\$VERSION"/.test(relMac) && /allow-same-version \$Version/.test(relWin));
      check('every build ships protected code', [rel, relMac, relWin].every((x) => /npm run protect/.test(x))
        && /"pack": "npm run build-ts && npm run protect && electron-builder --dir"/.test(fsMod.readFileSync(pathMod.join(ROOT, 'package.json'), 'utf8')));
      check('releases are published to the public zeltro-releases repo, and only the newest stays',
        /RELEASES_REPO=CaneBayComputers\/zeltro-releases/.test(rel) && /gh release delete "\$old"/.test(rel) && /--latest/.test(rel));
      check('nothing is published unless every platform built', /missing \$f/.test(rel) && rel.indexOf('missing $f') < rel.indexOf('publish_all() {'));
      check('no source goes into any platform\'s package',
        ['files', 'linux', 'win'].every((k) => (k === 'files' ? pkg.build.files : pkg.build[k].files).includes('!src/**/*.ts')));
      // A clean Windows machine has no Visual C++ runtime, and onnxruntime
      // (dictation) cannot load without it. It ships app-local, beside the module.
      check('the Windows build ships the Visual C++ runtime beside onnxruntime',
        /msvcp140\.dll/.test(relWin) && /msvcp140_1\.dll/.test(relWin) && /vcruntime140\.dll/.test(relWin) && /vcruntime140_1\.dll/.test(relWin)
        && /onnxruntime-node\\bin\\napi-v6\\win32\\x64/.test(relWin));
      const pkgU = JSON.parse(fsMod.readFileSync(pathMod.join(ROOT, 'package.json'), 'utf8'));
      check('native libraries are unpacked from the asar so the OS can load them',
        ['node_modules/sharp/**', 'node_modules/@img/**', 'node_modules/onnxruntime-node/**']
          .every((g) => (pkgU.build.asarUnpack || []).includes(g)));
      check('each package carries only its own platform\'s onnxruntime',
        (pkgU.build.win.files || []).some((f) => /onnxruntime-node.*linux/.test(f))
        && (pkgU.build.linux.files || []).some((f) => /onnxruntime-node.*win32/.test(f))
        && (pkgU.build.linux.files || []).some((f) => /providers_cuda/.test(f)));

      // The Updates panel for an installed copy: a version, a download, a restart.
      const rows = await win.evaluate(() => ({
        current: window.__renderAppUpdateRow({ local: '1.2.0', remote: '1.2.0' }),
        available: window.__renderAppUpdateRow({ local: '1.2.0', remote: '1.3.0', appState: 'available' }),
        downloading: window.__renderAppUpdateRow({ local: '1.2.0', remote: '1.3.0', appState: 'downloading', percent: 40 }),
        ready: window.__renderAppUpdateRow({ local: '1.2.0', remote: '1.3.0', appState: 'ready' })
      }));
      check('an up-to-date install offers nothing to do', !/<button/.test(rows.current) && /1\.2\.0/.test(rows.current));
      check('an available update offers to download it', /1\.3\.0/.test(rows.available) && /update-run-app/.test(rows.available));
      check('a download shows its progress', /40/.test(rows.downloading) && !/<button/.test(rows.downloading));
      check('a downloaded update waits for the person to restart', /update-install-app/.test(rows.ready));
    }

    // The menu entry must invoke the launcher. `zeltro gui` is not a CLI
    // subcommand — it printed "Unknown command: gui" and did nothing.
    const desktop = fsMod.readFileSync(
      pathMod.join(ROOT, 'packaging/debian-package/usr/share/applications/zeltro-gui.desktop'), 'utf8');
    check('desktop entry execs the launcher, not a nonexistent subcommand',
      /^Exec=zeltro-gui$/m.test(desktop), desktop.match(/^Exec=.*$/m)?.[0] || '');
  } finally {
    await app.close();
    fakeServer.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    failures.forEach((f) => console.log(`  - ${f}`));
  }
  console.log('screenshots: debug/\n');

  process.exit(failed === 0 ? 0 : 1);
}

run().catch((error) => {
  console.error('\ne2e run crashed:', error);
  process.exit(1);
});
