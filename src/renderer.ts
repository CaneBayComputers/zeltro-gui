const { ipcRenderer, shell } = require('electron');

// ---------------------------------------------------------------------------
// LANGUAGE
//
// Every string a person reads goes through tr(). The catalogues and the
// lookup live in i18n.ts, shared with the main process; this file is a classic
// script (its functions are onclick handlers), so it requires rather than
// imports. Named tr, not t: `t` is already a parameter name in several
// callbacks here, where a call to t() would silently call the parameter.
//
// Two kinds of markup, and they are updated differently on a language change:
// - Built once and kept (index.html, a session's bar): tagged with
//   data-i18n="key" and friends, and applyI18n() rewrites them in place.
// - Rebuilt on every poll (project rows, the filter bar): written with tr()
//   inside the template, and simply re-rendered.
// ---------------------------------------------------------------------------
// Relative to the PAGE (src/index.html), not to this compiled file: a page's
// require resolves from the HTML's directory, where ./i18n is the catalogue
// folder rather than the module.
const i18n = require('../dist/i18n.js');
const { pickFolder } = require('../dist/folder-picker.js');
const { describePick } = require('../dist/element-picker.js');

interface I18nState {
    language: string;
    chosen: boolean;
    suggested: string;
    agentLanguage: boolean;
    languages: Array<{ code: string; name: string; native: string; agentName: string }>;
}

// Synchronously, so the first paint is already in the right language.
const i18nState: I18nState = (() => {
    try { return ipcRenderer.sendSync('i18n-state'); } catch {
        return { language: 'en', chosen: true, suggested: 'en', agentLanguage: true, languages: [] };
    }
})();
i18n.setLanguage(i18nState.language);
// A first run: the language hasn't been chosen yet. Its AI setup screens always
// show; an update from before them carries a signed-in AI over without asking.
const firstLaunch = !i18nState.chosen;

function tr(key: string, vars?: Record<string, unknown>): string {
    return i18n.t(key, vars);
}

// The attribute-driven half. Plain text by default; data-i18n-html only for
// keys that end in _html, whose values carry their own markup.
function applyI18n(root: ParentNode = document): void {
    root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
        el.textContent = tr(el.dataset.i18n!);
    });
    root.querySelectorAll<HTMLElement>('[data-i18n-html]').forEach((el) => {
        el.innerHTML = tr(el.dataset.i18nHtml!);
    });
    for (const attr of ['title', 'placeholder', 'aria-label']) {
        const data = `data-i18n-${attr}`;
        root.querySelectorAll<HTMLElement>(`[${data}]`).forEach((el) => {
            el.setAttribute(attr, tr(el.getAttribute(data)!));
        });
    }
    document.documentElement.lang = i18n.intlLocale();
}

// Every part of the window that is built by code rather than tagged. Called
// after a language change; each is safe to call at any time.
const i18nRerenders: Array<() => void> = [];

async function setUiLanguage(code: string): Promise<void> {
    const result = await ipcRenderer.invoke('i18n-set-language', code);
    if (!result?.ok) return;
    i18nState.language = code;
    i18nState.chosen = true;
    i18n.setLanguage(code);
    applyI18n();
    for (const rerender of i18nRerenders) {
        try { rerender(); } catch (error) { console.error('Re-render after language change failed:', error); }
    }
    renderLanguagePicker();
}

function renderLanguagePicker(): void {
    const options = i18nState.languages.map((l) =>
        `<option value="${l.code}"${l.code === i18nState.language ? ' selected' : ''}>${l.native}${
            l.native !== l.name ? ` — ${l.name}` : ''}</option>`).join('');
    document.querySelectorAll<HTMLSelectElement>('select[data-language-picker]').forEach((sel) => {
        sel.innerHTML = options;
    });
    const agentBox = document.getElementById('agent-language') as HTMLInputElement | null;
    if (agentBox) agentBox.checked = i18nState.agentLanguage;
}

async function setAgentLanguage(on: boolean): Promise<void> {
    i18nState.agentLanguage = on;
    await ipcRenderer.invoke('i18n-set-agent-language', on);
}

// First launch: ask once, with the OS language already selected, so the usual
// answer is a single click.
function maybeAskLanguage(): void {
    if (i18nState.chosen) return;
    const sel = document.getElementById('first-language') as HTMLSelectElement | null;
    if (sel) sel.value = i18nState.suggested;
    showModal('language-modal');
}

async function confirmFirstLanguage(): Promise<void> {
    const sel = document.getElementById('first-language') as HTMLSelectElement | null;
    await setUiLanguage(sel?.value || i18nState.suggested);
    closeModal();
    // Language first, so the terms that follow are in it.
    await maybeAskTerms();
}

// Preview as the list is browsed: choosing a language you cannot read the
// window in is easier when the window changes as you pick.
async function previewFirstLanguage(code: string): Promise<void> {
    i18n.setLanguage(code);
    applyI18n();
}



// Global state interfaces
interface Project {
  name: string;
  display_name?: string;
  description?: string;
  emoji?: string;
  type: 'php' | 'laravel' | 'wordpress';
  folderExists: boolean;
  dockerRunning: boolean;
  portMapped: boolean;
  localUrl: string;
  lanUrl: string;
  port: number | null;
  status: 'running' | 'starting' | 'stopped';
  /** 'folder': a plain folder with AI sessions, no containers (CLI #113). */
  kind?: 'docker' | 'folder';
  /** A folder project made by Zeltro, or an existing folder that was added. */
  origin?: 'created' | 'added';
  path?: string;
  /** An added folder that was moved or deleted. */
  missing?: boolean;
}

function isFolder(p: Project): boolean {
  return p.kind === 'folder';
}

// A folder's path as a tile shows it: ~ for this computer's home, and the
// middle cut out of a long one (the full path is in the tooltip).
function shortPath(full: string, hostId: string): string {
  let out = full;
  if (hostId === 'local') {
    const home = require('os').homedir();
    if (out === home || out.startsWith(home + '/')) out = '~' + out.slice(home.length);
  }
  return out.length > 44 ? `${out.slice(0, 16)}…${out.slice(-27)}` : out;
}

interface SharedService {
  name: string;
  status: string;
  port: string;
  ip_address: string;
  /** The web UI, by IP, for services status probes over HTTP. */
  http_url?: string;
}

interface SharedServices {
  [key: string]: SharedService;
}

interface Services {
  [key: string]: any;
}

// Global state
let projects: Project[] = [];
let sharedServices: SharedServices = {};
let services: Services = {};
let autoRefreshInterval: NodeJS.Timeout | null = null;
const isDebugMode = process.argv.includes('--debug-mode');
console.log('RENDERER: Global state initialized', { debugMode: isDebugMode });

// Function to get emoji CSS class for dynamic backgrounds
function getEmojiClass(emoji: string): string {
    const emojiMap: { [key: string]: string } = {
        '🚀': 'emoji-rocket',
        '💻': 'emoji-computer',
        '🌟': 'emoji-star',
        '🔥': 'emoji-fire',
        '⚡': 'emoji-lightning',
        '🎯': 'emoji-target',
        '🏆': 'emoji-trophy',
        '💎': 'emoji-diamond',
        '🎨': 'emoji-art',
        '🔧': 'emoji-wrench',
        '📱': 'emoji-mobile',
        '🌐': 'emoji-globe',
        '🎮': 'emoji-game',
        '📊': 'emoji-chart',
        '🛡️': 'emoji-shield'
    };
    
    return emojiMap[emoji] || 'emoji-rocket'; // Default to rocket
}

// Initialize app
document.addEventListener('DOMContentLoaded', (): void => {
    console.log('DEBUG: DOMContentLoaded event fired');

    // Sync the theme module state with the attribute the inline <head> script
    // already set. That script runs before first paint so the splash is not
    // drawn in the wrong theme; this just brings `currentTheme` in line and
    // renders the picker.
    loadTheme();
    renderThemePicker();
    // Before anything is drawn: tagged markup first, then the pickers.
    applyI18n();
    renderLanguagePicker();
    // What to redraw when the language changes — everything built by code.
    i18nRerenders.push(
        () => renderProjects(), () => renderFilterBar(), () => renderWorkspace(),
        () => renderThemePicker(), () => renderFontSizeControls(), () => applyUiZoom(),
        () => renderServices(), () => renderServiceManager(), () => renderDictationStatus(),
        () => applyComposeLayout(), () => renderWslSetup(),
        () => { if (document.getElementById('settings-modal')?.classList.contains('show')) void renderWslCard(); },
        () => { if (document.getElementById('settings-modal')?.classList.contains('show')) void renderAiProfileList(); }
    );
    loadFilterState();
    loadTerminalFontSize();
    loadUiZoom();
    loadComposeLayout();
    hydrateIcons();
    // Once, on the container: rows are rebuilt on every poll.
    document.getElementById('projects-grid')?.addEventListener('click', onProjectListClick);
    watchWorkspaceSize();
    applyDockPlace();
    renderWorkspace();

    // Show initial loading screen
    showInitialLoading();
    
    // Read which optional services are enabled BEFORE the first render, so
    // minio/meilisearch are never briefly shown as "Stopped" on a machine that
    // simply never enabled them.
    loadOptionalServices()
        .then(() => refreshServiceCatalog())
        .then(() => Promise.all([
        loadProjects(),
        loadServices(),
        showAboutVersions()
    ])).then(() => {
        setupEventListeners();

        // Deliberately not awaited. It talks to GitHub, and nothing on screen
        // depends on the answer — putting it on the startup path would delay the
        // dashboard for a check nobody has asked for yet. The badge appears when
        // it lands.
        if (autoUpdateCheckEnabled()) checkUpdatesInBackground();
        // And again every few hours: Zeltro is often left open for days, and
        // a release made meanwhile would otherwise wait for the next launch.
        setInterval(() => { if (autoUpdateCheckEnabled()) void checkUpdatesInBackground(); }, UPDATE_RECHECK_MS);

        // Not awaited: the model is cached so this is quick, but the dashboard
        // has no reason to wait on it either way.
        if (dictationEnabled()) void restoreDictation();
        
        // Show debug indicator if in debug mode
        if (isDebugMode) {
            const debugIndicator = document.getElementById('debug-indicator');
            if (debugIndicator) {
                debugIndicator.style.display = 'block';
            }
        }
        
        console.log('DEBUG: DOMContentLoaded initialization complete');
        
        // Hide initial loading screen after a brief delay, then — on a first
        // launch only — ask which language to use.
        setTimeout(() => {
            hideInitialLoading();
            // A first run is a run of windows, one after another: one dark
            // backdrop under all of them, so the app doesn't flash through
            // between two, or while the next one is getting ready.
            if (firstLaunch) { setSetupCurtain(true); firstRunActive = true; }
            maybeAskLanguage();
            if (i18nState.chosen) void maybeAskTerms();
        }, 1000);
    }).catch((error) => {
        console.error('Failed to initialize app:', error);
        hideInitialLoading();
    });
});

function setupEventListeners(): void {
    // The framework picker is two dropdowns now, and each wires its own
    // onchange in the markup it generates.
    
    // GitHub repository checkbox
    const githubCheckbox: HTMLInputElement | null = document.getElementById('create-github-repo') as HTMLInputElement;
    if (githubCheckbox) {
        githubCheckbox.addEventListener('change', toggleGithubOptions);
    }

    // F5 key listener for manual refresh
    document.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'F5') {
            e.preventDefault(); // Prevent browser refresh
            manualRefresh();
        }
        // Enter opens the pre-selected profile, so the usual case — the
        // default — is Modify, Enter.
        if (e.key === 'Enter' && document.getElementById('profile-chooser-modal')?.classList.contains('show')) {
            e.preventDefault();
            void confirmProfileChoice();
        }
    });

    console.log('Event listeners setup complete', { 
        debugMode: isDebugMode,
        f5RefreshEnabled: true 
    });
}

function toggleGithubOptions(): void {
    const githubCheckbox: HTMLInputElement | null = document.getElementById('create-github-repo') as HTMLInputElement;
    const githubOptions: HTMLElement | null = document.getElementById('github-options');
    
    if (githubCheckbox && githubOptions) {
        githubOptions.style.display = githubCheckbox.checked ? 'block' : 'none';
    }
}

// ---------------------------------------------------------------------------
// Framework catalogue (New Project)
//
// Read from the CLI's src/catalog/frameworks.json rather than hardcoded. The
// form used to offer 3 of the 13 frameworks and send `--database mysql` for
// every one of them, which the CLI then silently coerced to whatever that
// framework actually supports.
// ---------------------------------------------------------------------------

interface CatalogFramework {
    slug: string;
    display: string;
    runtime: string;
    databases: string[];
    note: string;
}

let frameworkCatalog: CatalogFramework[] = [];

// `--version` only genuinely does something for these two:
//   laravel   -> sets CUR_LARAVEL_BRANCH, validated against Laravel's git tags
//   wordpress -> downloads wordpress-<version>.tar.gz
// The CLI's help also advertises `php: 8 or 7`, but frameworks/php.sh contains
// no version handling at all and the only PHP image in the tree is nginx-php8 —
// passing a PHP version silently gets you 8.3 either way. October CMS pins its
// own version through OCTOBER_VERSION rather than this flag. Reported upstream;
// offering a control for any of those would be lying to the user.
const VERSIONED_FRAMEWORKS = ['laravel', 'wordpress'];

// Cached PER HOST. A single cache would serve the previous host's frameworks on
// the next open, offering a remote machine's list for a local create or the
// reverse — and the mismatch would only surface when creation failed.
let frameworkCatalogHost = '';

async function loadFrameworkCatalog(hostId: string = 'local'): Promise<void> {
    if (frameworkCatalog.length > 0 && frameworkCatalogHost === hostId) return;

    const result = await ipcRenderer.invoke('get-framework-catalog', hostId);
    frameworkCatalogHost = hostId;
    frameworkCatalog = result.frameworks || [];

    const list = document.getElementById('framework-list');
    if (!list) return;

    if (frameworkCatalog.length === 0) {
        list.innerHTML = `<p class="app-list-empty">${tr('dash.newProject.catalogueUnreadable')}<br><small>${escapeHtml(result.error || '')}</small></p>`;
        return;
    }

    // Group by runtime, the way the CLI's own listing reads.
    const runtimes: string[] = [];
    for (const fw of frameworkCatalog) {
        if (!runtimes.includes(fw.runtime)) runtimes.push(fw.runtime);
    }

    // Two dropdowns rather than twenty-one radio buttons: pick a runtime, then a
    // framework within it. The full grid made the common case (Laravel, Django,
    // Express) as much work as the rare one, and grew every time the CLI added a
    // framework.
    list.innerHTML = `
        <div class="ssh-row">
            <div class="form-group">
                <label>${tr('dash.newProject.runtime')}</label>
                <select id="framework-runtime" data-testid="framework-runtime"
                        onchange="onRuntimeChange()">
                    ${runtimes.map((r) => `<option value="${escapeHtml(r)}">${escapeHtml(r)}</option>`).join('')}
                </select>
            </div>
            <div class="form-group">
                <label>${tr('dash.newProject.framework')}</label>
                <select id="framework-choice" data-testid="framework-choice"
                        onchange="onFrameworkChange()"></select>
            </div>
        </div>
        <p id="framework-note" class="settings-note" data-testid="framework-note"></p>`;

    // Laravel stays the default, so its runtime is what opens.
    const laravel = frameworkCatalog.find((fw) => fw.slug === 'laravel');
    const runtimeSelect = document.getElementById('framework-runtime') as HTMLSelectElement | null;
    if (runtimeSelect && laravel) runtimeSelect.value = laravel.runtime;

    onRuntimeChange();
}

// Fill the second dropdown from the first. Keeps the current framework selected
// when it belongs to the newly chosen runtime, so re-picking the same runtime
// does not silently move the selection.
function onRuntimeChange(): void {
    const runtime = (document.getElementById('framework-runtime') as HTMLSelectElement | null)?.value;
    const choice = document.getElementById('framework-choice') as HTMLSelectElement | null;
    if (!choice) return;

    const inRuntime = frameworkCatalog.filter((fw) => fw.runtime === runtime);
    const keep = choice.value;
    choice.innerHTML = inRuntime.map((fw) =>
        `<option value="${escapeHtml(fw.slug)}">${escapeHtml(fw.display)}</option>`).join('');

    if (inRuntime.some((fw) => fw.slug === keep)) choice.value = keep;
    else if (inRuntime.some((fw) => fw.slug === 'laravel')) choice.value = 'laravel';

    onFrameworkChange();
}

function selectedFramework(): CatalogFramework | null {
    const choice = document.getElementById('framework-choice') as HTMLSelectElement | null;
    if (!choice || !choice.value) return null;
    return frameworkCatalog.find((fw) => fw.slug === choice.value) || null;
}

function onFrameworkChange(): void {
    const framework = selectedFramework();
    if (!framework) return;

    // Offer only the engines this framework actually works with. "Auto" is the
    // default and sends no --database at all, letting the CLI apply its own
    // per-framework rule rather than the GUI second-guessing it.
    const select = document.getElementById('project-database') as HTMLSelectElement;
    if (select) {
        const options = [`<option value="">${tr('dash.newProject.databaseAuto')}</option>`];
        for (const db of framework.databases) {
            options.push(`<option value="${escapeHtml(db)}">${escapeHtml(db)}</option>`);
        }
        select.innerHTML = options.join('');
    }

    const help = document.getElementById('project-database-help');
    if (help) {
        help.textContent = framework.databases.length === 1
            ? tr('dash.newProject.databaseOnly', { framework: framework.display, database: framework.databases[0] })
            : tr('dash.newProject.databaseSupported');
    }

    // The catalogue's note carries what the name alone cannot — in-house
    // frameworks especially, which no one can be expected to recognise.
    const note = document.getElementById('framework-note');
    if (note) note.textContent = framework.note || '';

    toggleVersionGroups();
}

function toggleVersionGroups(): void {
    const framework = selectedFramework();
    const slug = framework?.slug || '';

    const versionGroups: Array<[string, string]> = [
        ['laravel-version-group', 'laravel'],
        ['wordpress-version-group', 'wordpress']
    ];

    for (const [id, owner] of versionGroups) {
        const group = document.getElementById(id);
        if (!group) continue;

        const show = slug === owner && VERSIONED_FRAMEWORKS.includes(slug);
        group.style.display = show ? 'block' : 'none';

        if (show && owner !== 'php') {
            const input = document.getElementById(`${owner}-version`) as HTMLInputElement;
            if (input) input.value = 'latest';
        }
    }
}

// Which hosts the dashboard shows. Local (when this machine has Zeltro) plus
// every configured SSH profile.
let dashboardHosts: Array<{ id: string; label: string }> = [];
// Read once and kept, because rendering needs it synchronously — an empty state
// that says the wrong thing for a second is worse than one that waits.
let platformCaps: { platform: string; localZeltro: boolean; remoteOnly: boolean; wslSupported: boolean; wsl: boolean } | null = null;
// Hosts that failed their last poll, so a tile-less host is distinguishable
// from a host that is simply empty.
let hostErrors: Record<string, string> = {};

async function refreshDashboardHosts(): Promise<void> {
    const caps = await ipcRenderer.invoke('get-platform-capabilities');
    platformCaps = caps;
    await loadSshProfiles();

    dashboardHosts = [];
    if (caps.localZeltro) dashboardHosts.push({ id: 'local', label: tr('common.thisComputer') });
    if (caps.wsl) dashboardHosts.push({ id: WSL_HOST, label: tr('wsl.hostLabel') });
    for (const p of sshProfiles) {
        if (p.host) dashboardHosts.push({ id: p.id, label: p.label || p.host });
    }
}

async function loadProjects(): Promise<void> {
    try {
        await refreshDashboardHosts();

        // Every host in parallel, AND rendered as each one answers.
        //
        // Waiting for all of them before rendering anything meant a single
        // unreachable host blanked the whole dashboard for its full ten-second
        // handshake timeout — local projects included. With a laptop powered
        // off, that is an empty grid and nothing to click, which reads as the
        // app being broken rather than one host being down.
        //
        // `--all` is required: zeltro status lists only RUNNING projects by
        // default, so without it the grid is empty whenever nothing is up.
        // NOT cleared here. Clearing upfront and refilling as hosts answered
        // made every project blink out and back on each ten-second poll — the
        // slow host's tiles were missing for as long as it took to answer.
        // Each host's entries are replaced when that host reports instead, so
        // what is on screen stays there until something newer arrives.
        const seenHosts = new Set<string>();

        const applyHost = (host: { id: string; label: string }, result: any): void => {
            // Drop anything already held for this host before re-adding, so a
            // second answer replaces rather than duplicates.
            seenHosts.add(host.id);
            projects = projects.filter((p) => ((p as any).hostId || 'local') !== host.id);

            if (result.code !== 0) {
                // Recorded rather than thrown away: a host that is down should
                // say so, not silently contribute nothing and look like a host
                // with no projects.
                hostErrors[host.id] = (result.stderr || result.stdout || tr('dash.hosts.didNotRespond')).split('\n')[0]!;
                return;
            }
            delete hostErrors[host.id];
            // Append: the parse must not clear what other hosts have added.
            parseProjectStatusJSON(result.stdout, host.id, true);
        };

        await Promise.all(dashboardHosts.map(async (h) => {
            const result = await ipcRenderer.invoke('execute-zeltro-on', h.id, 'status',
                ['--all', '--json-output']);
            applyHost(h, result);
            // Render on arrival. The fast hosts are visible while the slow ones
            // are still being waited on.
            renderProjects();
            renderFilterBar();
        }));

        // A host removed from settings, or one that never answered, must not
        // leave its projects on screen forever.
        const configured = new Set(dashboardHosts.map((h) => h.id));
        projects = projects.filter((p) => configured.has((p as any).hostId || 'local'));
        // Its "did not respond" line too: that was kept after the host was
        // deleted, naming a machine that is no longer configured.
        for (const id of Object.keys(hostErrors)) if (!configured.has(id)) delete hostErrors[id];

        renderProjects();
        renderFilterBar();   // counts derive from the project list
        renderServicesHostPicker();
    } catch (error) {
        console.error('Failed to load projects:', error);
        // Only show error if it's a real failure, not just empty state
        if (projects.length === 0) {
            console.log('No projects found, not showing error notification');
        } else {
            showError(tr('dash.projects.loadFailed'));
        }
    }
}

// Identity is (host, name), not name.
//
// Two hosts can each have a `drupal-test`. Everything used to key on the name
// alone — tile lookup, terminal session keys, the emoji filter — and with more
// than one host that silently conflates two different projects.
function projectKey(hostId: string, name: string): string {
    return `${hostId}:${name}`;
}

function keyOf(project: Project): string {
    return projectKey((project as any).hostId || 'local', project.name);
}

function parseProjectStatusJSON(statusOutput: string, hostId: string = 'local',
                                append: boolean = false): void {
    if (!append) {
        projects = [];
        sharedServices = {};
    }
    
    if (!statusOutput || statusOutput.trim() === '') {
        console.log('Empty status output, no projects to parse');
        return;
    }
    
    // Check if output looks like JSON
    const trimmed: string = statusOutput.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        console.log('Status output is not JSON format, likely no projects or services stopped:', trimmed);
        return;
    }
    
    try {
        const data = JSON.parse(statusOutput);
        
        // Store shared services data
        // Shared services are per host. The panel shows the local set, or the
        // first host's when there is no local install — merging them would
        // present one machine's Redis as though it were another's.
        if (!append || Object.keys(sharedServices).length === 0) {
            sharedServices = data.shared_services || {};
        }
        
        // Parse projects
        if (data.projects && Array.isArray(data.projects)) {
            for (const projectData of data.projects) {
                // Display metadata arrives WITH operational state now, in the
                // same object from the same call (CLI 36109a7). It used to come
                // from a separate pass that opened each project's compose file,
                // and every bug in this area came from those two paths racing.
                //
                // Absent keys are absent rather than blank, so the `||` defaults
                // still apply. Unknown keys (type, version) pass through and are
                // ignored.
                const meta = projectData.metadata || {};

                const project: Project = {
                    name: projectData.name || '',
                    display_name: meta.display_name || projectData.name || '',
                    description: meta.description || '',
                    // A folder project with no emoji of its own looks like a folder.
                    emoji: meta.emoji || (projectData.kind === 'folder' ? '📁' : '🚀'),
                    type: 'php', // Default type
                    folderExists: projectData.folder_exists === true,
                    dockerRunning: projectData.docker_running === true,
                    portMapped: projectData.port_mapped === true,
                    localUrl: projectData.local_url || '',
                    lanUrl: projectData.lan_url || '',
                    port: projectData.external_port ? parseInt(projectData.external_port) : null,
                    status: 'stopped',
                    kind: projectData.kind === 'folder' ? 'folder' : 'docker',
                    origin: projectData.origin === 'added' ? 'added' : 'created',
                    path: String(projectData.path || ''),
                    missing: projectData.missing === true
                };

                // Carried for sorting and for the parked check. The CLI passes
                // the raw status string through untouched; applying "only the
                // exact string disabled disables" stays on this side.
                (project as any).last_on = meta.last_on || '';
                (project as any).status_meta = meta.status || '';
                // Only the flag: the idea itself is fetched when its page opens.
                (project as any).has_idea = meta.has_idea === true;
                // Which machine this project lives on. Everything downstream —
                // the tile's actions, its terminal, its key — needs it.
                (project as any).hostId = hostId;
                // The container address. Zeltro no longer writes /etc/hosts, so
                // this is the route from the machine itself.
                (project as any).projectIp = projectData.project_ip || '';
                
                // Determine overall status.
                //
                // `port_mapped` is NOT a liveness signal. Zeltro routes to a
                // project by hostname via its VPC IP (http://<project>/), so an
                // adapted multi-service compose — anything `zeltro install`
                // produces with an nginx front — runs perfectly with no host
                // port published at all. Requiring port_mapped here marked a
                // verified-healthy install (HTTP 200) as stopped, offered a
                // "Start" button for an already-running container, and hid its
                // URL. The container being up is what "running" means.
                // `ping_status` is diagnostic, not a liveness signal, and this
                // used to treat it as one — anything other than ok/skipped meant
                // "starting". That inverted on macOS, where Docker Desktop keeps
                // containers inside a VM so their IPs are permanently
                // unreachable from the host: the CLI reports `not_applicable`
                // there, which is neither of the two allowed values, so every
                // healthy Mac project rendered as a red not-running tile.
                //
                // An allowlist of known-good values would break again on the
                // next one. So: docker_running decides up or down, http_status
                // decides whether it is serving yet, and anything unknown
                // defaults to running — because docker_running is the
                // authoritative signal and "I cannot tell" is not evidence of a
                // problem.
                if (!project.dockerRunning) {
                    project.status = 'stopped';
                } else if (projectData.http_status === 'failed') {
                    // Up, but not answering yet — mid-boot.
                    project.status = 'starting';
                } else {
                    project.status = 'running';
                }
                
                // Detect project type from name (simplified)
                if (project.name.includes('laravel') || project.name.includes('api')) {
                    project.type = 'laravel';
                } else if (project.name.includes('wordpress') || project.name.includes('wp')) {
                    project.type = 'wordpress';
                } else {
                    project.type = 'php';
                }
                
                projects.push(project);
            }
        }
        
    } catch (error) {
        console.error('Failed to parse JSON status output:', error);
        console.log('Raw output that failed to parse:', statusOutput);
        // Only show error if the directory exists but parsing failed
        // This prevents errors when services are simply stopped or directory is empty
        if (statusOutput.includes('Error:') || statusOutput.includes('Failed:')) {
            showError(tr('dash.projects.parseFailed'));
        } else {
            console.log('Non-JSON output likely due to stopped services, not showing error');
        }
    }
}

// Display metadata now arrives inside `zeltro status --json-output` (CLI
// 36109a7), merged onto each project at parse time. What used to be here — a
// per-project docker-compose.yaml read, a cache keyed by project name, and a
// merge applied at render time — is gone, along with the two bugs that only
// existed because operational state and display metadata arrived by different
// routes and could disagree.
//
// withMetadata is kept as an identity function rather than removed: it is named
// at eleven call sites, and reading `withMetadata(p).emoji` still says "this is
// the display value" at each one. Deleting it would be a bigger diff that says
// less.
function withMetadata(project: Project): Project {
    return project;
}

// Legacy function - redirects to JSON version
function parseProjectStatus(statusOutput: string): void {
    console.log('DEBUG: parseProjectStatus called - redirecting to JSON version');
    parseProjectStatusJSON(statusOutput);
}


// ---------------------------------------------------------------------------
// PER-MACHINE PREFERENCES
//
// Things that belong to this machine rather than to a project, so they live in
// localStorage next to the filters.
// ---------------------------------------------------------------------------


// Interface size — everything, terminals included.
//
// Electron's zoom factor, owned by the page so it is remembered across
// restarts and shown in Appearance. The View menu, Ctrl+=/−/0 and Ctrl+scroll
// outside a terminal all come through here rather than changing Chromium's
// zoom underneath the setting. index.html applies the stored value before
// first paint, so the app does not open small and then jump.
const UI_ZOOM_KEY = 'zeltro-gui-ui-zoom';
const UI_ZOOM_STEPS = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.5, 1.75, 2, 2.25, 2.5];

let uiZoom = 1;

function loadUiZoom(): void {
    try {
        const n = Number(localStorage.getItem(UI_ZOOM_KEY));
        if (n >= UI_ZOOM_STEPS[0]! && n <= UI_ZOOM_STEPS[UI_ZOOM_STEPS.length - 1]!) uiZoom = n;
    } catch { /* storage unavailable; 100% it is */ }
    applyUiZoom();
}

function applyUiZoom(): void {
    try { require('electron').webFrame.setZoomFactor(uiZoom); } catch { /* not in Electron */ }
    const readout = document.getElementById('ui-zoom-readout');
    if (readout) readout.textContent = `${Math.round(uiZoom * 100)}%`;
    const slider = document.getElementById('ui-zoom') as HTMLInputElement | null;
    if (slider) slider.value = String(Math.round(uiZoom * 100));
    // Every pixel measurement just changed, so the terminal's column count did too.
    requestAnimationFrame(() => {
        const active = terminalSessions.get(activeTerminalId);
        if (active) fitTerminal(active);
    });
}

function setUiZoom(value: number | string): void {
    const n = Math.round(Number(value) * 100) / 100;
    const min = UI_ZOOM_STEPS[0]!, max = UI_ZOOM_STEPS[UI_ZOOM_STEPS.length - 1]!;
    if (!(n >= min && n <= max)) return;
    uiZoom = n;
    try { localStorage.setItem(UI_ZOOM_KEY, String(n)); } catch { /* not persisted */ }
    applyUiZoom();
}

// Step to the next size up or down. Steps rather than a fixed increment, so
// the sizes people land on are the same ones every time.
function nudgeUiZoom(direction: number): void {
    if (direction === 0) { setUiZoom(1); return; }
    const next = direction > 0
        ? UI_ZOOM_STEPS.find((z) => z > uiZoom + 0.001)
        : [...UI_ZOOM_STEPS].reverse().find((z) => z < uiZoom - 0.001);
    if (next !== undefined) setUiZoom(next);
}

ipcRenderer.on('ui-zoom', (_event: any, direction: number) => nudgeUiZoom(direction));

// The message box under each terminal: foldable to a bar, and taller by
// dragging its top edge upward. One layout for every session, remembered —
// switching projects should not rearrange the screen.
const COMPOSE_KEY = 'zeltro-gui-compose';
const COMPOSE_MIN = 44;
const COMPOSE_DEFAULT = 96;

const composeLayout = { collapsed: false, height: COMPOSE_DEFAULT };

function loadComposeLayout(): void {
    try {
        const saved = JSON.parse(localStorage.getItem(COMPOSE_KEY) || '{}');
        composeLayout.collapsed = saved.collapsed === true;
        const h = Number(saved.height);
        if (h >= COMPOSE_MIN && h <= 2000) composeLayout.height = Math.round(h);
    } catch { /* defaults */ }
    applyComposeLayout();
}

function saveComposeLayout(): void {
    try { localStorage.setItem(COMPOSE_KEY, JSON.stringify(composeLayout)); } catch { /* not persisted */ }
}

// On the root, so a session opened later picks it up with no extra work.
function applyComposeLayout(): void {
    const root = document.documentElement;
    root.style.setProperty('--compose-height', `${composeLayout.height}px`);
    root.classList.toggle('compose-collapsed', composeLayout.collapsed);
    inAllWindows<HTMLElement>('.compose-toggle').forEach((b) => {
        const label = composeLayout.collapsed ? tr('dash.compose.show') : tr('dash.compose.hide');
        b.setAttribute('aria-label', label);
        b.title = label;
        const chevron = b.querySelector('.compose-chevron');
        if (chevron) chevron.textContent = composeLayout.collapsed ? '▴' : '▾';
    });
    // The terminal just gained or lost rows.
    requestAnimationFrame(() => {
        const active = terminalSessions.get(activeTerminalId);
        if (active) fitTerminal(active);
    });
}

function setComposeCollapsed(collapsed: boolean): void {
    composeLayout.collapsed = collapsed;
    saveComposeLayout();
    applyComposeLayout();
}

// Height of the text area, capped so the terminal always keeps some room.
function setComposeHeight(px: number): void {
    const view = document.querySelector('.session-view.active') as HTMLElement | null;
    const max = Math.max(COMPOSE_MIN, (view?.getBoundingClientRect().height || 800) * 0.7);
    composeLayout.height = Math.round(Math.min(max, Math.max(COMPOSE_MIN, px)));
    applyComposeLayout();
}

// Dragging the bar up grows the box upward — it sits at the bottom of the
// session, so extra height can only come out of the terminal above it.
function wireComposeResize(bar: HTMLElement): void {
    bar.addEventListener('pointerdown', (e: PointerEvent) => {
        if ((e.target as HTMLElement).closest('.compose-toggle') || e.button !== 0) return;
        e.preventDefault();
        const startY = e.clientY;
        // Dragging a folded box opens it, from nothing.
        const startH = composeLayout.collapsed ? COMPOSE_MIN : composeLayout.height;
        if (composeLayout.collapsed) { composeLayout.collapsed = false; applyComposeLayout(); }
        bar.setPointerCapture(e.pointerId);
        document.documentElement.classList.add('compose-resizing');

        const move = (ev: PointerEvent) => setComposeHeight(startH + (startY - ev.clientY));
        const end = (ev: PointerEvent) => {
            bar.releasePointerCapture(ev.pointerId);
            bar.removeEventListener('pointermove', move);
            bar.removeEventListener('pointerup', end);
            bar.removeEventListener('pointercancel', end);
            document.documentElement.classList.remove('compose-resizing');
            saveComposeLayout();
        };
        bar.addEventListener('pointermove', move);
        bar.addEventListener('pointerup', end);
        bar.addEventListener('pointercancel', end);
    });
    bar.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('.compose-toggle')) return;
        composeLayout.height = COMPOSE_DEFAULT;
        composeLayout.collapsed = false;
        saveComposeLayout();
        applyComposeLayout();
    });
}

// --- Project tabs and the dock ------------------------------------------------
//
// Home is the grid of projects; each project opened from it gets a tab (Shawn,
// Nov 2026). A tab is the project's app, with a dock beside it holding the
// project's details and controls, the AI's terminal and the message box. The
// dock sits on the right, along the bottom, or in a window of its own, like
// Chrome's developer tools; where is one setting for every tab.
//
// The tab's view outlives its AI session: closing the session leaves the app
// and the controls, with a button to start the AI again. A session lives in
// its project's tab, and `session.view` is that tab's view, so everything that
// looks things up in a session's view finds the preview and the message box
// alike. With the dock in its own window, the dock isn't inside the view any
// more: sq() looks in both.
interface ProjectTab { key: string; hostId: string; project: string; view: HTMLElement; dock: HTMLElement; }
const projectTabs = new Map<string, ProjectTab>();
/** The tab showing: '' is Home. */
let activeTabKey = '';

type DockPlace = 'right' | 'bottom' | 'popout';
let dockPlace: DockPlace = 'right';
try {
    const saved = localStorage.getItem('zeltro-dock-place');
    if (saved === 'right' || saved === 'bottom' || saved === 'popout') dockPlace = saved;
} catch { /* storage unavailable */ }
// A dock in its own window doesn't come back as one at launch: the window is
// opened when it's asked for (setDockPlace), so a launch starts docked.
const startupDock: DockPlace = dockPlace === 'popout' ? 'right' : dockPlace;
dockPlace = startupDock;

/** Something with a view to look things up in: a session or a tab. */
interface ViewHost { view: HTMLElement; hostId: string; project: string; }

function dockOfView(view: HTMLElement): HTMLElement | null {
    return (view as any).__dock || null;
}

/** querySelector across a tab's view and its dock, wherever the dock is. */
function sq<T extends Element = HTMLElement>(host: { view: HTMLElement }, selector: string): T | null {
    return (host.view.querySelector(selector) || dockOfView(host.view)?.querySelector(selector) || null) as T | null;
}

function sqa<T extends Element = HTMLElement>(host: { view: HTMLElement }, selector: string): T[] {
    const dock = dockOfView(host.view);
    const inView = [...host.view.querySelectorAll(selector)] as T[];
    return dock && !host.view.contains(dock) ? inView.concat([...dock.querySelectorAll(selector)] as T[]) : inView;
}

function tabFor(hostId: string, project: string): ProjectTab | undefined {
    return projectTabs.get(projectKey(hostId, project));
}

function tabForName(project: string): ProjectTab | undefined {
    return tabFor(hostOf(project), project);
}

function findProject(hostId: string, name: string): Project | undefined {
    return projects.find((p) => ((p as any).hostId || 'local') === hostId && p.name === name);
}

// The project's tab, made on first use.
function ensureProjectTab(hostId: string, project: string): ProjectTab {
    const key = projectKey(hostId, project);
    const have = projectTabs.get(key);
    if (have) return have;
    const tab: ProjectTab = { key, hostId, project, view: document.createElement('div'), dock: document.createElement('div') };
    buildProjectTabView(tab);
    projectTabs.set(key, tab);
    document.getElementById('workspace')?.appendChild(tab.view);
    return tab;
}

function buildProjectTabView(tab: ProjectTab): void {
    const project = escapeHtml(tab.project);
    const view = tab.view;
    view.className = 'session-view';
    view.dataset.key = tab.key;
    view.dataset.testid = `project-view-${tab.project}`;
    view.innerHTML = `
        <div class="tab-body">
            <div class="session-preview">
                <div class="preview-bar">
                    <button class="icon-btn preview-back" disabled data-testid="preview-back-${project}" onclick="previewBack('${project}')"
                            title="${tr('panel.preview.back')}" data-i18n-title="panel.preview.back" aria-label="${tr('panel.preview.back')}" data-i18n-aria-label="panel.preview.back">${icon('back')}</button>
                    <button class="icon-btn preview-forward" disabled data-testid="preview-forward-${project}" onclick="previewForward('${project}')"
                            title="${tr('panel.preview.forward')}" data-i18n-title="panel.preview.forward" aria-label="${tr('panel.preview.forward')}" data-i18n-aria-label="panel.preview.forward">${icon('forward')}</button>
                    <button class="icon-btn preview-reload" data-testid="preview-reload-${project}" onclick="previewReload('${project}')"
                            title="${tr('panel.preview.reload')}" data-i18n-title="panel.preview.reload" aria-label="${tr('panel.preview.reload')}" data-i18n-aria-label="panel.preview.reload">${icon('reload')}</button>
                    <button class="btn btn-secondary btn-small preview-pick" aria-pressed="false" data-testid="preview-pick-${project}" onclick="previewPick('${project}')"
                            title="${tr('panel.preview.pickTitle')}" data-i18n-title="panel.preview.pickTitle">${icon('pick')}<span data-i18n="panel.preview.pick">${tr('panel.preview.pick')}</span></button>
                    <input class="preview-address" type="text" spellcheck="false" data-testid="preview-address-${project}"
                           aria-label="${tr('panel.preview.address')}" data-i18n-aria-label="panel.preview.address">
                    <button class="icon-btn preview-external" data-testid="preview-external-${project}" onclick="previewOpenExternal('${project}')"
                            title="${tr('panel.preview.openExternal')}" data-i18n-title="panel.preview.openExternal" aria-label="${tr('panel.preview.openExternal')}" data-i18n-aria-label="panel.preview.openExternal">${icon('external')}</button>
                </div>
                <div class="preview-body">
                    <div class="preview-message" data-testid="preview-message-${project}"></div>
                </div>
            </div>
            <div class="dock-splitter" role="separator" aria-orientation="vertical"></div>
            <div class="popout-note" data-testid="popout-note-${project}">
                <p data-i18n="panel.dock.inWindow">${tr('panel.dock.inWindow')}</p>
                <button class="btn btn-secondary btn-small" onclick="setDockPlace('right')" data-i18n="panel.dock.bringBack">${tr('panel.dock.bringBack')}</button>
            </div>
        </div>`;
    const address = view.querySelector('.preview-address') as HTMLInputElement;
    address.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        previewGo(tab.project, address.value);
    });

    const dock = tab.dock;
    dock.className = 'tab-dock';
    dock.dataset.testid = `dock-${tab.project}`;
    dock.innerHTML = `
        <div class="dock-head">
            <div class="dock-info"></div>
            <div class="dock-place" role="group" aria-label="${tr('panel.dock.place')}" data-i18n-aria-label="panel.dock.place">
                ${(['right', 'bottom', 'popout'] as DockPlace[]).map((p) => `
                <button class="icon-btn dock-place-${p}" data-place="${p}" data-testid="dock-${p}-${project}"
                        title="${tr(`panel.dock.${p}`)}" data-i18n-title="panel.dock.${p}" aria-label="${tr(`panel.dock.${p}`)}" data-i18n-aria-label="panel.dock.${p}"
                        onclick="setDockPlace('${p}')">${icon(`dock-${p}`)}</button>`).join('')}
            </div>
        </div>
        <div class="dock-controls"></div>
        <div class="dock-tabs" role="tablist">
            <button type="button" class="dock-tab active" role="tab" data-pane="terminal" data-testid="dock-tab-terminal-${project}"
                    onclick="setDockPane(this.closest('.tab-dock'), 'terminal')">${icon('terminal')}<span data-i18n="panel.dock.terminal">${tr('panel.dock.terminal')}</span></button>
            <button type="button" class="dock-tab" role="tab" data-pane="notices" data-testid="dock-tab-notices-${project}"
                    onclick="setDockPane(this.closest('.tab-dock'), 'notices')"><span data-i18n="panel.dock.notices">${tr('panel.dock.notices')}</span><span class="dock-tab-count"></span></button>
        </div>
        <div class="dock-session"></div>
        <div class="dock-notices" data-testid="notices-${project}" style="display: none;">
            <div class="notices-head">
                <button type="button" class="btn btn-secondary btn-small" data-testid="notices-clear-${project}"
                        onclick="clearProjectNotices('${escapeHtml(tab.key)}')" data-i18n="panel.dock.noticesClear">${tr('panel.dock.noticesClear')}</button>
            </div>
            <ol class="notices-list"></ol>
        </div>`;
    dock.dataset.key = tab.key;
    (view as any).__dock = dock;
    view.querySelector('.tab-body')!.insertBefore(dock, view.querySelector('.popout-note'));
    wireDockSplitter(view.querySelector('.dock-splitter') as HTMLElement);
    renderDockIdle(tab);
    renderProjectNotices(tab.key);
    applyI18n(view);
}

// The dock without a session: what starting one takes.
function renderDockIdle(tab: ProjectTab): void {
    const slot = tab.dock.querySelector('.dock-session') as HTMLElement | null;
    if (!slot || slot.querySelector('.dock-live')) return;
    const parsed = findProject(tab.hostId, tab.project);
    const disabled = parsed ? isDisabled(parsed) : false;
    const noAi = aiProfiles.length === 0;
    const name = escapeHtml(tab.project);
    slot.innerHTML = `
        <div class="dock-idle" data-testid="dock-idle-${name}">
            ${disabled ? `<p>${tr('panel.workspace.disabledHint')}</p>`
                : noAi ? `<p>${tr('panel.dock.noAi')}</p>
                    <button class="btn btn-primary" data-testid="dock-setup-ai-${name}" onclick="openAiSetup(false)">${tr('panel.dock.setUpAi')}</button>`
                : `<p>${tr('panel.dock.noSession')}</p>
                    <button class="btn btn-create" data-testid="workspace-modify"
                            onclick="modifyWithAI('${name}')">${tr('panel.workspace.openAiSession')}</button>`}
        </div>`;
}

// The project's details and controls at the top of the dock, redrawn with
// every status refresh (nothing live in them).
function renderDockHead(tab: ProjectTab): void {
    const info = tab.dock.querySelector('.dock-info') as HTMLElement | null;
    const controls = tab.dock.querySelector('.dock-controls') as HTMLElement | null;
    const parsed = findProject(tab.hostId, tab.project);
    if (!info || !controls) return;
    if (!parsed) {
        info.innerHTML = `<span class="dock-name">${escapeHtml(tab.project)}</span>`;
        controls.innerHTML = '';
        return;
    }
    const project = withMetadata(parsed);
    const state = projectState(parsed);
    info.innerHTML = `
        <span class="project-status-dot ${state.cls}" title="${state.label}"></span>
        <span class="dock-emoji">${projectEmoji(parsed)}</span>
        <span class="dock-name" title="${escapeHtml(project.display_name || project.name)}">${escapeHtml(project.display_name || project.name)}</span>
        <span class="dock-state">${state.label}</span>`;
    const pkey = keyOf(parsed);
    const unattended = projectUnattended(tab.hostId, tab.project);
    const agent = aiProfiles.find((p) => p.id === projectProfileId(tab.hostId, tab.project))?.agent || '';
    // Antigravity and Hermes have no "ask this time" switch: off, their own setting decides.
    const noAsk = !unattended && (agent === 'agy' || agent === 'hermes');
    controls.innerHTML = `
        <div class="project-actions">${projectActions(parsed)}</div>
        ${isDisabled(parsed) ? '' : `<label class="dock-toggle" title="${escapeHtml(tr('panel.dock.unattendedHelp'))}">
            <input type="checkbox" data-testid="unattended-${escapeHtml(project.name)}" ${unattended ? 'checked' : ''}
                   onchange="setProjectUnattended('${escapeHtml(pkey)}', this.checked)">
            <span>${tr('panel.dock.unattended')}</span>
        </label>`}
        ${noAsk ? `<p class="dock-description">${escapeHtml(tr('panel.dock.unattendedNoAsk', { agent: AI_AGENT_NAMES[agent] || agent }))}</p>` : ''}
        <div class="project-urls">${projectUrls(parsed)}</div>
        ${project.description ? `<p class="dock-description">${escapeHtml(project.description)}</p>` : ''}
        <div class="row-notice-host" data-notice-host="${escapeHtml(project.name)}"></div>`;
}

function projectState(parsed: Project): { cls: string; label: string } {
    const folder = isFolder(parsed);
    const disabled = isDisabled(parsed);
    return {
        cls: folder ? (parsed.missing ? 'folder missing' : 'folder')
            : disabled ? 'disabled' : parsed.status === 'running' ? 'running' : 'stopped',
        label: folder ? tr(parsed.missing ? 'dash.projects.statusFolderMissing' : 'dash.projects.statusFolder')
            : disabled ? tr('dash.projects.statusDisabled')
            : parsed.status === 'running' ? tr('common.running') : tr('common.stopped')
    };
}

// Every control a project has: in its tab's dock (Home's buttons only open).
// Each an icon with its name in title and aria-label, which is also what the
// suite and screen readers go by.
function projectActions(parsed: Project): string {
    const project = withMetadata(parsed);
    const name = escapeHtml(project.name);
    const key = escapeHtml(keyOf(parsed));
    const pHost = (parsed as any).hostId || 'local';
    const act = (iconName: string, label: string, handler: string, cls: string, testid = '') =>
        `<button class="icon-btn ${cls}" title="${label}" aria-label="${label}"
                 ${testid ? `data-testid="${testid}"` : ''} onclick="${handler}">${icon(iconName)}</button>`;
    // A folder project: no start/stop and no parking (nothing runs), but its
    // AI session, its details, its folder and removal. A folder that was moved
    // or deleted can only be forgotten.
    if (isFolder(parsed)) {
        return parsed.missing
            ? act('trash', tr('dash.projects.forgetFolder'), `removeFolderProject('${name}')`, 'icon-danger', `trash-${name}`)
            : act('sparkles', tr('dash.projects.actModify'), `modifyWithAI('${name}')`, 'icon-ai', `modify-${name}`)
              + act('edit', tr('common.edit'), `editProject('${name}')`, '', `edit-${name}`)
              + (pHost === 'local'
                  ? act('folder', tr('dash.projects.openFolder'), `openProjectFolder('${key}')`, '', `open-folder-${name}`) : '')
              + act('trash', parsed.origin === 'added' ? tr('dash.projects.forgetFolder') : tr('common.trash'),
                    `removeFolderProject('${name}')`, 'icon-danger', `trash-${name}`);
    }
    // Parked. Start, Modify with AI and Edit are gone rather than greyed: the
    // CLI refuses startup on a disabled project outright. Trash stays: parking
    // is often the step before deleting.
    if (isDisabled(parsed)) {
        return act('unarchive', tr('dash.projects.actEnable'), `enableProject('${name}')`, 'icon-ok', `enable-${name}`)
            + act('trash', tr('common.trash'), `showRemoveProjectModal('${name}')`, 'icon-danger', `trash-${name}`);
    }
    return (project.status !== 'stopped'
            ? act('stop', tr('common.stop'), `stopProject('${name}')`, 'icon-warn', `stop-${name}`)
            : act('play', tr('common.start'), `startProject('${name}')`, 'icon-ok', `start-${name}`))
        + act('sparkles', tr('dash.projects.actModify'), `modifyWithAI('${name}')`, 'icon-ai', `modify-${name}`)
        + act('edit', tr('common.edit'), `editProject('${name}')`, '', `edit-${name}`)
        + act('archive', tr('dash.projects.actDisable'), `disableProject('${name}')`, '', `disable-${name}`)
        + act('trash', tr('common.trash'), `showRemoveProjectModal('${name}')`, 'icon-danger', `trash-${name}`);
}

// The strip: Home, then each open project with its state and small controls.
function renderTabStrip(): void {
    const strip = document.getElementById('app-tabs');
    if (!strip) return;
    const tabs = [...projectTabs.values()];
    strip.innerHTML = `
        <button class="app-tab app-tab-home${activeTabKey === '' ? ' active' : ''}" role="tab" aria-selected="${activeTabKey === ''}"
                data-testid="tab-home" onclick="selectProject('')">${icon('home')}<span>${tr('panel.tabs.home')}</span></button>
        ${tabs.map((tab) => {
            const parsed = findProject(tab.hostId, tab.project);
            const name = escapeHtml(tab.project);
            const state = parsed ? projectState(parsed) : { cls: 'stopped', label: '' };
            const display = parsed ? withMetadata(parsed).display_name || tab.project : tab.project;
            const session = sessionForProject(tab.hostId, tab.project);
            const runnable = parsed && !isFolder(parsed) && !isDisabled(parsed);
            const toggle = !runnable ? '' : parsed!.status !== 'stopped'
                ? `<span class="tab-ctl icon-warn" role="button" tabindex="-1" data-testid="tab-stop-${name}" title="${tr('common.stop')}" aria-label="${tr('common.stop')}"
                         onclick="event.stopPropagation(); stopProject('${name}')">${icon('stop')}</span>`
                : `<span class="tab-ctl icon-ok" role="button" tabindex="-1" data-testid="tab-start-${name}" title="${tr('common.start')}" aria-label="${tr('common.start')}"
                         onclick="event.stopPropagation(); startProject('${name}')">${icon('play')}</span>`;
            return `
            <button class="app-tab${activeTabKey === tab.key ? ' active' : ''}${session && !session.exited && session.view.classList.contains('agent-busy') ? ' busy' : ''}"
                    role="tab" aria-selected="${activeTabKey === tab.key}" data-key="${escapeHtml(tab.key)}" data-testid="tab-${name}"
                    onclick="selectProject(this.dataset.key)" title="${escapeHtml(display)} · ${state.label}">
                <span class="project-status-dot ${state.cls}"></span>
                <span class="tab-emoji">${parsed ? projectEmoji(parsed) : ''}</span>
                <span class="tab-name">${escapeHtml(display)}</span>
                ${session && !session.exited ? `<span class="tab-ai" title="${tr('dash.projects.sessionOpen')}">${icon('terminal')}</span>` : ''}
                ${attentionBadge(tab.key)}
                ${toggle}
                <span class="tab-ctl tab-close" role="button" tabindex="-1" data-testid="tab-close-${name}" title="${tr('panel.tabs.close')}" aria-label="${tr('panel.tabs.close')}"
                      onclick="event.stopPropagation(); closeProjectTab(this.closest('.app-tab').dataset.key)">${icon('close')}</span>
            </button>`;
        }).join('')}`;
}

// Opening a project from Home: its tab, the project started if it's stopped,
// and its AI, when one is set up and works as it is. A problem with the AI
// (signed out, nothing set up) is left to the dock to offer, rather than
// asked in a window over the app that was just opened.
async function openProject(key: string): Promise<void> {
    const { hostId, name } = splitProjectKey(key);
    const parsed = findProject(hostId, name);
    if (!parsed) return;
    selectProject(key);
    track('project_opened', { running: parsed.status === 'running' });
    if (!isFolder(parsed) && !isDisabled(parsed) && parsed.status === 'stopped') void startProject(name);
    const live = sessionForProject(hostId, name);
    if (isDisabled(parsed) || (live && !live.exited)) return;
    await loadAiProfiles();
    const profileId = projectProfileId(hostId, name);
    if (!profileId) { const tab = tabFor(hostId, name); if (tab) renderDockIdle(tab); return; }
    const problem = await profileProblem(profileId, hostId).catch(() => ({ message: 'x' }));
    if (problem.message) return;
    await startResumeSession(name, hostId, profileId);
}

function closeProjectTab(key: string): void {
    const tab = projectTabs.get(key);
    if (!tab) return;
    const session = sessionForProject(tab.hostId, tab.project);
    if (session) killTerminal(session.id);
    if (popoutTabKey === key) emptyPopout();
    tab.view.querySelector('webview')?.remove();
    tab.view.remove();
    tab.dock.remove();
    const order = [...projectTabs.keys()];
    const at = order.indexOf(key);
    projectTabs.delete(key);
    track('project_tab_closed', {});
    if (activeTabKey === key) {
        const next = order[at + 1] || order[at - 1] || '';
        selectProject(next === key ? '' : next);
    } else {
        renderTabStrip();
    }
}

// --- Notices: what the agent told the person, kept per project ------------------
//
// Shawn, Nov 2026: `zeltro gui notify` (info, success, warning, danger) shows
// as a pop-up and goes into the project's Notices list in its panel, a
// running log like Chrome's developer tools, so a default login the agent
// set up can be found again. Newest first; kept while Zeltro runs.
interface ProjectNotice { level: GuiLevel; title: string; message: string; at: number; }
const projectNotices = new Map<string, ProjectNotice[]>();
const noticesUnread = new Map<string, number>();

function addProjectNotice(key: string, level: GuiLevel, title: string, message: string): void {
    const list = projectNotices.get(key) || [];
    list.unshift({ level, title, message, at: Date.now() });
    projectNotices.set(key, list.slice(0, 200));
    const tab = projectTabs.get(key);
    const seen = tab && activeTabKey === key && tab.dock.dataset.pane === 'notices';
    if (!seen) noticesUnread.set(key, (noticesUnread.get(key) || 0) + 1);
    renderProjectNotices(key);
}

function clearProjectNotices(key: string): void {
    projectNotices.delete(key);
    noticesUnread.delete(key);
    renderProjectNotices(key);
}

const NOTICE_ICONS: Record<GuiLevel, string> = { info: 'ℹ', success: '✓', warning: '⚠', danger: '✕' };

function renderProjectNotices(key: string): void {
    const tab = projectTabs.get(key);
    if (!tab) return;
    const list = projectNotices.get(key) || [];
    const ol = tab.dock.querySelector('.notices-list') as HTMLElement | null;
    if (ol) {
        ol.innerHTML = list.length ? list.map((n, i) => `
            <li class="notice notice-${n.level}" data-testid="notice-${n.level}">
                <span class="notice-icon" aria-hidden="true">${NOTICE_ICONS[n.level]}</span>
                <div class="notice-body">
                    <strong>${escapeHtml(n.title)}</strong>
                    ${n.message ? `<pre class="notice-message">${escapeHtml(n.message)}</pre>` : ''}
                    <time>${new Date(n.at).toLocaleTimeString(i18n.intlLocale(), { hour: 'numeric', minute: '2-digit' })}</time>
                </div>
                ${n.message ? `<button type="button" class="icon-btn notice-copy" title="${escapeHtml(tr('panel.dock.noticeCopy'))}"
                        aria-label="${escapeHtml(tr('panel.dock.noticeCopy'))}" onclick="copyProjectNotice('${escapeHtml(key)}', ${i})">⧉</button>` : ''}
            </li>`).join('') : `<li class="notices-empty">${tr('panel.dock.noticesEmpty')}</li>`;
    }
    const count = tab.dock.querySelector('.dock-tab-count') as HTMLElement | null;
    const unread = noticesUnread.get(key) || 0;
    if (count) { count.textContent = unread ? String(unread) : ''; count.style.display = unread ? '' : 'none'; }
}

function copyProjectNotice(key: string, i: number): void {
    const n = projectNotices.get(key)?.[i];
    if (!n) return;
    void navigator.clipboard.writeText(n.message ? `${n.title}\n${n.message}` : n.title);
    showSuccess(tr('panel.dock.noticeCopied'));
}

// The dock's Terminal / Notices tabs.
function setDockPane(dock: HTMLElement | null, pane: 'terminal' | 'notices'): void {
    if (!dock) return;
    dock.dataset.pane = pane;
    dock.querySelectorAll<HTMLElement>('.dock-tab').forEach((b) => b.classList.toggle('active', b.dataset.pane === pane));
    (dock.querySelector('.dock-session') as HTMLElement).style.display = pane === 'terminal' ? '' : 'none';
    (dock.querySelector('.dock-notices') as HTMLElement).style.display = pane === 'notices' ? '' : 'none';
    const key = dock.dataset.key || '';
    if (pane === 'notices' && key) { noticesUnread.delete(key); renderProjectNotices(key); }
    if (pane === 'terminal') refitActive();
}

// --- Where the dock goes -------------------------------------------------------

function applyDockPlace(): void {
    document.documentElement.dataset.dock = dockPlace;
    const size = dockSizes();
    document.documentElement.style.setProperty('--dock-w', `${size.right}px`);
    document.documentElement.style.setProperty('--dock-h', `${size.bottom}px`);
    document.querySelectorAll<HTMLElement>('.dock-place .icon-btn').forEach((b) => b.classList.toggle('active', b.dataset.place === dockPlace));
    popout?.document.querySelectorAll<HTMLElement>('.dock-place .icon-btn').forEach((b) => b.classList.toggle('active', b.dataset.place === dockPlace));
}

function dockSizes(): { right: number; bottom: number } {
    let saved: any = {};
    try { saved = JSON.parse(localStorage.getItem('zeltro-dock-size') || '{}'); } catch { /* none */ }
    return { right: Number(saved.right) || 560, bottom: Number(saved.bottom) || 360 };
}

function setDockPlace(place: DockPlace): void {
    if (place === dockPlace) { if (place === 'popout') popout?.focus(); return; }
    const was = dockPlace;
    dockPlace = place;
    try { localStorage.setItem('zeltro-dock-place', place); } catch { /* storage unavailable */ }
    if (was === 'popout') closePopout();
    applyDockPlace();
    if (place === 'popout' && !openPopout()) { dockPlace = was === 'popout' ? 'right' : was; applyDockPlace(); return; }
    track('dock_place', { place });
    refitActive();
}

function refitActive(): void {
    requestAnimationFrame(() => {
        const active = terminalSessions.get(activeTerminalId);
        if (active) fitTerminal(active);
    });
}

// The edge between the app and the dock: drag to size the dock. One size for
// the right and one for the bottom, kept between runs.
function wireDockSplitter(splitter: HTMLElement): void {
    splitter.addEventListener('pointerdown', (e: PointerEvent) => {
        if (dockPlace === 'popout') return;
        e.preventDefault();
        const body = splitter.parentElement as HTMLElement;
        const box = body.getBoundingClientRect();
        splitter.setPointerCapture(e.pointerId);
        document.documentElement.classList.add('dock-resizing');
        const move = (ev: PointerEvent) => {
            const sizes = dockSizes();
            if (dockPlace === 'right') sizes.right = Math.round(Math.min(box.width - 240, Math.max(320, box.right - ev.clientX)));
            else sizes.bottom = Math.round(Math.min(box.height - 120, Math.max(160, box.bottom - ev.clientY)));
            try { localStorage.setItem('zeltro-dock-size', JSON.stringify(sizes)); } catch { /* storage unavailable */ }
            applyDockPlace();
        };
        const up = () => {
            splitter.removeEventListener('pointermove', move);
            splitter.removeEventListener('pointerup', up);
            document.documentElement.classList.remove('dock-resizing');
            refitActive();
        };
        splitter.addEventListener('pointermove', move);
        splitter.addEventListener('pointerup', up);
    });
}

// --- The dock in its own window ------------------------------------------------
//
// A window opened from this page (same process, same origin), into which the
// showing tab's dock is moved; switching tabs swaps the dock in it. The
// terminal is told it moved (xterm takes a second open() as that). The window
// gets this page's styles and theme, and its functions: the dock's buttons
// call them by name, and inline handlers look in their own window.
let popout: Window | null = null;
/** The tab whose dock is in the window. */
let popoutTabKey = '';
let closingPopout = false;

function openPopout(): boolean {
    const size = dockSizes();
    const w = window.open('', 'zeltro-dock', `width=${Math.max(480, size.right)},height=900`);
    if (!w) return false;
    popout = w;
    const doc = w.document;
    doc.open();
    doc.write('<!doctype html><html><head><meta charset="utf-8"><title>Zeltro</title></head><body class="popout-body"><div id="popout-root"></div><div id="popout-empty" class="popout-empty"></div></body></html>');
    doc.close();
    for (const el of document.querySelectorAll('link[rel="stylesheet"], style')) {
        const copy = doc.importNode(el, true) as HTMLElement;
        if (copy instanceof HTMLLinkElement) copy.href = (el as HTMLLinkElement).href;
        doc.head.appendChild(copy);
    }
    mirrorTheme();
    for (const k of Object.keys(window)) {
        const v = (window as any)[k];
        if (typeof v === 'function' && !(k in w)) { try { (w as any)[k] = v; } catch { /* read-only */ } }
    }
    try { require('electron').webFrame && w.document.documentElement.style.setProperty('zoom', String(uiZoom)); } catch { /* zoom stays */ }
    w.addEventListener('pagehide', () => {
        if (closingPopout) return;
        // Closed by its own ×: the dock comes back to where it was before.
        popoutBack();
        popout = null;
        dockPlace = 'right';
        try { localStorage.setItem('zeltro-dock-place', 'right'); } catch { /* storage unavailable */ }
        applyDockPlace();
        refitActive();
    });
    w.addEventListener('resize', () => refitActive());
    popoutShow(activeTabKey);
    return true;
}

function closePopout(): void {
    popoutBack();
    if (popout) { closingPopout = true; try { popout.close(); } catch { /* gone */ } closingPopout = false; }
    popout = null;
}

// The dock in the window goes back into its tab.
function popoutBack(): void {
    const tab = projectTabs.get(popoutTabKey);
    popoutTabKey = '';
    if (!tab) return;
    tab.view.querySelector('.tab-body')!.insertBefore(tab.dock, tab.view.querySelector('.popout-note'));
    reopenTerminalIn(tab);
}

function emptyPopout(): void {
    popoutBack();
    paintPopoutEmpty();
}

function paintPopoutEmpty(): void {
    const empty = popout?.document.getElementById('popout-empty');
    if (empty) {
        empty.textContent = popoutTabKey ? '' : tr('panel.dock.popoutEmpty');
        empty.style.display = popoutTabKey ? 'none' : '';
    }
}

// The window shows the given tab's dock (Home: a line saying to open one).
function popoutShow(key: string): void {
    if (!popout) return;
    if (popoutTabKey === key) return;
    popoutBack();
    const tab = projectTabs.get(key);
    if (tab) {
        popout.document.getElementById('popout-root')!.appendChild(tab.dock);
        popoutTabKey = key;
        popout.document.title = `${withMetadata(findProject(tab.hostId, tab.project) || { name: tab.project } as Project).display_name || tab.project} · Zeltro`;
        reopenTerminalIn(tab);
    } else {
        popout.document.title = 'Zeltro';
    }
    paintPopoutEmpty();
    applyDockPlace();
}

// xterm stays bound to the window it was opened in until open() is called
// again after a move, which it takes as "you moved".
function reopenTerminalIn(tab: ProjectTab): void {
    const session = sessionForProject(tab.hostId, tab.project);
    if (!session) return;
    try { session.term.open(session.pane); } catch { /* disposed */ }
    refitActive();
}

// The theme lives on <html> and <body> here; the window follows it.
function mirrorTheme(): void {
    if (!popout) return;
    const src = document.documentElement, dst = popout.document.documentElement;
    for (const a of [...dst.attributes]) if (a.name !== 'lang') dst.removeAttribute(a.name);
    for (const a of [...src.attributes]) dst.setAttribute(a.name, a.value);
    popout.document.body.className = `${document.body.className} popout-body`;
}

new MutationObserver(() => mirrorTheme()).observe(document.documentElement, { attributes: true });
document.addEventListener('DOMContentLoaded', () =>
    new MutationObserver(() => mirrorTheme()).observe(document.body, { attributes: true, attributeFilter: ['class'] }));

/** Every match in this window and in the dock's own window. */
function inAllWindows<T extends Element = Element>(selector: string): T[] {
    const here = [...document.querySelectorAll<T>(selector)];
    return popout ? here.concat([...popout.document.querySelectorAll<T>(selector)]) : here;
}
window.addEventListener('beforeunload', () => { if (popout) { closingPopout = true; popout.close(); } });

// "Working": the agent's screen is changing. Agents redraw while they think
// (Claude Code's spinner) and go still when they wait for the person, so
// recent output is a sign that holds for every agent, with or without hooks.
const WORKING_QUIET_MS = 2500;
setInterval(() => {
    for (const session of terminalSessions.values()) {
        const working = !session.exited && !!session.lastOutputAt && Date.now() - session.lastOutputAt < WORKING_QUIET_MS;
        const was = session.view.classList.contains('agent-busy');
        session.view.classList.toggle('agent-busy', working);
        // The dock may be in its own window, outside the view.
        dockOfView(session.view)?.classList.toggle('agent-busy', working);
        if (was !== working) document.querySelector(`.app-tab[data-key="${CSS.escape(projectKey(session.hostId, session.project))}"]`)
            ?.classList.toggle('busy', working);
    }
}, 500);


// Where a session's preview points: the address the project's own link opens.
// null: the project has no web side at all (a folder project), so no preview.
// '': it has one, but not right now (stopped, or its status isn't in yet).
function previewUrlFor(hostId: string, name: string): string | null {
    const project = projects.find((p) => ((p as any).hostId || 'local') === hostId && p.name === name);
    if (!project) return '';
    if (isFolder(project)) return null;
    if (project.status === 'stopped') return '';
    if (hostId === 'local') return project.localUrl || (project.portMapped ? project.lanUrl : '') || '';
    if (hostId === WSL_HOST) return project.port ? `http://localhost:${project.port}` : '';
    const profile = sshProfiles.find((p) => p.id === hostId);
    return profile && project.port ? `http://${profile.host}:${project.port}` : '';
}

function previewMessage(session: ViewHost, text: string): void {
    const message = session.view.querySelector('.preview-message') as HTMLElement | null;
    if (!message) return;
    message.textContent = text;
    message.classList.toggle('shown', text !== '');
}

// Puts the page up once there is one to show, and takes it down when the
// preview is hidden: each page is a whole Chromium renderer, so a hidden one
// would be memory spent on nothing. A page already up is left to navigate on
// its own, so a status poll never reloads what someone is looking at.
function syncSessionPreview(session: ViewHost): void {
    const url = previewUrlFor(session.hostId, session.project);
    session.view.classList.toggle('no-preview', url === null);
    const page = session.view.querySelector('webview');
    if (url === null) {
        page?.remove();
        session.view.classList.remove('preview-loading');
        return;
    }
    if (page) return;
    if (!url) {
        previewMessage(session, tr('panel.preview.notRunning'));
        return;
    }
    showPreviewPage(session, url);
}

function showPreviewPage(session: ViewHost, url: string): void {
    const body = session.view.querySelector('.preview-body');
    const address = session.view.querySelector('.preview-address') as HTMLInputElement | null;
    if (!body || !address) return;
    session.view.querySelector('webview')?.remove();
    // A page taken down mid-load never says it stopped.
    session.view.classList.remove('preview-loading');

    const page = document.createElement('webview') as any;
    page.className = 'preview-page';
    page.dataset.testid = `preview-page-${session.project}`;
    // Its own cookie jar, kept between runs, so logging in to the app once
    // lasts, and nothing it stores mixes with Zeltro's own.
    page.setAttribute('partition', 'persist:zeltro-preview');
    page.setAttribute('src', url);
    address.value = url;
    previewMessage(session, '');

    const back = session.view.querySelector('.preview-back') as HTMLButtonElement;
    const forward = session.view.querySelector('.preview-forward') as HTMLButtonElement;
    const navigated = () => {
        address.value = page.getURL();
        back.disabled = !page.canGoBack();
        forward.disabled = !page.canGoForward();
    };
    page.addEventListener('did-navigate', navigated);
    page.addEventListener('did-navigate-in-page', navigated);
    // A dev server that is still starting answers through nginx with 502/503/504
    // for a while (a cloned Lovable app: about 20 s after the clone said it was
    // done, Oct 2026). Say it is starting and try again, rather than leaving an
    // error page up; a real error still shows once a minute has gone by.
    let startingTries = 0;
    page.addEventListener('did-navigate', (e: any) => {
        if ([502, 503, 504].includes(e.httpResponseCode) && startingTries < 20) {
            startingTries++;
            previewMessage(session, tr('panel.preview.starting'));
            setTimeout(() => { if (page.isConnected) page.reload(); }, 3000);
        } else {
            if (startingTries) previewMessage(session, '');
            startingTries = 0;
        }
    });
    page.addEventListener('did-start-loading', () => {
        previewMessage(session, '');
        session.view.classList.add('preview-loading');
    });
    // The spinner stops once the page is up. A page can go on "loading" for
    // good, waiting on a font or a dev server's client it can't reach, and the
    // reload button spun on and on over a page that was there (Oct 2026).
    const loaded = () => session.view.classList.remove('preview-loading');
    page.addEventListener('dom-ready', loaded);
    page.addEventListener('did-stop-loading', loaded);
    // -3 is a load cut short by another one, not a failure.
    page.addEventListener('did-fail-load', (e: any) => {
        if (!e.isMainFrame || e.errorCode === -3) return;
        previewMessage(session, tr('panel.preview.failed', { url: e.validatedURL || url }));
    });
    body.appendChild(page);
}

function previewPage(project: string): any {
    return tabForName(project)?.view.querySelector('webview') || null;
}

function previewBack(project: string): void { previewPage(project)?.goBack(); }
function previewForward(project: string): void { previewPage(project)?.goForward(); }

// With no page up yet, Reload asks for fresh status: the project may have
// been started since.
// The agent changed the app: show the change. A page already open is reloaded
// where it is (so a page deep in the app stays put); with none, the project's
// own address is loaded, now that it may be running. `path` goes to a page of
// the app instead, as `zeltro gui preview --path /admin` asks.
function refreshSessionPreview(session: ViewHost | undefined, path = ''): void {
    if (!session) return;
    const page = session.view.querySelector('webview') as any;
    const base = previewUrlFor(session.hostId, session.project);
    if (path && base) {
        showPreviewPage(session, `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`);
    } else if (page) {
        previewMessage(session, '');
        reloadPreviewPage(page);
    } else {
        syncSessionPreview(session);
    }
}

// Through main, which knows a page that answered a form POST: Electron won't
// reload one, so it is loaded again instead.
function reloadPreviewPage(page: any): void {
    void ipcRenderer.invoke('preview-reload', page.getWebContentsId()).catch(() => page.reload());
}

function previewReload(project: string): void {
    const session = tabForName(project);
    if (!session) return;
    const page = session.view.querySelector('webview') as any;
    if (page) {
        previewMessage(session, '');
        reloadPreviewPage(page);
    } else {
        syncSessionPreview(session);
        void loadProjects();
    }
}

// Typed into the address box: http(s) only, and a bare host:port is taken as http.
function previewGo(project: string, typed: string): void {
    const session = tabForName(project);
    let url = typed.trim();
    if (!session || !url) return;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
    if (!/^https?:\/\//i.test(url)) return;
    const page = session.view.querySelector('webview') as any;
    // A failed load is shown by did-fail-load; the promise's rejection is the
    // same news, and uncaught it went to Bugsink as a crash (Oct 2026).
    if (page) page.loadURL(url).catch(() => { /* shown in the preview */ });
    else showPreviewPage(session, url);
}

// "Chat about element": the page freezes, and the next left-click picks what
// was clicked and outlines it. The pick becomes a note in the message box
// (what it is, what it says, where it is) with a screenshot of it attached, and
// the person writes what to change underneath. Pressed again while frozen, the
// button cancels. See element-picker.ts for what a click can land on: content,
// cards and named sections, never the layout divs around them.
async function previewPick(project: string): Promise<void> {
    const session = tabForName(project);
    const page = session?.view.querySelector('webview') as any;
    const button = session?.view.querySelector('.preview-pick') as HTMLButtonElement | null;
    if (!session || !page || !button) return;
    const contentsId = page.getWebContentsId();
    if (button.getAttribute('aria-pressed') === 'true') {
        await ipcRenderer.invoke('preview-pick-cancel', contentsId);
        return;
    }

    button.setAttribute('aria-pressed', 'true');
    session.view.classList.add('preview-picking');
    page.focus();
    let pick: any = null;
    try {
        pick = await ipcRenderer.invoke('preview-pick', contentsId, { hint: tr('panel.preview.pickHint') });
    } finally {
        button.setAttribute('aria-pressed', 'false');
        session.view.classList.remove('preview-picking');
    }
    if (!pick) return;
    track('preview_pick', {});

    // Best effort: the note is useful without it.
    let screenshot = '';
    const file = await pickScreenshot(page, pick).catch(() => '');
    if (file) {
        const result = await ipcRenderer.invoke('attach-files', session.hostId, session.project, [file]).catch(() => null);
        if (result?.ok) screenshot = result.attached[0] || '';
        try { require('fs').unlinkSync(file); } catch { /* temp file */ }
    }

    // The note goes in the message box, which needs the AI's session.
    if (!sessionForProject(session.hostId, session.project)) await modifyWithAI(session.project);
    const box = sq<HTMLTextAreaElement>(session, '.tile-compose-input');
    if (!box) return;
    if (composeLayout.collapsed) setComposeCollapsed(false);
    const lead = box.value.trim() ? `${box.value.replace(/\s*$/, '')}\n\n` : '';
    box.value = `${lead}${describePick(pick, tr, screenshot)}\n\n`;
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
    box.scrollTop = box.scrollHeight;
}

// The picked element as the page shows it, a few pixels around it, cut to
// what is on screen. Written to a temp file for attach-files to put in the
// project. The page's rectangle is in CSS pixels; the capture wants device-
// independent ones, which differ by the preview's own zoom.
async function pickScreenshot(page: any, pick: any): Promise<string> {
    // A moment for the frozen-page note to go and the outline to be drawn.
    await new Promise((r) => setTimeout(r, 120));
    const zoom = page.getZoomFactor?.() || 1;
    const pad = 6;
    const left = Math.max(0, pick.rect.x - pad);
    const top = Math.max(0, pick.rect.y - pad);
    const right = Math.min(pick.viewport.width, pick.rect.x + pick.rect.width + pad);
    const bottom = Math.min(pick.viewport.height, pick.rect.y + pick.rect.height + pad);
    if (right - left < 4 || bottom - top < 4) return '';
    const image = await page.capturePage({
        x: Math.round(left * zoom), y: Math.round(top * zoom),
        width: Math.round((right - left) * zoom), height: Math.round((bottom - top) * zoom)
    });
    if (!image || image.isEmpty()) return '';
    const file = require('path').join(require('os').tmpdir(), `pick-${Date.now()}.png`);
    require('fs').writeFileSync(file, image.toPNG());
    return file;
}

// The agent looks at its own work: `zeltro gui screenshot [--path /page]`.
// The page has to be drawn to be captured. A session on screen turns to its
// App tab, so the person sees what the agent is looking at; one behind another
// project is laid out off screen for the moment of the capture, so nobody's
// view jumps. The picture goes into the project like an attachment, and the
// agent gets its path to open.
async function screenshotForAgent(session: TerminalSession | undefined, path: string): Promise<{ file?: string; url?: string; error?: string }> {
    if (!session || session.exited) return { error: 'No live Zeltro session for this project.' };
    const base = previewUrlFor(session.hostId, session.project);
    if (base === null) return { error: 'This project has no web app to show.' };
    if (!base) return { error: 'The app is not running. Start it (zeltro start) and try again.' };

    const offscreen = !session.view.classList.contains('active');
    if (offscreen) {
        const box = document.getElementById('workspace')?.getBoundingClientRect();
        session.view.style.setProperty('--capture-x', `${box?.left || 0}px`);
        session.view.style.setProperty('--capture-y', `${box?.top || 0}px`);
        session.view.style.setProperty('--capture-w', `${box?.width || 1200}px`);
        session.view.style.setProperty('--capture-h', `${box?.height || 800}px`);
        session.view.classList.add('capturing');
    }
    try {
        let page = session.view.querySelector('webview') as any;
        const wanted = path ? `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}` : '';
        if (!page || wanted) {
            if (wanted) showPreviewPage(session, wanted); else syncSessionPreview(session);
            page = session.view.querySelector('webview') as any;
            if (!page) return { error: 'The preview could not be opened.' };
            await new Promise<void>((resolve) => {
                const done = () => { page.removeEventListener('did-stop-loading', done); resolve(); };
                page.addEventListener('did-stop-loading', done);
                setTimeout(done, 20000);
            });
        }
        // A moment for the page to paint after loading or being shown.
        await new Promise((r) => setTimeout(r, 600));
        // Bounded: a page that is never drawn never answers.
        const image = await Promise.race([page.capturePage(), new Promise<null>((r) => setTimeout(() => r(null), 10000))]);
        if (!image || image.isEmpty()) return { error: 'The preview came back empty. Is the page still loading?' };
        const tmp = require('path').join(require('os').tmpdir(), `screenshot-${Date.now()}.png`);
        require('fs').writeFileSync(tmp, image.toPNG());
        try {
            const result = await ipcRenderer.invoke('attach-files', session.hostId, session.project, [tmp]);
            if (!result?.ok || !result.attached?.[0]) return { error: result?.error || 'The screenshot could not be saved in the project.' };
            return { file: result.attached[0], url: page.getURL?.() || '' };
        } finally {
            require('fs').rmSync(tmp, { force: true });
        }
    } finally {
        if (offscreen) session.view.classList.remove('capturing');
    }
}

function previewOpenExternal(project: string): void {
    const session = tabForName(project);
    const page = session?.view.querySelector('webview') as any;
    const url = page?.getURL() || (session?.view.querySelector('.preview-address') as HTMLInputElement | null)?.value || '';
    if (/^https?:\/\//i.test(url)) openUrl(url);
}

// Terminal text size.
//
// On top of the interface size, for the terminal alone: A−/A+ on a session's
// bar, Ctrl+scroll over the terminal, or Appearance. Ctrl+=/− are the
// interface size's.
const TERMINAL_FONT_KEY = 'zeltro-gui-terminal-font';
const TERMINAL_FONT_MIN = 9;
const TERMINAL_FONT_MAX = 28;
const TERMINAL_FONT_DEFAULT = 13;

let terminalFontSize = TERMINAL_FONT_DEFAULT;

function loadTerminalFontSize(): void {
    try {
        const n = Number(localStorage.getItem(TERMINAL_FONT_KEY));
        // Clamp rather than trust: a hand-edited 200 would leave one character
        // per line with no obvious way back.
        if (n >= TERMINAL_FONT_MIN && n <= TERMINAL_FONT_MAX) terminalFontSize = Math.round(n);
    } catch {
        // Storage unavailable; the default is fine.
    }
    renderFontSizeControls();
}

function setTerminalFontSize(value: number | string): void {
    const n = Math.round(Number(value));
    if (!(n >= TERMINAL_FONT_MIN && n <= TERMINAL_FONT_MAX)) return;
    terminalFontSize = n;
    try { localStorage.setItem(TERMINAL_FONT_KEY, String(n)); } catch { /* not persisted */ }

    // Every session, not just the visible one: switching to another project
    // should not reveal a terminal still at the old size.
    for (const session of terminalSessions.values()) {
        try { session.term.options.fontSize = n; } catch { /* disposed */ }
    }
    const active = terminalSessions.get(activeTerminalId);
    if (active) fitTerminal(active);
    renderFontSizeControls();
}

function nudgeTerminalFontSize(delta: number): void {
    setTerminalFontSize(Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, terminalFontSize + delta)));
}

function renderFontSizeControls(): void {
    inAllWindows('.font-size-readout').forEach((el) => {
        el.textContent = `${terminalFontSize}px`;
    });
    const slider = document.getElementById('terminal-font-size') as HTMLInputElement | null;
    if (slider) slider.value = String(terminalFontSize);
}

// ---------------------------------------------------------------------------
// ICONS
//
// Buttons are icons now, with the words moved to title and aria-label. The
// project list is a narrow column, and a row of spelled-out buttons wrapped to
// three lines per project there.
//
// Inline SVG rather than emoji: emoji render differently on every platform,
// and Linux often has no colour emoji font at all, so ⏹ and 🗑️ came out as
// boxes. These draw in currentColor, so every theme colours them for free.
// ---------------------------------------------------------------------------
const ICON_PATHS: Record<string, string> = {
    folder: '<path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
    'play-all': '<path d="M3 5.5v13l8-6.5z"/><path d="M12 5.5v13l8-6.5z"/>',
    'stop-all': '<circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
    sparkles: '<path d="M11 3l1.8 4.9L17.7 9.7l-4.9 1.8L11 16.4 9.2 11.5 4.3 9.7l4.9-1.8z"/><path d="M18.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
    edit: '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7.5 18.5 3 20l1.5-4.5z"/><path d="M14.5 5.5l3 3"/>',
    archive: '<rect x="3" y="4" width="18" height="4.5" rx="1"/><path d="M5 8.5V19a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8.5"/><path d="M10 12.5h4"/>',
    unarchive: '<rect x="3" y="4" width="18" height="4.5" rx="1"/><path d="M5 8.5V19a1 1 0 0 0 1 1h3"/><path d="M19 8.5V19a1 1 0 0 1-1 1h-3"/><path d="M9 15l3-3 3 3"/><path d="M12 12v8"/>',
    trash: '<path d="M4 6.5h16"/><path d="M18 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V6.5"/><path d="M9 6.5V4.5A1 1 0 0 1 10 3.5h4a1 1 0 0 1 1 1v2"/><path d="M10 11v6M14 11v6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    clone: '<path d="M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5V15"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M12 15V4"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21.2l7.8-7.8 1-1.1a5.5 5.5 0 0 0 0-7.8z"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 3.5 9A14 14 0 0 1 12 21a14 14 0 0 1-3.5-9A14 14 0 0 1 12 3z"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    terminal: '<path d="m4.5 17 6-5-6-5"/><path d="M12.5 19h7"/>',
    send: '<path d="M21 3 3 10.5l7 3 3 7z"/><path d="M21 3 10 13.5"/>',
    server: '<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>',
    back: '<path d="M15 18l-6-6 6-6"/>',
    forward: '<path d="M9 18l6-6-6-6"/>',
    reload: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    pick: '<path d="M5 3.5l6.5 16 2.3-6.7 6.7-2.3z"/><path d="M14 14l5 5"/>',
    external: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    home: '<path d="M3.5 11 12 4l8.5 7"/><path d="M5.5 9.5V20h13V9.5"/><path d="M10 20v-5.5h4V20"/>',
    // Where the dock goes, drawn as Chrome's developer tools draw it: a
    // window with the docked part filled in.
    'dock-right': '<rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M14.5 4v16" /><path d="M16.5 7.5h2.5M16.5 10.5h2.5" />',
    'dock-bottom': '<rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M3 13.5h18" /><path d="M6 16.5h6" />',
    'dock-popout': '<rect x="3" y="7" width="13" height="13" rx="1.5"/><path d="M9 4h11v11" /><path d="M20 4l-7 7" />'
};

function icon(name: string): string {
    const paths = ICON_PATHS[name];
    if (!paths) return '';
    return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

// Static markup names its icon with data-icon and gets it filled in here, so
// index.html does not carry a copy of every path.
function hydrateIcons(root: ParentNode = document): void {
    root.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
        if (el.querySelector('svg.icon')) return;
        el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon || ''));
    });
}

// ---------------------------------------------------------------------------
// PROJECT FILTERING AND SORTING
//
// State lives here rather than being read from the DOM at render time, so the
// controls and the grid cannot disagree. Persisted, because a filter you have
// to reapply on every launch is worse than no filter.
// ---------------------------------------------------------------------------
type RunFilter = 'all' | 'running' | 'stopped' | 'disabled';
type SortKey = 'name' | 'newest' | 'last-on';

const FILTER_STORAGE_KEY = 'zeltro-gui-filters';

let runFilter: RunFilter = 'all';
let sortKey: SortKey = 'name';
let emojiFilter: Set<string> = new Set();
// '' means every host. Persisted like the others, but validated against the
// CURRENT host list on load — a filter naming a host whose profile was deleted
// would hide every project with no visible reason.
let hostFilter = '';
// What's typed in the sidebar's search box. Not persisted: a search left over
// from last time would hide projects at launch with no obvious reason.
let projectSearch = '';

function loadFilterState(): void {
    try {
        const raw = localStorage.getItem(FILTER_STORAGE_KEY);
        if (!raw) return;
        const v = JSON.parse(raw);
        if (['all', 'running', 'stopped', 'disabled'].includes(v.runFilter)) runFilter = v.runFilter;
        if (['name', 'newest', 'last-on'].includes(v.sortKey)) sortKey = v.sortKey;
        if (Array.isArray(v.emoji)) emojiFilter = new Set(v.emoji);
        if (typeof v.hostFilter === 'string') hostFilter = v.hostFilter;
    } catch { /* corrupt or unavailable; defaults are fine */ }
}

function saveFilterState(): void {
    try {
        localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({
            runFilter, sortKey, emoji: [...emojiFilter], hostFilter
        }));
    } catch { /* private mode */ }
}

// Parked, not deleted.
//
// ONLY the exact string "disabled" disables. Missing, empty, or anything
// unrecognised means enabled — the CLI asked for that rule explicitly and it is
// the safe direction: a project must never become unusable because a metadata
// read returned something unexpected. Every project predating the feature has
// no `status` key at all.
function isDisabled(p: Project): boolean {
    return (withMetadata(p) as any).status_meta === 'disabled';
}

// A disabled project's container does not exist, so docker sees it exactly as
// it sees a stopped one. The metadata is the only thing that tells them apart,
// which is why "stopped" has to exclude disabled explicitly rather than just
// meaning "not running".
function isStopped(p: Project): boolean {
    // A folder project has nothing to start: it's neither running nor stopped.
    return !isFolder(p) && !p.dockerRunning && !isDisabled(p);
}

// The emoji shown on a tile, resolved the same way renderProjects does it —
// otherwise the filter counts a different emoji than the user can see.
function projectEmoji(p: Project): string {
    const m = withMetadata(p);
    return m.emoji || (m.type === 'laravel' ? '🎯' : m.type === 'wordpress' ? '📝' : '🐘');
}

function visibleProjects(): Project[] {
    let list = projects.slice();

    // A project with an AI session is never filtered out. Its row is the only
    // way to bring the session up, so hiding it would look like the filter had
    // killed the agent.
    const pinned = (p: Project) => !!sessionForProject((p as any).hostId || 'local', p.name);

    // Host first: it narrows the set every other filter then works within, and
    // the counts shown beside them should describe what is actually reachable
    // through them.
    if (hostFilter) list = list.filter((p) => ((p as any).hostId || 'local') === hostFilter);

    if (runFilter === 'disabled') {
        // The only view that shows them, and therefore the only route back to a
        // parked project. Nothing else may filter this list further.
        list = list.filter(isDisabled);
    } else {
        // Disabled projects are hidden from every other view, including "All" —
        // that is what parking means.
        list = list.filter(p => !isDisabled(p) || pinned(p));

        if (runFilter === 'running') list = list.filter(p => p.dockerRunning || pinned(p));
        else if (runFilter === 'stopped') list = list.filter(p => isStopped(p) || pinned(p));

        if (emojiFilter.size) list = list.filter(p => emojiFilter.has(projectEmoji(p)) || pinned(p));
    }

    // The search narrows everything, sessions included: the words are right
    // there in the box, so nothing looks lost. Every word must match.
    const words = projectSearch.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
        list = list.filter((p) => {
            const hay = `${withMetadata(p).display_name || ''} ${p.name}`.toLowerCase();
            return words.every((w) => hay.includes(w));
        });
    }

    const nameOf = (p: Project) => (withMetadata(p).display_name || p.name).toLowerCase();
    list.sort((a, b) => {
        if (sortKey === 'name') return nameOf(a).localeCompare(nameOf(b));
        // `newest` and `last-on` both fall back to name when the underlying
        // value is missing, so the order stays stable and predictable rather
        // than arbitrary. last_on is not written by the CLI yet.
        // Read THROUGH withMetadata. last_on lives in the compose file's
        // x-metadata and is merged in at render time, so the raw project
        // objects never carry it — sorting on them silently compared undefined
        // to undefined and left the order untouched.
        const key = sortKey === 'newest' ? 'created_at' : 'last_on';
        const av = (withMetadata(a) as any)[key] || '';
        const bv = (withMetadata(b) as any)[key] || '';
        if (av && bv) return bv.localeCompare(av);
        if (av) return -1;
        if (bv) return 1;
        return nameOf(a).localeCompare(nameOf(b));
    });
    return list;
}

function renderFilterBar(): void {
    const host = document.getElementById('project-filters');
    if (!host) return;

    // Counts exclude disabled projects AND respect the host filter, so every
    // number describes what its own control would actually show. A chip saying
    // 3 that yields 2 tiles is worse than no chip, and that is exactly what a
    // host-wide count beside a host-filtered grid would be.
    const active = projects.filter(p => !isDisabled(p)
        && (!hostFilter || ((p as any).hostId || 'local') === hostFilter));
    const counts = new Map<string, number>();
    for (const p of active) {
        const e = projectEmoji(p);
        counts.set(e, (counts.get(e) || 0) + 1);
    }
    const emojiButtons = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([e, n]) => `<button class="emoji-chip${emojiFilter.has(e) ? ' active' : ''}"
              data-testid="emoji-filter-${e}" onclick="toggleEmojiFilter('${e}')"
              title="${tr('dash.filters.projectCount', { count: n })}">${e}<span class="emoji-count">${n}</span></button>`)
        .join('');

    // A persisted filter naming a host whose profile has since been removed
    // would hide everything with nothing on screen explaining why. Drop it.
    if (hostFilter && !dashboardHosts.some((h) => h.id === hostFilter)) hostFilter = '';

    // Only offered with more than one host: filtering by the only host there is
    // would be a control that can never change anything.
    const hostSelect = dashboardHosts.length > 1
        ? `<select data-testid="filter-host" onchange="setHostFilter(this.value)">
               <option value=""${hostFilter === '' ? ' selected' : ''}>${tr('dash.filters.allHosts', { count: dashboardHosts.length })}</option>
               ${dashboardHosts.map((h) => {
                   const n = projects.filter((p) => ((p as any).hostId || 'local') === h.id
                       && !isDisabled(p)).length;
                   return `<option value="${escapeHtml(h.id)}"${hostFilter === h.id ? ' selected' : ''}>${escapeHtml(h.label)} (${n})</option>`;
               }).join('')}
           </select>`
        : '';

    const running = active.filter(p => p.dockerRunning).length;
    const stopped = active.length - running;
    const disabled = projects.length - active.length;

    // The Disabled option is ALWAYS offered, even at zero. It is the only route
    // back to a parked project, so hiding it when the count is zero would mean
    // disabling the last visible project made it unreachable — the count is
    // read from the same render that just hid it.
    host.innerHTML = `
        <div class="filter-group">
            ${hostSelect}
            <select data-testid="filter-run" onchange="setRunFilter(this.value)">
                <option value="all"${runFilter === 'all' ? ' selected' : ''}>${tr('dash.filters.all', { count: active.length })}</option>
                <option value="running"${runFilter === 'running' ? ' selected' : ''}>${tr('dash.filters.running', { count: running })}</option>
                <option value="stopped"${runFilter === 'stopped' ? ' selected' : ''}>${tr('dash.filters.stopped', { count: stopped })}</option>
                <option value="disabled"${runFilter === 'disabled' ? ' selected' : ''}>${tr('dash.filters.disabled', { count: disabled })}</option>
            </select>
            <select data-testid="filter-sort" onchange="setSortKey(this.value)">
                <option value="name"${sortKey === 'name' ? ' selected' : ''}>${tr('dash.filters.sortName')}</option>
                <option value="newest"${sortKey === 'newest' ? ' selected' : ''}>${tr('dash.filters.sortNewest')}</option>
                <option value="last-on"${sortKey === 'last-on' ? ' selected' : ''}>${tr('dash.filters.sortLastOn')}</option>
            </select>
        </div>
        <div class="emoji-filters" data-testid="emoji-filters">${emojiButtons}</div>
        ${emojiFilter.size ? `<button class="btn btn-secondary btn-small" data-testid="clear-emoji-filter" onclick="clearEmojiFilter()">${tr('dash.filters.clearEmoji')}</button>` : ''}
    `;
}

function resetFilters(): void {
    runFilter = 'all'; sortKey = 'name'; emojiFilter.clear(); hostFilter = '';
    projectSearch = '';
    const box = document.getElementById('project-search') as HTMLInputElement | null;
    if (box) box.value = '';
    saveFilterState(); renderProjects(); renderFilterBar();
}

function setProjectSearch(v: string): void {
    projectSearch = v;
    renderProjects();
}

// Esc clears the search; Enter opens the first project it found.
function projectSearchKey(e: KeyboardEvent): void {
    const box = e.target as HTMLInputElement;
    if (e.key === 'Escape' && box.value) {
        e.preventDefault();
        box.value = '';
        setProjectSearch('');
    } else if (e.key === 'Enter') {
        const first = visibleProjects()[0];
        if (first) { e.preventDefault(); void openProject(keyOf(first)); }
    }
}

function setHostFilter(v: string): void {
    hostFilter = dashboardHosts.some((h) => h.id === v) ? v : '';
    saveFilterState(); renderProjects(); renderFilterBar();
}

function setRunFilter(v: string): void {
    // Keep this list in step with RunFilter. It silently fell back to 'all'
    // for 'disabled', so selecting the Disabled filter showed everything except
    // the disabled projects it was meant to reveal — the one view that must
    // work, because it is the only route back to a parked project.
    runFilter = (['all', 'running', 'stopped', 'disabled'].includes(v) ? v : 'all') as RunFilter;
    saveFilterState(); renderProjects(); renderFilterBar();
}

function setSortKey(v: string): void {
    sortKey = (['name', 'newest', 'last-on'].includes(v) ? v : 'name') as SortKey;
    saveFilterState(); renderProjects(); renderFilterBar();
}

function toggleEmojiFilter(e: string): void {
    emojiFilter.has(e) ? emojiFilter.delete(e) : emojiFilter.add(e);
    saveFilterState(); renderProjects(); renderFilterBar();
}

function clearEmojiFilter(): void {
    emojiFilter.clear();
    saveFilterState(); renderProjects(); renderFilterBar();
}

// The addresses a project can be reached at FROM THIS MACHINE.
//
// A remote project's own URLs are useless here and were the thing I got wrong
// first time: `local_url` is http://<name>, resolved through the REMOTE host's
// /etc/hosts, and `lan_url` is that host's own view of its network — on EC2 the
// private VPC address, unroutable from anywhere else. Only `external_port` is
// portable: a port is the same number wherever the host is.
//
// So a remote project gets one link, composed from the address configured for
// that host plus its port.
function projectUrls(project: Project): string {
    // A folder project has no address: show where it is instead.
    if (isFolder(project)) {
        const hostId = (project as any).hostId || 'local';
        const where = escapeHtml(shortPath(project.path || '', hostId));
        if (project.missing) {
            return `<div class="url-row folder-missing" data-testid="folder-missing-${escapeHtml(project.name)}">${
                escapeHtml(tr('dash.projects.folderMissing', { path: project.path || '' }))}</div>`;
        }
        const label = `<span class="url-scope">${tr(project.origin === 'added' ? 'dash.projects.folderAdded' : 'dash.projects.folder')}</span>`;
        return hostId === 'local'
            ? `<div class="url-row">${label}<a href="#" class="url-link folder-path" data-testid="folder-path-${escapeHtml(project.name)}"
                   title="${escapeHtml(project.path || '')}"
                   onclick="event.preventDefault(); openProjectFolder('${escapeHtml(keyOf(project))}'); return false;">${where}</a></div>`
            : `<div class="url-row">${label}<span class="folder-path" data-testid="folder-path-${escapeHtml(project.name)}"
                     title="${escapeHtml(project.path || '')}">${where}</span></div>`;
    }
    if (project.status === 'stopped') return '';

    const hostId = (project as any).hostId || 'local';
    const link = (url: string) =>
        `<a href="#" class="url-link" data-testid="url-${escapeHtml(project.name)}"
            onclick="event.preventDefault(); openProjectUrl('${escapeHtml(url)}', '${escapeHtml(hostId)}'); return false;"
            >${escapeHtml(url)}</a>`;

    if (hostId === 'local') {
        // Labelled, because the two are not interchangeable: LOCAL is the
        // container address and only works from this machine, LAN is the route
        // from another. Unlabelled, they look like two equivalent links, and
        // sending a colleague the LOCAL one is how you send a link only you can
        // open.
        // One line each: side by side, the LAN label wrapped onto the end of
        // the LOCAL line and read as belonging to the wrong address.
        return [
            project.localUrl ? `<div class="url-row"><span class="url-scope">${tr('dash.projects.urlLocal')}</span>${link(project.localUrl)}</div>` : '',
            project.portMapped && project.lanUrl
                ? `<div class="url-row"><span class="url-scope">${tr('dash.projects.urlLan')}</span>${link(project.lanUrl)}</div>` : ''
        ].join('');
    }

    // WSL forwards a published port to Windows' own localhost. The distro's
    // address changes on every WSL restart, so it is never the one to use.
    if (hostId === WSL_HOST) return project.port ? link(`http://localhost:${project.port}`) : '';

    const profile = sshProfiles.find((p) => p.id === hostId);
    if (!profile || !project.port) return '';
    return link(`http://${profile.host}:${project.port}`);
}

// Probe before opening, and explain a failure rather than handing the browser a
// dead address.
//
// On click rather than on render: probing every project on every poll is N
// requests per host per tick for something that rarely changes, and a result
// from the last tick can be stale by the time anyone clicks it. Asked at the
// moment it matters, the answer is always current.
// Where a project can be reached from this machine, straight from the CLI.
//
// Never derived from the project name: that only worked while Zeltro wrote
// /etc/hosts, and it no longer does.
async function projectLocalUrl(projectName: string): Promise<string> {
    try {
        const result = await ipcRenderer.invoke('execute-zeltro', 'status',
            [projectName, '--json-output']);
        if (result.code !== 0) return '';
        const found = (JSON.parse(result.stdout).projects || [])
            .find((p: any) => p.name === projectName);
        return found?.local_url || '';
    } catch {
        return '';
    }
}

async function openProjectUrl(url: string, hostId: string): Promise<void> {
    const address = url.replace(/^https?:\/\//, '').replace(/\/$/, '');

    // Short deliberately. A blocked port is the slow failure — a dropped SYN
    // with no RST runs the timeout out in full, and that is the common case for
    // a cloud host. A fast wrong-ish "cannot reach it" beats a frozen window.
    const probe = await ipcRenderer.invoke('check-project-url', address, 2500);

    if (probe.code >= 200 && probe.code < 500) {
        openUrl(url);
        return;
    }

    const label = dashboardHosts.find((h) => h.id === hostId)?.label || hostId;
    // A timeout and a refusal are different facts and point at different fixes,
    // so they get different sentences rather than one vague failure.
    showError(probe.timedOut
        ? tr('dash.projects.urlTimedOut', { url, host: label })
        : tr('dash.projects.urlUnreachable', { url, host: label }));
}

// Home's Add Project, always there at the top left (Shawn, Nov 2026): with no
// projects it's the only thing on Home, and it stays once there are some.
function homeAddProject(): string {
    return `
        <div class="project-card placeholder empty-add">
            <button class="btn btn-add-project btn-add-project-lg" data-testid="home-add-project"
                    onclick="createNewProject()">${tr('page.header.addProject')}</button>
        </div>`;
}

function renderProjects(): void {
    const grid: HTMLElement | null = document.getElementById('projects-grid');
    if (!grid) return;

    // The list is rebuilt wholesale on every poll. That used to be dangerous —
    // terminals lived INSIDE the tiles and had to be lifted out first or
    // innerHTML destroyed a running xterm. They live in the workspace beside
    // the list now, so a rebuild here cannot touch a session.

    if (projects.length === 0) {
        // On a machine that cannot run Zeltro locally and has no hosts yet,
        // "create your first project" points at something that cannot happen —
        // seen for real on the Windows box, where the button leads to a picker
        // with nothing in it. Say what is actually missing.
        const noWhereToRun = platformCaps && !platformCaps.localZeltro && dashboardHosts.length === 0;
        grid.innerHTML = noWhereToRun
            ? `
            <div class="project-card placeholder" data-testid="no-hosts-placeholder">
                <div class="project-icon">🖧</div>
                <h3>${tr('dash.projects.noHostsTitle')}</h3>
                <p>${platformCaps?.wslSupported ? tr('wsl.empty.body') : tr('dash.projects.noHostsBody')}</p>
                ${platformCaps?.wslSupported
                    ? `<button class="btn btn-primary" data-testid="wsl-setup-empty" onclick="showWslSetup('empty')">${tr('wsl.card.setUp')}</button>`
                    : ''}
                <button class="btn ${platformCaps?.wslSupported ? 'btn-secondary' : 'btn-primary'}" onclick="showSettings('hosts')">${tr('dash.projects.addHost')}</button>
            </div>`
            : `
            ${homeAddProject()}`;
        renderWorkspace();
        return;
    }

    // A host that did not answer contributes no rows, which is
    // indistinguishable from a host with no projects. Say which, and why.
    const hostBanner = Object.keys(hostErrors).length > 0 && warnUnreachableHosts()
        ? `<div class="host-errors" data-testid="host-errors">${
            Object.entries(hostErrors).map(([id, err]) => {
                const label = dashboardHosts.find((h) => h.id === id)?.label || id;
                return `<p>${tr('dash.projects.hostDidNotRespond_html', { host: escapeHtml(label), error: escapeHtml(err) })}</p>`;
            }).join('')}</div>`
        : '';

    const shown = visibleProjects();
    if (shown.length === 0) {
        // Distinguish "no projects" from "your filter hid them all" — otherwise
        // a filter looks like data loss.
        grid.innerHTML = `${homeAddProject()}
            <div class="project-card placeholder" data-testid="no-matches">
                <div class="project-icon">🔍</div>
                <h3>${tr('dash.projects.noneMatch')}</h3>
                <p>${tr('dash.projects.hiddenByFilter', { count: projects.length })}</p>
                <button class="btn btn-primary" onclick="resetFilters()">${tr('dash.projects.showAll')}</button>
            </div>
        `;
        renderWorkspace();
        return;
    }

    grid.innerHTML = homeAddProject() + hostBanner + shown.map((parsed: Project) => {
        // Apply cached display metadata here rather than trusting the parsed
        // object — display fields arrive on it directly from status now.
        const project = withMetadata(parsed);
        const projectIcon = projectEmoji(parsed);
        const displayName = project.display_name || project.name;
        const name = escapeHtml(project.name);
        const key = escapeHtml(keyOf(parsed));
        const disabled = isDisabled(parsed);
        const folder = isFolder(parsed);
        const state = projectState(parsed);

        // Which machine, shown only when there is more than one. On a
        // single-host dashboard the badge would be on every card and mean
        // nothing; with several it is the difference between two projects that
        // share a name.
        const pHost = (parsed as any).hostId || 'local';
        const hostBadge = dashboardHosts.length > 1
            ? `<span class="host-badge" data-testid="host-badge-${escapeHtml(pHost)}">${
                escapeHtml(dashboardHosts.find((h) => h.id === pHost)?.label || pHost)}</span>`
            : '';

        const session = sessionForProject(pHost, project.name);
        const open = projectTabs.has(keyOf(parsed));
        const sessionBadge = session
            ? `<span class="row-session ${session.exited ? 'exited' : 'live'}" data-testid="row-session-${name}"
                     title="${session.exited ? tr('dash.projects.sessionFinished') : tr('dash.projects.sessionOpen')}">${icon('terminal')}</span>`
            : '';

        // One labeled button, and it only opens (Shawn, Nov 2026): Start for a
        // stopped project (which opens its tab too), Open for one that's
        // running or has nothing to run. The controls are in the tab. A
        // parked project is enabled first; a folder that's gone can only be
        // forgotten.
        const button = folder && parsed.missing
            ? `<button class="btn btn-secondary btn-small card-open" data-testid="open-${name}" onclick="removeFolderProject('${name}')">${tr('dash.projects.forgetFolder')}</button>`
            : disabled
            ? `<button class="btn btn-secondary btn-small card-open" data-testid="enable-${name}" onclick="enableProject('${name}')">${icon('unarchive')}<span>${tr('dash.projects.actEnable')}</span></button>`
            : !folder && project.status === 'stopped'
            ? `<button class="btn btn-success btn-small card-open" data-testid="open-${name}" onclick="openProject('${key}')">${icon('play')}<span>${tr('common.start')}</span></button>`
            : `<button class="btn btn-primary btn-small card-open" data-testid="open-${name}" onclick="openProject('${key}')">${icon('external')}<span>${tr(open ? 'panel.tabs.show' : 'panel.tabs.open')}</span></button>`;

        return `
            <div class="project-card project-row ${getEmojiClass(projectIcon)}${disabled ? ' project-disabled' : ''}${open ? ' selected' : ''}${session ? ' has-session' : ''}"
                 data-project="${name}" data-key="${key}"
                 data-testid="${disabled ? 'disabled-card' : `project-row-${name}`}">
                <div class="row-top">
                    <span class="project-status-dot ${state.cls}" title="${state.label}"></span>
                    <span class="row-emoji">${projectIcon}</span>
                    <h3 class="row-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</h3>
                    ${sessionBadge}
                    ${attentionBadge(keyOf(parsed))}
                </div>
                ${hostBadge ? `<div class="row-host">${hostBadge}</div>` : ''}
                <p class="project-description">${escapeHtml(project.description || '')}</p>
                <div class="card-foot">
                    <span class="card-state">${state.label}</span>
                    ${button}
                </div>
                <!-- A notice about this project lands here, e.g. "no agent is
                     configured" after pressing Modify. -->
                <div class="row-notice-host" data-notice-host="${name}"></div>
            </div>
        `;
    }).join('');

    // Notices and busy overlays are written straight into a row, so the rebuild
    // just erased them; put them back.
    paintTileNotices();
    paintTileBusy();
    renderWorkspace();
    renderTabStrip();
}

// Clicking a row selects it — which shows its session, or what can be done
// with it, in the workspace. Wired once on the container rather than per row,
// because the rows are rebuilt on every poll.
function onProjectListClick(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    // Buttons and links inside a row do their own thing; selecting the row as
    // well would yank the workspace away from whatever was open.
    if (target.closest('button, a, select, input, textarea')) return;
    const row = target.closest<HTMLElement>('.project-row');
    // A parked project, or a folder that's gone, has only its button.
    if (row?.dataset.key && !row.classList.contains('project-disabled')) void openProject(row.dataset.key);
}

async function loadServices(): Promise<void> {
    try {
        const result = await ipcRenderer.invoke('execute-zeltro-on', servicesHost,
            'status', ['--all', '--json-output']);

        if (result.code !== 0) {
            console.log('Services status command failed, likely no services running');
            sharedServices = {};
            renderServices();
            return;
        }
        
        // Services ONLY, from the SELECTED host. This used to call the full parser, which rebuilds the
        // project list — so on a multi-host dashboard it wiped the union and
        // refilled it from the local host alone, and whichever of loadProjects
        // and loadServices finished last decided what the grid showed.
        //
        // Exactly the shape of the metadata-cache race removed earlier: two
        // loaders owning one piece of state. This one owns shared services and
        // nothing else.
        try {
            const data = JSON.parse(result.stdout);
            sharedServices = data.shared_services || {};
        } catch (error) {
            console.log('Services status output did not parse');
        }
        renderServices();
    } catch (error) {
        console.error('Failed to load services:', error);
        renderServices();
    }
}

// Optional shared services, per the CLI's `zeltro enable-service`. Kept as a
// list rather than inferred, so a core service is never hidden by accident.
// The service catalogue comes from the CLI now — `zeltro enable-service
// --json-output` returns slug, group, description, address and state, all
// generated from the same catalogue the CLI validates against.
//
// The GUI used to keep its own copy, which existed only because that listing
// did not exist. It drifted the moment the CLI went from two services to nine,
// and the contract test written to catch that drift is why this replaced it
// rather than being patched.
interface OptionalService {
    slug: string;
    group: string;
    description: string;
    address: string;
    // disabled | enabled_not_running | running
    state: string;
}

let optionalServices: OptionalService[] = [];
let alwaysOnServices: string[] = [];
let serviceCatalogError = '';

function optionalServiceNames(): string[] {
    return optionalServices.map(s => s.slug);
}
let enabledOptionalServices: string[] = [];

// ---------------------------------------------------------------------------
// Shared service manager
// ---------------------------------------------------------------------------

let servicesInUse: Record<string, string[]> = {};

// Which host the Shared Services panel is showing and acting on.
//
// Everything in that panel follows it — the cards, Start/Stop, the Manage
// window, and the in-use guard. Before this the panel DISPLAYED whichever host
// answered the status poll while its BUTTONS always acted locally, which on
// Windows meant looking at a remote machine's services and operating on a local
// Zeltro that does not exist.
let servicesHost = 'local';

function renderServicesHostPicker(): void {
    const sel = document.getElementById('services-host') as HTMLSelectElement | null;
    if (!sel) return;

    // One host needs no choosing, and a dropdown with a single entry is noise.
    if (dashboardHosts.length < 2) {
        sel.style.display = 'none';
        if (dashboardHosts.length === 1) servicesHost = dashboardHosts[0]!.id;
        return;
    }

    // A host can disappear when its profile is removed; fall back rather than
    // leaving the panel pointed at nothing.
    if (!dashboardHosts.some((h) => h.id === servicesHost)) {
        servicesHost = dashboardHosts[0]!.id;
    }

    sel.style.display = '';
    sel.innerHTML = dashboardHosts.map((h) =>
        `<option value="${escapeHtml(h.id)}"${h.id === servicesHost ? ' selected' : ''}>${escapeHtml(h.label)}</option>`
    ).join('');
}

async function setServicesHost(hostId: string): Promise<void> {
    servicesHost = hostId;
    await loadOptionalServices();
    await loadServices();
    renderServices();
}

// Optional services live in the Shared Services tab of Settings now, rather
// than a window of their own opened from the dashboard.
async function showServiceManager(): Promise<void> {
    await showSettings('services');
    showServicesTab('optional');
}

// A shared-service container name without its machine's prefix
// (zeltro-mariadb → mariadb). The prefix is the CLI's SERVICE_PREFIX.
function stripServicePrefix(name: string): string {
    return name.replace(/^[a-z0-9]+-/i, '');
}

// A service address with its host swapped for the service's IP. The CLI
// listing names hosts by container (zeltro-phpmyadmin:8080), which resolves
// only inside Docker; from this machine the IP is what works.
function addressByIp(address: string, ip?: string): string {
    const cleanIp = (ip || '').replace(/"/g, '');
    if (!address || !cleanIp) return address;
    const m = address.match(/^([a-z]+:\/\/)?([^/:]+)(.*)$/i);
    if (!m) return address;
    return `${m[1] || ''}${cleanIp}${m[3] || ''}`;
}

// The status entry for a listing slug. status keys by container, with either
// prefix, and calls MariaDB what the listing calls mysql.
function serviceStatusFor(slug: string): SharedService | undefined {
    const container = slug === 'mysql' ? 'mariadb' : slug;
    const key = Object.keys(sharedServices).find((k) => stripServicePrefix(k) === container);
    return key ? sharedServices[key] : undefined;
}

async function refreshServiceCatalog(): Promise<void> {
    const catalog = await ipcRenderer.invoke('get-service-catalog', servicesHost);
    optionalServices = catalog.services || [];
    alwaysOnServices = catalog.always_on || [];
    serviceCatalogError = catalog.error || '';
}

// Cover the row being toggled and say which way it is going. Cleared by the
// re-render that follows, so there is no separate teardown to forget.
function setServiceRowBusy(slug: string, label: string): void {
    const row = document.querySelector(`[data-testid="service-row-${slug}"]`);
    if (!row) return;

    row.classList.add('busy');
    row.querySelectorAll('button').forEach(b => ((b as HTMLButtonElement).disabled = true));

    const overlay = document.createElement('div');
    overlay.className = 'service-row-busy';
    overlay.dataset.testid = `service-busy-${slug}`;
    overlay.innerHTML = `<span class="loading-spinner"></span><span>${escapeHtml(label)}</span>`;
    row.appendChild(overlay);
}

// The CLI's group names, in the order they should appear.
const SERVICE_GROUPS: Array<[string, string]> = [
    ['database', 'dash.services.groupDatabases'],
    ['admin-ui', 'dash.services.groupAdmin'],
    ['storage-search', 'dash.services.groupStorage']
];

function renderServiceManager(): void {
    const host = document.getElementById('service-manager-list');
    if (!host) return;

    if (serviceCatalogError) {
        host.innerHTML = `<p class="app-list-empty">${escapeHtml(serviceCatalogError)}<br>
            <small>${tr('dash.services.runUpdate_html')}</small></p>`;
        return;
    }

    // Anything in an unrecognised group still gets shown, at the end. A service
    // the CLI adds under a new group name must never become invisible here —
    // that is the drift this window was rewritten to stop having.
    const known = SERVICE_GROUPS.map(([g]) => g);
    const extras = [...new Set(optionalServices.map(s => s.group).filter(g => !known.includes(g)))];
    const groups: Array<[string, string]> = [
        ...SERVICE_GROUPS.map(([g, key]) => [g, tr(key)] as [string, string]),
        ...extras.map(g => [g, g] as [string, string])
    ];

    host.innerHTML = groups.map(([group, heading]) => {
        const members = optionalServices.filter(svc => svc.group === group);
        if (members.length === 0) return '';

        const rows = members.map(svc => {
            // State comes from the CLI, which distinguishes "configured on" from
            // "actually running" — a service can die after a successful enable.
            const on = svc.state !== 'disabled';
            const running = svc.state === 'running';
            const users = servicesInUse[svc.slug] || [];
            // Turning off a database a project points at leaves it unable to
            // connect. The CLI is adding its own refusal; this stops the GUI
            // offering the button in the first place.
            const locked = on && users.length > 0;
            const label = svc.state === 'running' ? tr('dash.services.stateRunning')
                : svc.state === 'enabled_not_running' ? tr('dash.services.stateEnabledNotRunning') : tr('dash.services.stateOff');

            return `
                <div class="service-row${locked ? ' locked' : ''}" data-testid="service-row-${svc.slug}">
                    <div class="service-row-main">
                        <strong>${escapeHtml(svc.slug)}</strong>
                        <code class="app-slug">${escapeHtml(addressByIp(svc.address || '', serviceStatusFor(svc.slug)?.ip_address))}</code>
                        <span class="service-state ${running ? 'on' : on ? 'stale' : 'off'}">${label}</span>
                    </div>
                    <p class="service-note">${escapeHtml(svc.description || '')}</p>
                    ${locked ? `<p class="service-note service-locked-note">${tr('dash.services.inUseBy', { count: users.length, projects: users.map(escapeHtml).join(', ') })}</p>` : ''}
                    <button class="btn btn-small ${on ? 'btn-warning' : 'btn-success'}"
                            data-testid="toggle-${svc.slug}"
                            ${locked ? `disabled title="${tr('dash.services.inUseTitle')}"` : ''}
                            onclick="toggleOptionalService('${svc.slug}')">${on ? tr('common.disable') : tr('common.enable')}</button>
                </div>`;
        }).join('');

        return `<div class="service-group"><h4>${escapeHtml(heading)}</h4>${rows}</div>`;
    }).join('');

    const always = document.getElementById('service-always-on');
    if (always) {
        always.textContent = alwaysOnServices.length
            ? tr('dash.services.alwaysOn', { services: alwaysOnServices.join(', ') })
            : '';
    }
}

async function toggleOptionalService(name: string): Promise<void> {
    const svc = optionalServices.find(s => s.slug === name);
    const on = !!svc && svc.state !== 'disabled';
    const command = on ? 'disable-service' : 'enable-service';

    // Enabling pulls an image and starts a container — seconds at best, much
    // longer on a cold pull. Without this the row sits unchanged and the click
    // looks like it did nothing, so people click again.
    setServiceRowBusy(name, on ? tr('dash.busy.stopping') : tr('dash.busy.starting'));

    const result = await ipcRenderer.invoke('execute-zeltro-on', servicesHost, command, [name, '--json-output']);
    if (result.code !== 0) {
        const error = result.stderr || result.stdout;
        showError(on ? tr('dash.services.disableFailed', { name, error })
                     : tr('dash.services.enableFailed', { name, error }));
    } else {
        showSuccess(on ? tr('dash.services.disabled', { name }) : tr('dash.services.enabled', { name }));
    }

    // Re-read either way. A failed enable used to leave the service recorded as
    // on; the CLI now rolls that back, and re-reading is what makes the window
    // show whichever of those is true rather than assuming.
    await loadOptionalServices();
    await refreshServiceCatalog();
    servicesInUse = await ipcRenderer.invoke('get-services-in-use', servicesHost) || {};
    renderServiceManager();
    renderServices();
}

async function loadOptionalServices(): Promise<void> {
    try {
        enabledOptionalServices = await ipcRenderer.invoke('get-optional-services') || [];
    } catch (error) {
        console.log('Could not read OPTIONAL_SERVICES:', error);
        enabledOptionalServices = [];
    }
}

function renderServices(): void {
    const servicesGrid: HTMLElement | null = document.getElementById('services-grid');
    if (!servicesGrid) return;

    if (!sharedServices || Object.keys(sharedServices).length === 0) {
        servicesGrid.innerHTML = `
            <div class="service-card">
                <div class="service-status">⚪</div>
                <h4>${tr('dash.services.none')}</h4>
                <p>${platformCaps && !platformCaps.localZeltro
                    ? tr('dash.services.belongToHost')
                    : tr('dash.services.startZeltro')}</p>
            </div>
        `;
        return;
    }

    // Hide optional services this machine has not enabled. zeltro status reports
    // minio/meilisearch as "stopped" whether or not they were ever turned on,
    // and a red "Stopped" card reads as a broken service rather than an unused
    // feature. Anything enabled via `zeltro enable-service` shows normally.
    const visibleServices = Object.entries(sharedServices).filter(([serviceName]) => {
        const key = stripServicePrefix(serviceName).toLowerCase();
        return !optionalServiceNames().includes(key) || enabledOptionalServices.includes(key);
    });

    if (visibleServices.length === 0) {
        servicesGrid.innerHTML = `
            <div class="service-card">
                <div class="service-status">⚪</div>
                <h4>${tr('dash.services.none')}</h4>
                <p>${tr('dash.services.startZeltro')}</p>
            </div>
        `;
        return;
    }

    servicesGrid.innerHTML = visibleServices.map(([serviceName, service]: [string, SharedService]) => {
        const statusText = service.status === 'running' ? tr('common.running') : tr('common.stopped');

        // zeltro status keys these as `zeltro-<name>`. The action buttons below
        // compared the raw key against bare names, so NONE of them has ever
        // rendered — every service card has been actionless.
        // Either prefix — see the note on the visibility filter above. Stripping
        // only one left every slug wrong, so no card matched redis/memcached and
        // none offered its Manage button.
        const slug = stripServicePrefix(serviceName).toLowerCase();
        // The listing calls MariaDB "mysql"; status calls the container mariadb.
        const listed = optionalServices.find(
            svc => svc.slug === slug || (svc.slug === 'mysql' && slug === 'mariadb'));

        // The web UI by its IP. status reports it as http_url for the services
        // it probes; otherwise the CLI listing's address, whose host is the
        // container name (zeltro-phpmyadmin), which only resolves inside
        // Docker, so the service's own IP goes in its place.
        const webUi = service.http_url
            || (listed && listed.group === 'admin-ui' && listed.address
                ? addressByIp(listed.address, service.ip_address)
                : '');
        
        // Handle IP and port display
        let ipInfo = '';
        // The CLI currently emits the subnet with its quotes attached —
        // VPC_SUBNET="10.247.177" is read from .env without stripping them, so
        // ip_address arrives as "10.247.177".8 and renders exactly like that.
        // Reported to the CLI; stripping here so a real address is shown until
        // that lands, and harmlessly after. An address is never quoted, so this
        // cannot discard anything meaningful.
        const cleanIp = (service.ip_address || '').replace(/"/g, '');

        if (cleanIp) {
            if (service.port) {
                ipInfo = `${cleanIp}:${service.port}`;
            } else if (serviceName === 'phpmyadmin') {
                ipInfo = `${cleanIp}:80`; // Default port for phpMyAdmin
            } else {
                ipInfo = cleanIp;
            }
        } else if (service.port) {
            ipInfo = tr('dash.services.port', { port: service.port });
        }
        
        return `
            <div class="service-card">
                <div class="service-header">
                    <div class="service-title">
                        <div class="status-indicator ${service.status === 'running' ? 'running' : 'stopped'}"></div>
                        <h3 data-no-i18n>${service.name}</h3>
                    </div>
                </div>
                <div class="service-info">
                    <p>${statusText}</p>
                    ${ipInfo ? `<div class="service-ip">${ipInfo}</div>` : ''}
                </div>
                <div class="service-actions">
                    ${(slug === 'redis' || slug === 'memcached') && service.status === 'running' ?
                        `<button class="btn btn-secondary btn-sm" onclick="showManageModal('${slug}')">${tr('dash.services.manage')}</button>` :
                        ''
                    }
                    ${webUi && service.status === 'running' ?
                        `<button class="btn btn-primary btn-sm" data-testid="open-${slug}" onclick="openUrl('${escapeHtml(webUi)}')">${tr('dash.services.openWebUi')}</button>` :
                        ''
                    }
                </div>
            </div>
        `;
    }).join('');
}

// Project management functions
// The CLI returns a machine-readable code for a refused startup. Parsing is
// best-effort: a non-JSON body just means "not that case".
function startupErrorCode(stdout: string): string {
    try {
        return JSON.parse(stdout || '{}').error || '';
    } catch {
        return '';
    }
}

// Which host a project lives on, by name. Actions take a name from the DOM, so
// this is where the name is turned back into a machine.
//
// Defaults to local when the project is unknown — but a project is only unknown
// if the grid is mid-refresh, and the alternative (refusing) would make buttons
// intermittently dead. The wrong-host risk is bounded because a name that
// exists on two hosts resolves to whichever the grid currently holds, and the
// grid is what the user clicked.
function hostOf(projectName: string): string {
    const p = projects.find((x) => x.name === projectName);
    return (p as any)?.hostId || 'local';
}

// Same shape as `execute-zeltro` but aimed at the project's own machine.
function zeltroFor(projectName: string, subcommand: string, args: string[] = []): Promise<any> {
    return ipcRenderer.invoke('execute-zeltro-on', hostOf(projectName), subcommand, args);
}

// A project that's gone takes its tab with it (and the AI session in it).
function closeRemovedProjectTab(projectName: string): void {
    closeProjectTab(projectKey(hostOf(projectName), projectName));
}

// --- Folder projects (CLI #113) ---------------------------------------------------
//
// A plain folder with AI sessions: no containers, no address. Made with
// `zeltro new folder`, or an existing folder registered with `zeltro add`,
// which links to it and writes nothing inside it.

function parseJsonOut(result: { stdout?: string }): any {
    try { return JSON.parse(String(result.stdout || '').trim().split('\n').pop() || '{}'); } catch { return {}; }
}

async function openProjectFolder(key: string): Promise<void> {
    const project = projects.find((p) => keyOf(p) === key);
    if (!project?.path) return;
    const result = await ipcRenderer.invoke('open-local-folder', project.path);
    if (!result?.ok) showError(tr('dash.projects.openFolderFailed', { path: project.path }));
}

async function removeFolderProject(projectName: string): Promise<void> {
    const project = projects.find((p) => p.name === projectName && isFolder(p));
    if (!project) return;
    const label = withMetadata(project).display_name || project.name;
    // An added folder is only forgotten; one Zeltro made goes to the trash.
    const question = project.origin === 'added'
        ? tr('dash.projects.forgetFolderConfirm', { name: label, path: project.path || '' })
        : tr('dash.projects.trashFolderConfirm', { name: label, path: project.path || '' });
    if (!confirm(question)) return;

    const result = await zeltroFor(projectName, 'remove', [projectName, '--json-output']);
    const out = parseJsonOut(result);
    if (result.code === 0 && out.status !== 'error') {
        closeRemovedProjectTab(projectName);
        showSuccess(out.files_deleted
            ? tr('dash.projects.folderTrashed', { name: label })
            : tr('dash.projects.folderForgotten', { name: label }));
    } else if (out.error === 'trash_unavailable') {
        showError(tr('dash.projects.folderNoTrash', { name: label }));
    } else {
        showError(tr('dash.projects.removeFailed', { error: out.message || result.stderr || result.stdout || '' }));
    }
    await loadProjects();
}

// New Project → "Just a folder".
async function createFolderProject(): Promise<void> {
    clearFieldErrors();
    const value = (id: string) => ((document.getElementById(id) as HTMLInputElement | null)?.value || '').trim();
    const name = value('folder-name');
    const description = value('folder-description');
    const clean = sanitizeContainerName(name);
    if (!name) { showFieldError('folder-name', tr('flow.validation.nameRequired')); return; }
    if (!clean) { showFieldError('folder-name', tr('flow.validation.nameNoValidChars')); return; }

    const host = newProjectHost;
    const result = await ipcRenderer.invoke('execute-zeltro-on', host, 'new', ['folder', clean, '--one-off', '--json-output']);
    const out = parseJsonOut(result);
    if (result.code !== 0 || out.status !== 'success') {
        showFieldError('folder-name', out.error === 'name_taken'
            ? tr('flow.newProject.folderNameTaken', { name: clean })
            : (out.message || tr('flow.newProject.failedDetail', { code: result.code })));
        return;
    }
    const projectName = String(out.project_name || clean);
    await ipcRenderer.invoke('update-project-metadata', projectName, {
        display_name: sanitizeMetadata(name), description: description ? sanitizeMetadata(description) : '', emoji: '📁'
    }, host);
    track('project_created', { method: 'folder' });
    await projectCreatedWith(host, projectName, selectedProfile('folder-ai-profile'));
    closeModal();
    showSuccess(tr('flow.newProject.folderCreated', { name }));
    await loadProjects();
    selectProject(projectKey(host, projectName));
}

// New Project → "Add an existing folder".
async function browseFolderToAdd(): Promise<void> {
    const input = document.getElementById('add-folder-path') as HTMLInputElement | null;
    // Zeltro's own picker, not the system dialog: see folder-picker.ts.
    const picked = await pickFolder({ title: tr('page.newProject.addFolder.browseTitle'), start: input?.value.trim(), tr });
    if (picked && input) input.value = picked;
}

async function addExistingFolder(): Promise<void> {
    clearFieldErrors();
    const value = (id: string) => ((document.getElementById(id) as HTMLInputElement | null)?.value || '').trim();
    const folderPath = value('add-folder-path');
    const name = value('add-folder-name');
    if (!folderPath) { showFieldError('add-folder-path', tr('flow.newProject.folderPathRequired')); return; }

    const host = newProjectHost;
    const args = [folderPath, '--json-output'];
    if (name) args.push('--name', sanitizeContainerName(name) || name);
    const result = await ipcRenderer.invoke('execute-zeltro-on', host, 'add', args);
    const out = parseJsonOut(result);
    if (result.code !== 0 || out.status !== 'success') {
        const messages: Record<string, string> = {
            not_found: tr('flow.newProject.addNotFound'),
            not_a_folder: tr('flow.newProject.addNotFolder'),
            path_not_allowed: tr('flow.newProject.addNotAllowed'),
            inside_projects_dir: tr('flow.newProject.addInsideProjects', { project: out.project_name || '' }),
            already_added: tr('flow.newProject.addAlready', { project: out.project_name || '' }),
            name_taken: tr('flow.newProject.folderNameTaken', { name: name || '' })
        };
        const field = out.error === 'name_taken' ? 'add-folder-name' : 'add-folder-path';
        showFieldError(field, messages[out.error] || out.message || tr('flow.newProject.failedDetail', { code: result.code }));
        return;
    }
    const projectName = String(out.project_name || name);
    track('project_created', { method: 'add_folder' });
    await projectCreatedWith(newProjectHost, projectName, selectedProfile('add-folder-ai-profile'));
    closeModal();
    showSuccess(tr('flow.newProject.folderAdded', { name: projectName }));
    await loadProjects();
    selectProject(projectKey(host, projectName));
}

async function startProject(projectName: string): Promise<void> {
    try {
        setTileBusy(projectName, tr('dash.busy.starting'));
        // In a finally, not after the await: a throw here would otherwise leave
        // the tile blocked for the rest of the session with its own buttons
        // disabled, and nothing to un-stick it but a restart.
        let result;
        try {
            result = await zeltroFor(projectName, 'up', [projectName, '--json-output']);
        } finally {
            clearTileBusy(projectName);
        }
        
        if (result.code === 0) {
            showSuccess(tr('dash.projects.started', { name: projectName }));
        } else if (startupErrorCode(result.stdout) === 'project_disabled') {
            // Key on the error CODE, not the message text, as the CLI asked.
            // Reaching this means the grid was stale rather than that the user
            // did something wrong, so say what to do instead of showing a
            // failure they cannot act on.
            showError(tr('dash.projects.isDisabled', { name: projectName }));
        } else {
            showError(tr('dash.projects.startFailed', { error: result.stderr || result.stdout }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 2000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.projects.startError', { error: (error as Error).message }));
    }
}

async function stopProject(projectName: string): Promise<void> {
    try {
        setTileBusy(projectName, tr('dash.busy.stopping'));
        // In a finally, not after the await: a throw here would otherwise leave
        // the tile blocked for the rest of the session with its own buttons
        // disabled, and nothing to un-stick it but a restart.
        let result;
        try {
            result = await zeltroFor(projectName, 'down', [projectName, '--json-output']);
        } finally {
            clearTileBusy(projectName);
        }
        
        if (result.code === 0) {
            showSuccess(tr('dash.projects.stopped', { name: projectName }));
        } else {
            showError(tr('dash.projects.stopFailed', { error: result.stderr || result.stdout }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 2000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.projects.stopError', { error: (error as Error).message }));
    }
}

async function removeProject(projectName: string): Promise<void> {
    // First confirmation
    if (!confirm(tr('dash.projects.removeConfirm', { name: projectName }))) {
        return;
    }

    // Asked so that OK is the DESTRUCTIVE answer, not the safe one.
    //
    // This used to ask "keep the database?" with OK = keep. confirm() returns
    // false when the dialog is dismissed, so Escape or the window X deleted the
    // data — the destructive path was what you got for not answering. Now
    // dismissing keeps everything and destroying requires a deliberate OK.
    //
    // The wording names the volumes too: --force-db-delete now removes the
    // project's named volumes as well as its database (CLI 77484a0), which for
    // most apps is uploads, config and media. Saying only "database" would
    // promise less than the flag destroys.
    const deleteData = confirm(tr('dash.projects.removeDataConfirm', { name: projectName }));
    const preserveDatabase = !deleteData;

    try {
        showLoadingOverlay(tr('dash.projects.removingTitle'), tr('dash.projects.removingDetails', { name: projectName }));
        
        // zeltro remove PRESERVES the database by default; --force-db-delete is
        // what drops it. (The legacy --force flag is an alias for
        // --force-db-delete, not "skip prompts" — passing it here used to delete
        // databases the user asked to keep.)
        const args = [projectName, '--json-output'];
        args.push(preserveDatabase ? '--preserve-database' : '--force-db-delete');

        const result = await zeltroFor(projectName, 'remove', args);
        
        hideLoadingOverlay();
        
        if (result.code === 0) {
            closeRemovedProjectTab(projectName);
            showSuccess(preserveDatabase
                ? tr('dash.projects.removedKept', { name: projectName })
                : tr('dash.projects.removedDeleted', { name: projectName }));
        } else {
            showError(tr('dash.projects.removeFailed', { error: result.stderr || result.stdout }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 2000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.projects.removeError', { error: (error as Error).message }));
    }
}

// ---------------------------------------------------------------------------
// Disable / enable — parking a project rather than deleting it
// ---------------------------------------------------------------------------

async function disableProject(projectName: string): Promise<void> {
    if (!confirm(tr('dash.projects.disableConfirm', { name: projectName }))) return;

    setTileBusy(projectName, tr('dash.busy.disabling'));
    let result;
    try {
        result = await zeltroFor(projectName, 'disable', [projectName, '--json-output']);
    } finally {
        clearTileBusy(projectName);
    }
    if (result.code === 0) {
        // Say where it went. A project vanishing from the grid with only a
        // "done" toast is indistinguishable from having deleted it.
        showSuccess(tr('dash.projects.disabled', { name: projectName }));
    } else {
        showError(tr('dash.projects.disableFailed', { name: projectName, error: result.stderr || result.stdout }));
    }
    await loadProjects();
    renderFilterBar();
}

async function enableProject(projectName: string): Promise<void> {
    setTileBusy(projectName, tr('dash.busy.enabling'));
    let result;
    try {
        result = await zeltroFor(projectName, 'enable', [projectName, '--json-output']);
    } finally {
        clearTileBusy(projectName);
    }
    if (result.code === 0) {
        // enable deliberately does not start it, so do not imply that it did.
        showSuccess(tr('dash.projects.enabled', { name: projectName }));
    } else {
        showError(tr('dash.projects.enableFailed', { name: projectName, error: result.stderr || result.stdout }));
    }
    await loadProjects();
    renderFilterBar();
}

function refreshProjects(): void {
    manualRefresh();
    
    // Show completion notification after a brief delay
    setTimeout(() => {
        showNotification(tr('dash.projects.refreshed'), 'success', 2000);
    }, 1000);
}

function openUrl(url: string): void {
    shell.openExternal(url);
}

// Buying a license starts here. The license server records the order and
// returns a ValorPay payment page, which opens in the browser. While this window
// is open the app asks every few seconds whether the order is paid, and
// activates the key itself when it is; the main process keeps asking in the
// background after that. zeltro.ai/buy is the manual path when the server
// can't start one.
const BUY_URL = 'https://zeltro.ai/buy';
let buyPaymentUrl = '';
let buyPollTimer: ReturnType<typeof setInterval> | null = null;

function setBuyView(view: 'form' | 'opened' | 'fallback'): void {
    const show = (id: string, on: boolean) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
    show('buy-form', view === 'form');
    show('buy-opened', view === 'opened');
    show('buy-fallback', view === 'fallback');
    show('buy-continue', view === 'form');
    show('buy-enter-key', view === 'opened');
    const cancel = document.getElementById('buy-cancel');
    if (cancel) cancel.textContent = view === 'form' ? tr('common.cancel') : tr('common.close');
    if (view !== 'opened') stopBuyPolling();
}

function setBuyNote(text: string): void {
    const note = document.getElementById('buy-note');
    if (!note) return;
    note.textContent = text;
    note.style.display = text ? '' : 'none';
}

function showBuyLicense(): void {
    closeAllModals();
    clearFieldErrors();
    buyPaymentUrl = '';
    setBuyNote('');
    setBuyView('form');
    const business = document.getElementById('buy-business') as HTMLInputElement | null;
    if (business && !business.value && licenseInfo?.pending?.business) business.value = licenseInfo.pending.business;
    showModal('buy-license-modal');
    setTimeout(() => business?.focus(), 50);
}

async function continueToPayment(): Promise<void> {
    clearFieldErrors();
    setBuyNote('');
    const business = ((document.getElementById('buy-business') as HTMLInputElement | null)?.value || '').trim();
    if (!business) { showFieldError('buy-business', tr('license.buy.businessRequired')); return; }

    const button = document.getElementById('buy-continue') as HTMLButtonElement | null;
    if (button) { button.disabled = true; button.textContent = tr('license.buy.starting'); }
    let result: any = null;
    try { result = await ipcRenderer.invoke('license-checkout', { business }); } catch { result = null; }
    if (button) { button.disabled = false; button.textContent = tr('license.buy.continue'); }

    if (result?.ok && result.url) {
        buyPaymentUrl = result.url;
        const text = document.getElementById('buy-opened-text');
        if (text) text.textContent = tr(result.autoActivate ? 'license.buy.opened' : 'license.buy.openedByEmail');
        const waiting = document.getElementById('buy-waiting');
        if (waiting) waiting.style.display = result.autoActivate ? '' : 'none';
        setBuyView('opened');
        openUrl(result.url);
        if (result.autoActivate) startBuyPolling();
        void refreshLicense();
        return;
    }
    if (result?.reason === 'paid') { handleClaimResult({ status: 'paid', state: result.state }); return; }
    if (result?.reason === 'busy') { setBuyNote(tr('license.buy.busy')); return; }
    if (result?.reason === 'invalid' && Array.isArray(result.fields) && result.fields.includes('business')) {
        showFieldError('buy-business', tr('license.buy.businessRequired'));
        return;
    }
    setBuyView('fallback');
}

function buyModalOpen(): boolean {
    return Boolean(document.getElementById('buy-license-modal')?.classList.contains('show'));
}

function startBuyPolling(): void {
    stopBuyPolling();
    buyPollTimer = setInterval(async () => {
        if (!buyModalOpen()) { stopBuyPolling(); return; }
        let result: any = null;
        try { result = await ipcRenderer.invoke('license-claim'); } catch { return; }
        if (result && result.status !== 'pending') handleClaimResult(result);
    }, 5000);
}

function stopBuyPolling(): void {
    if (buyPollTimer) clearInterval(buyPollTimer);
    buyPollTimer = null;
}

// What became of an open order, whether found by the buy window's polling, the
// Settings button, or the main process in the background.
function handleClaimResult(result: { status: string; state?: { licensee?: string } }): void {
    if (result.status === 'paid') {
        stopBuyPolling();
        if (buyModalOpen()) closeModal();
        showSuccess(tr('license.activated', { licensee: result.state?.licensee || '' }));
    } else if (result.status === 'expired' || result.status === 'cancelled' || result.status === 'unknown') {
        if (buyModalOpen()) { setBuyView('form'); setBuyNote(tr('license.buy.expired')); }
    } else if (result.status === 'review') {
        stopBuyPolling();
        showError(tr('license.buy.review'));
    }
    void refreshLicense();
}

async function checkForKey(): Promise<void> {
    let result: any = null;
    try { result = await ipcRenderer.invoke('license-claim'); } catch { result = null; }
    if (!result || result.status === 'pending') showNotification(tr('license.pending.notYet'), 'info', 3000);
    else if (result.status === 'expired' || result.status === 'cancelled' || result.status === 'unknown') {
        showNotification(tr('license.buy.expired'), 'info', 4000);
        void refreshLicense();
    } else handleClaimResult(result);
}

ipcRenderer.on('license-claimed', (_event: any, result: { status: string; state?: { licensee?: string } }) => handleClaimResult(result));

async function showCreateProject(): Promise<void> {
    showModal('new-project-modal');
    refreshMicButtons();
    await showProjectHostStep();
}

// ---------------------------------------------------------------------------
// New Project, step one: framework or ready-made app
//
// The header used to carry a separate Install App button. Both flows create a
// project, so the question belongs at the front of one flow rather than in two
// competing buttons the user has to tell apart before clicking.
// ---------------------------------------------------------------------------

// Which machine a new project is created on. 'local' or an SSH profile id.
let newProjectHost = 'local';

// Step zero: pick the host, if there is a choice to make.
//
// Skipped when there is exactly one option, because a question with one answer
// is friction rather than a choice. That is the common case: one machine, no
// profiles.
async function showProjectHostStep(): Promise<void> {
    const hostEl = document.getElementById('new-project-host');
    const choice = document.getElementById('new-project-choice');
    const form = document.getElementById('new-project-form');
    const footer = document.getElementById('new-project-footer');
    if (!hostEl) return;

    // Clear whatever step the modal was left on before awaiting anything. The
    // kind choice used to show while the capabilities loaded, and an "Add an
    // existing folder" form from the last run stayed open under the hosts.
    for (const el of [choice, form, footer, hostEl,
                      document.getElementById('new-folder-form'),
                      document.getElementById('add-folder-form')]) {
        if (el) el.style.display = 'none';
    }

    const caps = await ipcRenderer.invoke('get-platform-capabilities');
    await loadSshProfiles();

    // Windows has no local Zeltro and never will, so "local" is not offered
    // there at all rather than offered and failing.
    const options: Array<{ id: string; label: string; note: string }> = [];
    if (caps.localZeltro) {
        options.push({ id: 'local', label: tr('common.thisComputer'),
                       note: tr('dash.newProject.localNote') });
    }
    if (caps.wsl) options.push({ id: WSL_HOST, label: tr('wsl.hostLabel'), note: tr('wsl.hostNote') });
    for (const p of sshProfiles) {
        if (!p.host) continue;   // half-entered host
        // The username lives on the credential now. Reading it off the host
        // gave "undefined@192.168.1.10" — the field moved and this did not.
        const cred = sshCredentials.find((c) => c.id === p.credentialId);
        options.push({
            id: p.id,
            label: p.label || p.host,
            note: cred?.user ? `${cred.user}@${p.host}` : p.host
        });
    }

    if (options.length === 0) {
        // Windows with no hosts yet. Nothing to choose, and the fix is in
        // Settings, so say so rather than showing an empty chooser.
        hostEl.style.display = 'block';
        if (choice) choice.style.display = 'none';
        hostEl.innerHTML = `
            <p class="app-list-empty" data-testid="no-hosts">
                ${tr('dash.newProject.noHosts')}<br>
                ${caps.wslSupported
                    ? tr('wsl.empty.body')
                    : caps.remoteOnly
                    ? tr('dash.newProject.noHostsWindows')
                    : tr('dash.newProject.noHostsOther')}
            </p>
            ${caps.wslSupported
                ? `<button class="btn btn-primary" data-testid="no-hosts-wsl"
                           onclick="closeModal(); showWslSetup('create')">${tr('wsl.card.setUp')}</button>`
                : ''}
            <button class="btn ${caps.wslSupported ? 'btn-secondary' : 'btn-primary'}" data-testid="no-hosts-settings"
                    onclick="closeModal(); showSettings('hosts')">${tr('dash.newProject.openHostSettings')}</button>`;
        return;
    }

    if (options.length === 1) {
        newProjectHost = options[0]!.id;
        hostEl.style.display = 'none';
        showProjectKindStep();
        return;
    }

    hostEl.style.display = 'grid';
    if (choice) choice.style.display = 'none';
    hostEl.innerHTML = options.map((o) => `
        <button type="button" class="kind-option" data-testid="host-${escapeHtml(o.id)}"
                onclick="chooseProjectHost('${escapeHtml(o.id)}')">
            <span class="kind-icon">${o.id === 'local' || o.id === WSL_HOST ? '💻' : '🖧'}</span>
            <strong>${escapeHtml(o.label)}</strong>
            <span class="kind-note">${escapeHtml(o.note)}</span>
        </button>`).join('');
}

function chooseProjectHost(hostId: string): void {
    newProjectHost = hostId;
    const hostEl = document.getElementById('new-project-host');
    if (hostEl) hostEl.style.display = 'none';
    showProjectKindStep();
}

// From the kind choice to Create with AI, for someone who doesn't know which
// kind of project they want (Shawn, Oct 2026).
// Add Project's "Describe what you want": on to Create with AI, where the
// idea is written and the AI chosen.
async function describeInstead(): Promise<void> {
    closeModal();
    await showCreateWithAI();
    (document.getElementById('create-idea') as HTMLTextAreaElement | null)?.focus();
}

function showProjectKindStep(): void {
    const choice = document.getElementById('new-project-choice');
    const form = document.getElementById('new-project-form');
    const footer = document.getElementById('new-project-footer');
    const hostEl = document.getElementById('new-project-host');

    if (hostEl) hostEl.style.display = 'none';
    if (choice) choice.style.display = '';
    if (form) form.style.display = 'none';
    for (const id of ['new-folder-form', 'add-folder-form', 'import-form']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    // Asked for one kind directly (Import from the empty Home): straight to it.
    if (pendingKind) {
        const kind = pendingKind;
        pendingKind = null;
        void chooseProjectKind(kind);
        return;
    }
    // Folder projects only where that host's CLI has them.
    const folderKinds = ['kind-folder', 'kind-existing']
        .map((t) => document.querySelector<HTMLElement>(`[data-testid="${t}"]`));
    folderKinds.forEach((el) => { if (el) el.style.display = 'none'; });
    void ipcRenderer.invoke('host-supports-folders', newProjectHost).then((ok: boolean) => {
        folderKinds.forEach((el) => { if (el) el.style.display = ok ? '' : 'none'; });
    }).catch(() => { /* stays hidden */ });
    // The footer's Create button acts on the form; showing it beside the
    // choice would offer to submit a form that is not on screen.
    if (footer) footer.style.display = 'none';
}

type ProjectKind = 'framework' | 'app' | 'folder' | 'existing' | 'import';
let pendingKind: ProjectKind | null = null;

async function chooseProjectKind(kind: ProjectKind): Promise<void> {
    await Promise.all(['folder-ai-profile', 'add-folder-ai-profile', 'project-ai-profile', 'import-ai-profile'].map((id) => fillProfileSelect(id)));
    if (kind === 'import') { showImportForm(); return; }
    if (kind === 'folder' || kind === 'existing') {
        // Small forms of their own: no framework, database or GitHub options.
        clearFieldErrors();
        const choice = document.getElementById('new-project-choice');
        if (choice) choice.style.display = 'none';
        const formId = kind === 'folder' ? 'new-folder-form' : 'add-folder-form';
        for (const id of ['new-folder-form', 'add-folder-form', 'import-form']) {
            const el = document.getElementById(id);
            if (el) el.style.display = id === formId ? '' : 'none';
        }
        for (const id of ['folder-name', 'folder-description', 'add-folder-path', 'add-folder-name']) {
            const el = document.getElementById(id) as HTMLInputElement | null;
            if (el) el.value = '';
        }
        // Browsing only reaches this computer's disk; for a remote host, the
        // path is typed.
        const browse = document.getElementById('add-folder-browse');
        if (browse) browse.style.display = newProjectHost === 'local' ? '' : 'none';
        const help = document.getElementById('add-folder-path-help');
        if (help) help.textContent = newProjectHost === 'local'
            ? tr('page.newProject.addFolder.pathHelp')
            : tr('page.newProject.addFolder.pathHelpRemote', { host: dashboardHosts.find((h) => h.id === newProjectHost)?.label || newProjectHost });
        setTimeout(() => (document.getElementById(kind === 'folder' ? 'folder-name' : 'add-folder-path') as HTMLInputElement | null)?.focus(), 50);
        return;
    }
    if (kind === 'app') {
        // Unchanged installer flow — only the way into it has moved.
        closeModal();
        await showInstallApp();
        return;
    }

    const choice = document.getElementById('new-project-choice');
    const form = document.getElementById('new-project-form');
    const footer = document.getElementById('new-project-footer');

    if (choice) choice.style.display = 'none';
    if (form) form.style.display = '';
    if (footer) footer.style.display = '';

    // From the chosen host's CLI, not this machine's — a remote host offers
    // whatever ITS install ships.
    await loadFrameworkCatalog(newProjectHost);
}

// Back out of the install picker to the choice, rather than closing outright
// and making the user find New Project again.
function backToProjectKind(): void {
    closeModal();
    showModal('new-project-modal');
    showProjectKindStep();
}



// Modal management
//
// Modals stack. Settings now opens windows of its own (a service's stats, over
// the Shared Services tab), and with every modal at one z-index the later one
// in the DOM always painted on top — so the stats window opened BEHIND Settings
// and looked like the button did nothing.
let modalZ = 1000;

function showModal(modalId: string): void {
    const modal: HTMLElement | null = document.getElementById(modalId);
    if (modal) {
        // Above the full-screen "creating your project" overlay when it's up:
        // the license window its reminder opens went under it, unseen.
        const overlay = document.getElementById('loading-overlay');
        if (overlay && overlay.style.display !== 'none' && modalZ < 2001) modalZ = 2001;
        modal.style.zIndex = String(++modalZ);
        modal.classList.add('show');
    }
}

// A window doing setup work can't be closed until it's done (Shawn, Nov
// 2026): no ×, no Close, and closeModal / closeAllModals pass it by. Closing
// only hid the progress while the work went on. The license window its
// reminder opens goes on top of it instead.
function setModalBusy(modalId: string, busy: boolean): void {
    document.getElementById(modalId)?.classList.toggle('busy-lock', busy);
}

function modalLocked(m: Element): boolean {
    return m.classList.contains('busy-lock') || (m.id === 'wsl-setup-modal' && wslPhase === 'running');
}

// Make showModal available globally immediately
(window as any).showModal = showModal;

function hideModal(modalId: string): void {
    const modal: HTMLElement | null = document.getElementById(modalId);
    if (modal) {
        modal.classList.remove('show');
    }
}

// Auto-refresh projects and services every 10 seconds (disabled in debug mode)
function startAutoRefresh(): void {
    if (!isDebugMode && !autoRefreshInterval) {
        autoRefreshInterval = setInterval((): void => {
            loadProjects();
            loadServices();
        }, 10000);
        console.log('Auto-refresh started (10s interval)');
    } else if (isDebugMode) {
        console.log('Auto-refresh disabled in debug mode - use F5 to refresh manually');
    }
}

function stopAutoRefresh(): void {
    if (autoRefreshInterval) {
        clearInterval(autoRefreshInterval);
        autoRefreshInterval = null;
        console.log('Auto-refresh stopped');
    }
}

// Manual refresh function
function manualRefresh(): void {
    console.log('Manual refresh triggered');
    showNotification(tr('dash.projects.refreshing'), 'info', 2000);
    loadProjects();
    loadServices();
}

// Start auto-refresh unless in debug mode
startAutoRefresh();

// Loading overlay functions
// When `streamOutput` is set, the overlay grows a live output pane fed by
// command-stream-data. Long operations (scaffolding a framework pulls
// composer/npm/pip) otherwise showed a spinner and nothing else for minutes.
let overlayStreaming = false;

function showLoadingOverlay(
    message: string = tr('dash.overlay.pleaseWait'),
    details: string = tr('dash.overlay.processing'),
    streamOutput: boolean = false
): void {
    const overlay = document.getElementById('loading-overlay');
    const messageEl = document.getElementById('loading-message');
    const detailsEl = document.getElementById('loading-details');
    const output = document.getElementById('loading-output');

    if (overlay && messageEl && detailsEl) {
        messageEl.textContent = message;
        detailsEl.textContent = details;
        overlay.style.display = 'flex';
    }

    overlayStreaming = streamOutput;
    if (output) {
        output.textContent = '';
        output.style.display = streamOutput ? 'block' : 'none';
    }
}

// Fed by execute-command-stream. Kept separate from the install modal's pane so
// the two can be open independently.
ipcRenderer.on('command-stream-data', (_event: any, payload: { type: string; data: string }) => {
    if (!overlayStreaming) return;

    const output = document.getElementById('loading-output');
    if (!output) return;

    // Strip ANSI colour — this is a plain <pre>, not a terminal.
    output.textContent += payload.data.replace(/\x1b\[[0-9;]*m/g, '');
    output.scrollTop = output.scrollHeight;
});

// Keep the overlay up with its output when something fails, so the user can
// actually read why. Previously the whole of stdout — curl progress bars and
// all — was concatenated into a toast, which was unreadable.
function failLoadingOverlay(message: string, details: string): void {
    overlayStreaming = false;

    const messageEl = document.getElementById('loading-message');
    const detailsEl = document.getElementById('loading-details');
    const spinner = document.querySelector('#loading-overlay .loading-spinner') as HTMLElement;
    const dismiss = document.getElementById('loading-dismiss');

    if (messageEl) messageEl.textContent = message;
    if (detailsEl) detailsEl.textContent = details;
    if (spinner) spinner.style.display = 'none';
    if (dismiss) dismiss.style.display = 'inline-block';
}

function hideLoadingOverlay(): void {
    overlayStreaming = false;

    const spinner = document.querySelector('#loading-overlay .loading-spinner') as HTMLElement;
    const dismiss = document.getElementById('loading-dismiss');
    if (spinner) spinner.style.display = '';
    if (dismiss) dismiss.style.display = 'none';
    const overlay = document.getElementById('loading-overlay');
    if (overlay) {
        overlay.style.display = 'none';
    }
}

// Initial loading screen functions
function showInitialLoading(): void {
    const initialLoading = document.getElementById('initial-loading');
    if (initialLoading) {
        initialLoading.style.display = 'flex';
        initialLoading.classList.remove('hide');
    }
}

function hideInitialLoading(): void {
    const initialLoading = document.getElementById('initial-loading');
    if (initialLoading) {
        initialLoading.classList.add('hide');
        // Remove from DOM after transition completes
        setTimeout(() => {
            initialLoading.style.display = 'none';
        }, 500);
    }
}

// Utility functions
let currentNotification: HTMLElement | null = null;

function showLoading(message: string): void {
    hideNotification();
    currentNotification = showNotification(message, 'loading', 0);
}

function showSuccess(message: string): void {
    hideNotification();
    currentNotification = showNotification(message, 'success', 5000);
}

function showError(message: string, report: ShownReport = {}): void {
    hideNotification();
    currentNotification = showNotification(message, 'error', 8000, report);
}

// Every error and warning the app shows goes to Bugsink as a handled report
// (Shawn, 2026-10-22: be liberal), with the output the person saw when there is
// one. Main scrubs it; `redact` names what only this report knows, such as the
// project name.
interface ShownReport { details?: string; redact?: string[] }
function reportShown(message: string, level: 'error' | 'warning', report: ShownReport = {}): void {
    const text = String(message).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    try {
        ipcRenderer.send('telemetry-error', { type: level === 'warning' ? 'ShownWarning' : 'ShownError', message: text,
            stack: new Error().stack, handled: true, level, details: report.details, redact: report.redact });
    } catch { /* app closing */ }
}

function hideNotification(): void {
    if (currentNotification) {
        currentNotification.remove();
        currentNotification = null;
    }
}

function showNotification(message: string, type: 'success' | 'error' | 'warning' | 'info' | 'loading' = 'info', duration: number = 5000, report: ShownReport = {}): HTMLElement {
    hideNotification();
    if (type === 'error' || type === 'warning') reportShown(message, type, report);

    const notification: HTMLElement = document.createElement('div');
    notification.className = `notification notification-${type}`;
    notification.innerHTML = `
        <div class="notification-content">
            <span class="notification-message">${message}</span>
            <button class="notification-close" onclick="this.parentElement.parentElement.remove()">×</button>
        </div>
    `;

    document.body.appendChild(notification);

    // Auto-hide after duration (if duration > 0)
    if (duration > 0) {
        setTimeout((): void => {
            if (notification.parentNode) {
                notification.remove();
                if (currentNotification === notification) {
                    currentNotification = null;
                }
            }
        }, duration);
    }

    return notification;
}

// Debug logging for renderer
if (ipcRenderer) {
    const originalConsoleLog = console.log;
    console.log = function(...args: any[]): void {
        originalConsoleLog.apply(console, args);
        if (ipcRenderer) {
            ipcRenderer.invoke('renderer-log', ...args);
        }
    }
    
    // Log that renderer is ready
    if (document.readyState === 'loading') {
        ipcRenderer.invoke('renderer-log', '🎯 DOM loaded, initializing...');
    }
    
    loadProjects();
    loadServices();
    
    // Add functions to global scope for debugging
    (window as any).testStartProject = testStartProject;
    (window as any).startProject = startProject;
    
    console.log('✅ Initialization complete, functions available:', {
        testStartProject: typeof (window as any).testStartProject,
        startProject: typeof (window as any).startProject
    });
}

// Test function for debugging
async function testStartProject(projectName: string): Promise<void> {
    console.log('🧪 Testing startProject with:', projectName);
    try {
        const result = await zeltroFor(projectName, 'up', [projectName]);
        console.log('✅ Command result:', result);
    } catch (error) {
        console.error('❌ Command failed:', error);
    }
}

// Service management functions
async function startServices(): Promise<void> {
    try {
        showLoadingOverlay(tr('dash.services.startingTitle'), tr('dash.services.startingDetails'));
        // No flags: the zeltro dispatcher invokes start_services.sh/stop_services.sh
        // without forwarding arguments, so --json-output never reaches them.
        // Success is judged by the exit code.
        const result = await ipcRenderer.invoke('execute-zeltro-on', servicesHost, 'start-services', []);
        
        hideLoadingOverlay();
        
        if (result.code === 0) {
            showSuccess(tr('dash.services.started'));
        } else {
            showError(tr('dash.services.startFailed', { error: result.stderr || result.stdout }));
        }
        
        // Refresh both services and projects status
        setTimeout(() => {
            loadServices();
            loadProjects();
        }, 2000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.services.startError', { error: (error as Error).message }));
    }
}

async function stopServices(): Promise<void> {
    try {
        showLoadingOverlay(tr('dash.services.stoppingTitle'), tr('dash.services.stoppingDetails'));
        const result = await ipcRenderer.invoke('execute-zeltro-on', servicesHost, 'stop-services', []);
        
        hideLoadingOverlay();
        
        if (result.code === 0) {
            showSuccess(tr('dash.services.stopped'));
        } else {
            showError(tr('dash.services.stopFailed', { error: result.stderr || result.stdout }));
        }
        
        // Refresh both services and projects status
        setTimeout(() => {
            loadServices();
            loadProjects();
        }, 2000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.services.stopError', { error: (error as Error).message }));
    }
}

async function startAllProjects(): Promise<void> {
    if (projects.length === 0) {
        showNotification(tr('dash.bulk.noneToStart'), 'info', 3000);
        return;
    }
    
    try {
        // Start all stopped projects
        const stoppedProjects = projects.filter(p => p.status === 'stopped');
        
        if (stoppedProjects.length === 0) {
            showNotification(tr('dash.bulk.allRunning'), 'info', 3000);
            return;
        }
        
        // Show loading overlay
        showLoadingOverlay(tr('dash.bulk.startingTitle'), tr('dash.bulk.startingCount', { count: stoppedProjects.length }));
        
        let successCount = 0;
        let failCount = 0;
        
        for (let i = 0; i < stoppedProjects.length; i++) {
            const project = stoppedProjects[i];
            if (!project) continue;
            
            // Update progress
            showLoadingOverlay(
                tr('dash.bulk.startingTitle'), 
                tr('dash.bulk.startingOne', { name: project.name, index: i + 1, total: stoppedProjects.length })
            );
            
            try {
                const result = await zeltroFor(project.name, 'up', [project.name, '--json-output']);
                if (result.code === 0) {
                    successCount++;
                } else {
                    failCount++;
                    console.error(`Failed to start ${project.name}:`, result.stderr);
                }
            } catch (error) {
                failCount++;
                console.error(`Error starting ${project.name}:`, error);
            }
        }
        
        // Hide loading overlay
        hideLoadingOverlay();
        
        if (failCount === 0) {
            showSuccess(tr('dash.bulk.started', { count: successCount }));
        } else if (successCount > 0) {
            showNotification(tr('dash.bulk.startedPartly', { count: successCount, failed: failCount }), 'info', 5000);
        } else {
            showError(tr('dash.bulk.startFailed', { count: failCount }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 3000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.bulk.startError', { error: (error as Error).message }));
    }
}

async function stopAllProjects(): Promise<void> {
    if (projects.length === 0) {
        showNotification(tr('dash.bulk.noneToStop'), 'info', 3000);
        return;
    }
    
    try {
        // Stop all running projects
        const runningProjects = projects.filter(p => p.status === 'running' || p.status === 'starting');
        
        if (runningProjects.length === 0) {
            showNotification(tr('dash.bulk.allStopped'), 'info', 3000);
            return;
        }
        
        // Show loading overlay
        showLoadingOverlay(tr('dash.bulk.stoppingTitle'), tr('dash.bulk.stoppingCount', { count: runningProjects.length }));
        
        let successCount = 0;
        let failCount = 0;
        
        for (let i = 0; i < runningProjects.length; i++) {
            const project = runningProjects[i];
            if (!project) continue;
            
            // Update progress
            showLoadingOverlay(
                tr('dash.bulk.stoppingTitle'), 
                tr('dash.bulk.stoppingOne', { name: project.name, index: i + 1, total: runningProjects.length })
            );
            
            try {
                const result = await zeltroFor(project.name, 'down', [project.name, '--json-output']);
                if (result.code === 0) {
                    successCount++;
                } else {
                    failCount++;
                    console.error(`Failed to stop ${project.name}:`, result.stderr);
                }
            } catch (error) {
                failCount++;
                console.error(`Error stopping ${project.name}:`, error);
            }
        }
        
        // Hide loading overlay
        hideLoadingOverlay();
        
        if (failCount === 0) {
            showSuccess(tr('dash.bulk.stopped', { count: successCount }));
        } else if (successCount > 0) {
            showNotification(tr('dash.bulk.stoppedPartly', { count: successCount, failed: failCount }), 'info', 5000);
        } else {
            showError(tr('dash.bulk.stopFailed', { count: failCount }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 3000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('dash.bulk.stopError', { error: (error as Error).message }));
    }
}

// Additional GUI functions
async function createNewProject(): Promise<void> {
    console.log('DEBUG: createNewProject called');

    showModal('new-project-modal');
    // The catalogue is loaded when the framework path is chosen, not here —
    // someone heading for the app installer should not wait on it. And the host
    // comes first, because which catalogue to load depends on it.
    await showProjectHostStep();
}

// Make this function available globally immediately
(window as any).createNewProject = createNewProject;

function handleCreateProject(): void {
    console.log('DEBUG: handleCreateProject called');
    submitNewProject().catch(error => {
        console.error('Error creating project:', error);
        showError(tr('dash.newProject.createFailed', { error: error.message }));
    });
}

// Functions made globally available at end of file

// ---------------------------------------------------------------------------
// Version lock step
//
// Reported, never acted on. The GUI and CLI are separate products on separate
// release cycles and their versions are not expected to match, so a difference
// is neither a warning nor a gate — it is just something worth knowing when
// someone files a bug.
//
// Compatibility is handled by per-feature capability probes, which are
// finer-grained than any version comparison and already caught the missing qwen
// support. They answer "can I do this" rather than "are these numbers equal".
// ---------------------------------------------------------------------------

async function showAboutVersions(): Promise<void> {
    const el = document.getElementById('about-version');
    if (!el) return;
    const [gui, cli] = await Promise.all([
        ipcRenderer.invoke('get-gui-version'),
        ipcRenderer.invoke('get-cli-version')
    ]);
    el.textContent = `GUI ${gui} · CLI ${cli}`;
}

// The GUI and the CLI are separate products on separate release cycles, and
// their version numbers are NOT expected to match. They both read 1.0.0-beta.1
// today because that is where they started, not because anything holds them
// together.
//
// So there is deliberately no mismatch warning. A banner that fires during
// ordinary operation is worse than no banner — it trains people to dismiss the
// one that matters. The capability probes (see `get-cli-capabilities`) are the
// real mechanism and always were: asking `ai-set --help` whether qwen exists
// answers "can I do this" rather than "are these numbers equal", and degrades
// one feature at a time instead of all at once.
//
// Both versions are still shown in About, as fact rather than as a problem —
// it is the first thing worth knowing in a bug report.

// ---------------------------------------------------------------------------
// AI agent settings (`zeltro ai-set`)
//
// Saving can INSTALL the agent — ai_set.sh's ensure_ai_agent_installed runs
// `npm install -g` for codex/gemini/opencode and curl installers for
// claude/aider/hermes — so
// this streams rather than spinning silently.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// THEMES
//
// The page itself themes through CSS custom properties, so all this has to do
// is set an attribute. The terminals are the part that needs real work: xterm
// paints ANSI colours from its own palette, not from CSS, so a theme that only
// sets the page leaves terminal output in the previous scheme.
//
// Each theme therefore carries a full 16-colour palette rather than just a
// background and foreground. It matters most in Light: the standard ANSI
// brights assume a dark terminal — bright yellow (#ffff00) and bright white on
// white are invisible — so Light uses darkened variants that stay legible on a
// white background. Everything a build prints (npm warnings in yellow, docker
// progress in cyan, test failures in bright red) goes through these.
// ---------------------------------------------------------------------------
type ThemeName = 'retro' | 'dark' | 'light' | 'matrix' | 'zeltro';

const THEMES: { id: ThemeName; labelKey: string; hintKey: string }[] = [
    { id: 'retro',  labelKey: 'panel.themes.retro',  hintKey: 'panel.themes.retroHint' },
    { id: 'dark',   labelKey: 'panel.themes.dark',   hintKey: 'panel.themes.darkHint' },
    { id: 'light',  labelKey: 'panel.themes.light',  hintKey: 'panel.themes.lightHint' },
    { id: 'matrix', labelKey: 'panel.themes.matrix', hintKey: 'panel.themes.matrixHint' },
    { id: 'zeltro', labelKey: 'panel.themes.zeltro', hintKey: 'panel.themes.zeltroHint' }
];

type XtermTheme = Record<string, string>;

const TERMINAL_THEMES: Record<ThemeName, XtermTheme> = {
    retro: {
        background: '#0b0620', foreground: '#fdf6ff',
        cursor: '#00f0ff', selectionBackground: '#b15cff55',
        black: '#1d0f45', red: '#ff4d8d', green: '#2bff88', yellow: '#ffd23f',
        blue: '#3da9ff', magenta: '#ff2bd6', cyan: '#00f0ff', white: '#d9cdf5',
        brightBlack: '#8a7bb8', brightRed: '#ff7aa8', brightGreen: '#7dffb3',
        brightYellow: '#ffe66d', brightBlue: '#7cc4ff', brightMagenta: '#ff7ae6',
        brightCyan: '#7af8ff', brightWhite: '#ffffff'
    },
    dark: {
        background: '#0d1117', foreground: '#e6edf3',
        cursor: '#60a5fa', selectionBackground: '#818cf855',
        black: '#161b22', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
        blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
        brightBlack: '#8b949e', brightRed: '#ffa198', brightGreen: '#56d364',
        brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd', brightWhite: '#f0f6fc'
    },
    // Solarized-Light-style ANSI: every colour is dark enough to read on white.
    // Using the dark themes' palette here would render yellow and cyan output
    // as near-invisible pastel, which is exactly the "theme looks fine until
    // you run a build" failure worth avoiding.
    light: {
        background: '#ffffff', foreground: '#1f2328',
        cursor: '#0369a1', selectionBackground: '#0369a133',
        // Yellow is the problem colour on white — #ca8a04 measures 2.9:1 and
        // npm/composer warnings are printed in it. Both yellows are shifted a
        // step darker so bright stays visibly brighter than normal and both
        // still clear 3:1.
        black: '#1f2328', red: '#b91c1c', green: '#15803d', yellow: '#854d0e',
        blue: '#1d4ed8', magenta: '#a21caf', cyan: '#0e7490', white: '#57606a',
        brightBlack: '#636c76', brightRed: '#dc2626', brightGreen: '#16a34a',
        brightYellow: '#a16207', brightBlue: '#2563eb', brightMagenta: '#c026d3',
        brightCyan: '#0891b2', brightWhite: '#1f2328'
    },
    matrix: {
        background: '#000600', foreground: '#39ff14',
        cursor: '#39ff14', selectionBackground: '#39ff1444',
        black: '#01210a', red: '#7fff00', green: '#39ff14', yellow: '#9dff5e',
        blue: '#00ff9c', magenta: '#00e676', cyan: '#00ff9c', white: '#c8ffc8',
        brightBlack: '#3f9f5a', brightRed: '#aaff56', brightGreen: '#6bff8f',
        brightYellow: '#c8ffc8', brightBlue: '#5cffc0', brightMagenta: '#5cffa8',
        brightCyan: '#8affd6', brightWhite: '#e8ffe8'
    },
    zeltro: {
        background: '#04081d', foreground: '#e6edff',
        cursor: '#38bdf8', selectionBackground: '#38bdf844',
        black: '#0f1a45', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
        blue: '#38bdf8', magenta: '#a78bfa', cyan: '#67e8f9', white: '#b9c4e0',
        brightBlack: '#9ba6c4', brightRed: '#fca5a5', brightGreen: '#6ee7b7',
        brightYellow: '#fcd34d', brightBlue: '#7dd3fc', brightMagenta: '#c4b5fd',
        brightCyan: '#a5f3fc', brightWhite: '#ffffff'
    }
};

// Exposed so the e2e suite can assert contrast across the whole palette
// rather than eyeballing screenshots. Reading the real table beats the test
// keeping its own copy, which would pass while the app shipped bad colours.
(window as any).__terminalThemes = TERMINAL_THEMES;

const THEME_STORAGE_KEY = 'zeltro-gui-theme';
let currentTheme: ThemeName = 'retro';

function terminalThemeFor(name: ThemeName): XtermTheme {
    return TERMINAL_THEMES[name] || TERMINAL_THEMES.retro;
}

function isThemeName(v: string | null): v is ThemeName {
    return !!v && THEMES.some(t => t.id === v);
}

// ---------------------------------------------------------------------------
// THEME BACKGROUNDS
//
// Each theme has its own backdrop. Light's shapes are plain CSS. Retro,
// Matrix, Zeltro and Dark move, so they share one canvas fixed behind the
// app, and each gets a painter. It is drawn at a low frame rate,
// stops while the window is hidden, and draws one still frame for anyone who
// has asked their system for reduced motion.
// ---------------------------------------------------------------------------

interface BgPainter {
    fps: number;
    /** Called on start and on every resize, in CSS pixels. */
    init(w: number, h: number): void;
    frame(ctx: CanvasRenderingContext2D, w: number, h: number, t: number): void;
    /** Frames to run up front for the still version, so it is not empty. */
    warmup?: number;
}

let bgCanvas: HTMLCanvasElement | null = null;
let bgCtx: CanvasRenderingContext2D | null = null;
let bgPainter: BgPainter | null = null;
let bgRaf = 0;
let bgLast = 0;
let bgSize = { w: 0, h: 0 };

function reducedMotion(): boolean {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

function sizeBackground(): void {
    if (!bgCanvas || !bgCtx) return;
    const dpr = window.devicePixelRatio || 1;
    bgSize = { w: window.innerWidth, h: window.innerHeight };
    bgCanvas.width = Math.round(bgSize.w * dpr);
    bgCanvas.height = Math.round(bgSize.h * dpr);
    bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bgPainter?.init(bgSize.w, bgSize.h);
}

function stopThemeBackground(): void {
    if (bgRaf) cancelAnimationFrame(bgRaf);
    bgRaf = 0;
    bgPainter = null;
    if (bgCanvas) bgCanvas.style.display = 'none';
}

function startThemeBackground(theme: string): void {
    stopThemeBackground();
    const painter = BG_PAINTERS[theme];
    if (!painter) return;

    if (!bgCanvas) {
        bgCanvas = document.createElement('canvas');
        bgCanvas.id = 'theme-bg';
        bgCanvas.setAttribute('aria-hidden', 'true');
        bgCanvas.dataset.testid = 'theme-bg';
        document.body.prepend(bgCanvas);
        bgCtx = bgCanvas.getContext('2d');
        window.addEventListener('resize', () => { if (bgPainter) sizeBackground(); });
        // Hidden means nothing to look at: stop drawing, then carry on.
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) { if (bgRaf) cancelAnimationFrame(bgRaf); bgRaf = 0; }
            else if (bgPainter && !bgRaf && !reducedMotion()) bgRaf = requestAnimationFrame(bgLoop);
        });
    }
    bgPainter = painter;
    bgCanvas.dataset.theme = theme;
    bgCanvas.style.display = 'block';
    sizeBackground();

    if (reducedMotion()) {
        // A still, but a full one: run the painter forward so the rain has
        // fallen and the stars are out, then stop.
        for (let i = 0; i < (painter.warmup || 1); i++) painter.frame(bgCtx!, bgSize.w, bgSize.h, i * 1000 / painter.fps);
        return;
    }
    bgLast = 0;
    bgRaf = requestAnimationFrame(bgLoop);
}

function bgLoop(t: number): void {
    if (!bgPainter || !bgCtx) return;
    bgRaf = requestAnimationFrame(bgLoop);
    // A low, fixed rate. A backdrop at 60fps behind a terminal is work nobody
    // sees, and the terminal is what should get the frames.
    if (t - bgLast < 1000 / bgPainter.fps) return;
    bgLast = t;
    bgPainter.frame(bgCtx, bgSize.w, bgSize.h, t);
}

// --- Matrix: digital rain ---------------------------------------------------

// Half-width katakana is the look, but only where a font has it. Where one
// does not, every glyph is the same box, so draw one and compare it with a
// character no font has.
function glyphsRender(sample: string): boolean {
    try {
        const c = document.createElement('canvas');
        c.width = 40; c.height = 40;
        const x = c.getContext('2d')!;
        const draw = (ch: string) => {
            x.clearRect(0, 0, 40, 40);
            x.font = '28px monospace';
            x.fillText(ch, 4, 30);
            return x.getImageData(0, 0, 40, 40).data.join(',');
        };
        return draw(sample) !== draw('\u{10FFFD}');
    } catch {
        return false;
    }
}

const MATRIX_KATAKANA = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ';
const MATRIX_FALLBACK = '0123456789ABCDEFZ:.=*+-<>|¦';

const matrixPainter: BgPainter = (() => {
    const size = 16;
    let glyphs: string[] = [];
    let drops: number[] = [];
    let speeds: number[] = [];
    return {
        fps: 18,
        warmup: 140,
        init(w: number, h: number) {
            if (!glyphs.length) {
                glyphs = [...(glyphsRender('ｱ') ? MATRIX_KATAKANA : '') + MATRIX_FALLBACK];
            }
            const cols = Math.ceil(w / size);
            // Staggered starts, so the first second is not one flat curtain.
            drops = Array.from({ length: cols }, () => -Math.random() * (h / size) * 1.5);
            speeds = Array.from({ length: cols }, () => 0.45 + Math.random() * 0.7);
            if (bgCtx) { bgCtx.fillStyle = '#000600'; bgCtx.fillRect(0, 0, w, h); }
        },
        frame(ctx, w, h) {
            // Not a clear: a translucent wash, which is what leaves the trails.
            ctx.fillStyle = 'rgba(0, 6, 0, 0.14)';
            ctx.fillRect(0, 0, w, h);
            ctx.font = `${size}px monospace`;
            ctx.textBaseline = 'top';
            for (let i = 0; i < drops.length; i++) {
                const y = Math.floor(drops[i]!) * size;
                if (y >= 0) {
                    const ch = glyphs[(Math.random() * glyphs.length) | 0]!;
                    // The leading glyph is nearly white; the one behind it
                    // turns green and fades with the wash.
                    ctx.fillStyle = '#39ff14';
                    ctx.fillText(glyphs[(Math.random() * glyphs.length) | 0]!, i * size, y - size);
                    ctx.fillStyle = '#d7ffd7';
                    ctx.fillText(ch, i * size, y);
                }
                drops[i]! += speeds[i]!;
                if (y > h && Math.random() > 0.975) drops[i] = -Math.random() * 20;
            }
        }
    };
})();

// --- Zeltro: glitching blocks -------------------------------------------------

const zeltroPainter: BgPainter & { glitchNow(): void } = (() => {
    interface Block { x: number; y: number; w: number; h: number; color: string; alpha: number; kind: number; vx: number; }
    let blocks: Block[] = [];
    let glitchUntil = 0;
    let nextGlitch = 0;
    let bands: Array<{ y: number; h: number; dx: number }> = [];
    // The theme's own accents: cyan and sky, then violet, pink, amber and
    // emerald. Blues outnumber the rest so it still reads as Zeltro.
    const colors = ['56, 189, 248', '103, 232, 249', '56, 189, 248', '103, 232, 249',
                    '167, 139, 250', '244, 114, 182', '251, 191, 36', '52, 211, 153'];
    const snap = (n: number) => Math.round(n / 8) * 8;
    return {
        fps: 24,
        warmup: 1,
        init(w: number, h: number) {
            const count = Math.max(24, Math.round((w * h) / 26000));
            blocks = Array.from({ length: count }, () => {
                const wide = Math.random() < 0.3;
                return {
                    x: snap(Math.random() * w), y: snap(Math.random() * h),
                    w: snap(wide ? 80 + Math.random() * 260 : 16 + Math.random() * 90),
                    h: snap(wide ? 8 + Math.random() * 24 : 16 + Math.random() * 90),
                    color: colors[(Math.random() * colors.length) | 0]!,
                    alpha: 0.05 + Math.random() * 0.12,
                    kind: Math.random(),           // filled / outline / scanlined
                    vx: (Math.random() - 0.5) * 0.25
                };
            });
        },
        frame(ctx, w, h, t) {
            ctx.fillStyle = '#04081d';
            ctx.fillRect(0, 0, w, h);

            const drawBlocks = (dx = 0, tint?: string, boost = 1) => {
                for (const b of blocks) {
                    const c = tint || b.color;
                    const a = Math.min(1, b.alpha * boost);
                    if (b.kind < 0.55) {
                        ctx.fillStyle = `rgba(${c}, ${a})`;
                        ctx.fillRect(b.x + dx, b.y, b.w, b.h);
                    } else if (b.kind < 0.8) {
                        ctx.strokeStyle = `rgba(${c}, ${Math.min(1, a * 2)})`;
                        ctx.lineWidth = 1;
                        ctx.strokeRect(b.x + dx + 0.5, b.y + 0.5, b.w - 1, b.h - 1);
                    } else {
                        ctx.fillStyle = `rgba(${c}, ${Math.min(1, a * 1.6)})`;
                        for (let yy = b.y; yy < b.y + b.h; yy += 4) ctx.fillRect(b.x + dx, yy, b.w, 1);
                    }
                }
            };

            for (const b of blocks) {
                b.x += b.vx;
                if (b.x > w) b.x = -b.w;
                if (b.x + b.w < 0) b.x = w;
            }
            drawBlocks();

            // Now and then, for a fraction of a second, it glitches: an RGB
            // split, a few horizontal slices knocked sideways, and a spray of
            // dead pixels. Rare and brief, or it stops being a surprise and
            // starts being a flicker.
            if (!nextGlitch) nextGlitch = t + 1500 + Math.random() * 3000;
            if (t > nextGlitch) {
                glitchUntil = t + 90 + Math.random() * 220;
                nextGlitch = t + 1800 + Math.random() * 4200;
                bands = Array.from({ length: 2 + ((Math.random() * 4) | 0) }, () => ({
                    y: Math.random() * h, h: 4 + Math.random() * 40, dx: (Math.random() - 0.5) * 80
                }));
            }
            if (t < glitchUntil) {
                // Loud enough to read as a glitch: at the blocks' own faint
                // alpha the split was invisible on navy.
                ctx.globalCompositeOperation = 'lighter';
                drawBlocks(-4, '255, 0, 128', 3.5);
                drawBlocks(4, '0, 255, 255', 3.5);
                ctx.globalCompositeOperation = 'source-over';
                const canvas = ctx.canvas;
                const dpr = canvas.width / w;
                for (const band of bands) {
                    ctx.drawImage(canvas, 0, band.y * dpr, canvas.width, band.h * dpr, band.dx, band.y, w, band.h);
                    // The tear itself: a thin bright edge and a tinted wash.
                    ctx.fillStyle = `rgba(${colors[(Math.random() * colors.length) | 0]}, 0.12)`;
                    ctx.fillRect(0, band.y, w, band.h);
                    ctx.fillStyle = 'rgba(230, 237, 255, 0.35)';
                    ctx.fillRect(Math.max(0, band.dx), band.y, w * (0.2 + Math.random() * 0.6), 1);
                }
                for (let i = 0; i < 60; i++) {
                    const size = 4 + ((Math.random() * 3) | 0) * 4;
                    ctx.fillStyle = `rgba(${colors[(Math.random() * colors.length) | 0]}, ${0.35 + Math.random() * 0.5})`;
                    ctx.fillRect(snap(Math.random() * w), snap(Math.random() * h), size, size);
                }
            }

            // Faint scanlines over everything, always.
            ctx.fillStyle = 'rgba(255, 255, 255, 0.018)';
            for (let y = 0; y < h; y += 3) ctx.fillRect(0, y, w, 1);
        },
        // For the suite and for screenshots: glitch on the next frame.
        glitchNow() { nextGlitch = 1; }
    };
})();

// --- Dark: a night sky ------------------------------------------------------
//
// Dark is the theme for getting out of the way, so its surprise is a quiet
// one: a sky that barely moves, stars that breathe, and once in a while — not
// often — a shooting star.

const darkPainter: BgPainter = (() => {
    interface Star { x: number; y: number; r: number; depth: number; phase: number; speed: number; hue: string; }
    let stars: Star[] = [];
    let nebula: HTMLCanvasElement | null = null;
    let meteor: { x: number; y: number; vx: number; vy: number; life: number } | null = null;
    let nextMeteor = 0;
    return {
        fps: 24,
        warmup: 1,
        init(w: number, h: number) {
            const count = Math.round((w * h) / 5200);
            const hues = ['230, 237, 243', '200, 220, 255', '255, 236, 210', '190, 210, 255'];
            stars = Array.from({ length: count }, () => {
                const depth = Math.random();
                return {
                    x: Math.random() * w, y: Math.random() * h,
                    r: 0.3 + depth * 1.1, depth,
                    phase: Math.random() * Math.PI * 2, speed: 0.4 + Math.random() * 1.6,
                    hue: hues[(Math.random() * hues.length) | 0]!
                };
            });
            // The haze is drawn once and reused, not recomputed every frame.
            nebula = document.createElement('canvas');
            nebula.width = w; nebula.height = h;
            const n = nebula.getContext('2d')!;
            n.fillStyle = '#0d1117';
            n.fillRect(0, 0, w, h);
            const haze = (x: number, y: number, r: number, rgb: string, a: number) => {
                const g = n.createRadialGradient(x, y, 0, x, y, r);
                g.addColorStop(0, `rgba(${rgb}, ${a})`);
                g.addColorStop(1, `rgba(${rgb}, 0)`);
                n.fillStyle = g;
                n.fillRect(0, 0, w, h);
            };
            haze(w * 0.78, h * 0.22, Math.max(w, h) * 0.45, '79, 70, 229', 0.10);
            haze(w * 0.18, h * 0.8, Math.max(w, h) * 0.4, '20, 184, 166', 0.06);
            haze(w * 0.5, h * 0.55, Math.max(w, h) * 0.3, '129, 140, 248', 0.04);
        },
        frame(ctx, w, h, t) {
            if (nebula) ctx.drawImage(nebula, 0, 0, w, h);
            for (const s of stars) {
                // Nearer stars drift a touch faster: a little parallax.
                s.x -= 0.02 + s.depth * 0.06;
                if (s.x < -2) s.x = w + 2;
                const twinkle = 0.55 + 0.45 * Math.sin(s.phase + t / 1000 * s.speed);
                ctx.fillStyle = `rgba(${s.hue}, ${(0.25 + s.depth * 0.55) * twinkle})`;
                ctx.beginPath();
                ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
                ctx.fill();
            }

            if (!nextMeteor) nextMeteor = t + 6000 + Math.random() * 12000;
            if (!meteor && t > nextMeteor) {
                const speed = 9 + Math.random() * 6;
                const angle = Math.PI * (0.12 + Math.random() * 0.12);
                meteor = { x: w * (0.3 + Math.random() * 0.7), y: -20, vx: -Math.cos(angle) * speed,
                           vy: Math.sin(angle) * speed, life: 1 };
                nextMeteor = t + 25000 + Math.random() * 35000;
            }
            if (meteor) {
                const tail = 18;
                const g = ctx.createLinearGradient(meteor.x, meteor.y,
                    meteor.x - meteor.vx * tail, meteor.y - meteor.vy * tail);
                g.addColorStop(0, `rgba(235, 242, 255, ${0.9 * meteor.life})`);
                g.addColorStop(1, 'rgba(235, 242, 255, 0)');
                ctx.strokeStyle = g;
                ctx.lineWidth = 1.6;
                ctx.lineCap = 'round';
                ctx.beginPath();
                ctx.moveTo(meteor.x, meteor.y);
                ctx.lineTo(meteor.x - meteor.vx * tail, meteor.y - meteor.vy * tail);
                ctx.stroke();
                meteor.x += meteor.vx;
                meteor.y += meteor.vy;
                meteor.life -= 0.012;
                if (meteor.life <= 0 || meteor.y > h + 40 || meteor.x < -200) meteor = null;
            }
        }
    };
})();

// --- Retro: an outrun sunset ---------------------------------------------------
//
// The synthwave postcard: a striped sun sinking behind a mountain range, and a
// neon grid floor rushing toward you. The sky, the sun's glow and the mountains
// never change, so they are drawn once; each frame only moves the sun's
// stripes and the grid.

const retroPainter: BgPainter = (() => {
    let backdrop: HTMLCanvasElement | null = null;   // sky, stars, sun glow
    let ridge: HTMLCanvasElement | null = null;      // mountains, transparent
    let sun: HTMLCanvasElement | null = null;        // scratch for the sun
    let horizon = 0;
    let sunR = 0;
    const layer = (w: number, h: number) => {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
        return c;
    };
    return {
        fps: 30,
        warmup: 1,
        init(w: number, h: number) {
            horizon = Math.round(h * 0.6);
            sunR = Math.min(w, h) * 0.2;

            backdrop = layer(w, h);
            const b = backdrop.getContext('2d')!;
            const sky = b.createLinearGradient(0, 0, 0, horizon);
            sky.addColorStop(0, '#07031a');
            sky.addColorStop(0.55, '#1a0838');
            sky.addColorStop(1, '#4b0d5e');
            b.fillStyle = sky;
            b.fillRect(0, 0, w, horizon);
            // A handful of stars, fading out toward the horizon glow.
            for (let i = 0; i < (w * horizon) / 7000; i++) {
                const y = Math.random() * horizon * 0.8;
                b.fillStyle = `rgba(255, 240, 255, ${0.15 + Math.random() * 0.5 * (1 - y / horizon)})`;
                b.fillRect(Math.random() * w, y, Math.random() < 0.15 ? 2 : 1, Math.random() < 0.15 ? 2 : 1);
            }
            const glow = b.createRadialGradient(w / 2, horizon, 0, w / 2, horizon, sunR * 3.2);
            glow.addColorStop(0, 'rgba(255, 43, 214, 0.45)');
            glow.addColorStop(0.4, 'rgba(177, 92, 255, 0.18)');
            glow.addColorStop(1, 'rgba(177, 92, 255, 0)');
            b.fillStyle = glow;
            b.fillRect(0, 0, w, horizon);

            // Two ranges, the far one lighter, each with a neon rim.
            ridge = layer(w, horizon);
            const r = ridge.getContext('2d')!;
            const range = (fill: string, rim: string, peak: number, seed: number) => {
                const pts: Array<[number, number]> = [[0, horizon]];
                let x = 0;
                let rnd = seed;
                const next = () => { rnd = (rnd * 9301 + 49297) % 233280; return rnd / 233280; };
                while (x < w) {
                    x += 40 + next() * 110;
                    // A valley in the middle for the sun to set into; the
                    // peaks rise toward the edges.
                    const valley = 0.3 + 0.7 * Math.min(1, Math.abs(x - w / 2) / (w * 0.28));
                    pts.push([x, horizon - (0.25 + next() * 0.75) * peak * valley]);
                }
                pts.push([w, horizon]);
                r.beginPath();
                r.moveTo(0, horizon);
                for (const [px, py] of pts) r.lineTo(px, py);
                r.closePath();
                r.fillStyle = fill;
                r.fill();
                r.strokeStyle = rim;
                r.lineWidth = 1.5;
                r.beginPath();
                pts.slice(1, -1).forEach(([px, py], i) => (i ? r.lineTo(px, py) : r.moveTo(px, py)));
                r.stroke();
            };
            range('#2c0f5c', 'rgba(255, 43, 214, 0.55)', h * 0.16, 7);
            range('#150733', 'rgba(0, 240, 255, 0.5)', h * 0.09, 13);

            sun = layer(sunR * 2, sunR * 2);
        },
        frame(ctx, w, h, t) {
            if (!backdrop || !ridge || !sun) return;
            ctx.drawImage(backdrop, 0, 0, w, h);

            // The sun, cut into bands that slide down and thicken toward the
            // horizon. Cut on its own canvas: cutting on the main one would
            // punch through the sky too.
            const s = sun.getContext('2d')!;
            const d = sunR * 2;
            s.globalCompositeOperation = 'source-over';
            s.clearRect(0, 0, d, d);
            const face = s.createLinearGradient(0, 0, 0, d);
            face.addColorStop(0, '#ffe66d');
            face.addColorStop(0.45, '#ff9f1c');
            face.addColorStop(0.75, '#ff2bd6');
            face.addColorStop(1, '#b15cff');
            s.fillStyle = face;
            s.beginPath();
            s.arc(sunR, sunR, sunR, 0, Math.PI * 2);
            s.fill();
            s.globalCompositeOperation = 'destination-out';
            const spacing = d * 0.085;
            const slide = ((t / 90) % spacing);
            for (let y = d * 0.38 + slide - spacing; y < d; y += spacing) {
                const depth = (y - d * 0.38) / (d * 0.62);
                if (depth < 0) continue;
                s.fillRect(0, y, d, 1 + depth * spacing * 0.55);
            }
            // drawImage places by the top-left corner: this puts the sun's
            // centre a little over half a radius above the horizon, so the
            // striped lower half is what shows above the valley.
            ctx.drawImage(sun, w / 2 - sunR, horizon - sunR * 1.55);

            ctx.drawImage(ridge, 0, 0, w, horizon);

            // The floor.
            const floor = ctx.createLinearGradient(0, horizon, 0, h);
            floor.addColorStop(0, '#1a0838');
            floor.addColorStop(1, '#07031a');
            ctx.fillStyle = floor;
            ctx.fillRect(0, horizon, w, h - horizon);

            const drawGrid = (width: number, alpha: number) => {
                ctx.lineWidth = width;
                ctx.strokeStyle = `rgba(255, 43, 214, ${alpha})`;
                ctx.beginPath();
                // Receding lines, all meeting at the vanishing point.
                const spread = w / 9;
                for (let i = -14; i <= 14; i++) {
                    ctx.moveTo(w / 2 + i * spread * 0.06, horizon);
                    ctx.lineTo(w / 2 + i * spread * 1.6, h);
                }
                // Crossing lines, bunched at the horizon and spreading as they
                // come closer: the rush toward you.
                const rows = 18;
                const phase = (t / 1400) % 1;
                for (let k = 0; k < rows; k++) {
                    const p = (k + phase) / rows;
                    const y = horizon + (h - horizon) * Math.pow(p, 2.2);
                    ctx.moveTo(0, y);
                    ctx.lineTo(w, y);
                }
                ctx.stroke();
            };
            // A wide faint pass under a thin bright one reads as glow, at a
            // fraction of what shadowBlur costs per frame.
            drawGrid(4, 0.12);
            drawGrid(1.2, 0.75);

            // Haze where the floor meets the sky, and the horizon line itself.
            const haze = ctx.createLinearGradient(0, horizon, 0, horizon + (h - horizon) * 0.25);
            haze.addColorStop(0, 'rgba(75, 13, 94, 0.95)');
            haze.addColorStop(1, 'rgba(75, 13, 94, 0)');
            ctx.fillStyle = haze;
            ctx.fillRect(0, horizon, w, (h - horizon) * 0.25);
            ctx.fillStyle = 'rgba(255, 43, 214, 0.9)';
            ctx.fillRect(0, horizon - 1, w, 2);
        }
    };
})();

const BG_PAINTERS: Record<string, BgPainter> = {
    retro: retroPainter,
    matrix: matrixPainter,
    zeltro: zeltroPainter,
    dark: darkPainter
};

function applyTheme(name: ThemeName, persist = true): void {
    currentTheme = name;
    document.documentElement.setAttribute('data-theme', name);
    startThemeBackground(name);
    if (persist) {
        try { localStorage.setItem(THEME_STORAGE_KEY, name); } catch { /* private mode */ }
    }

    // Repaint live terminals. Without this a theme switch leaves every open
    // session on the old palette until it is closed and reopened, which reads
    // as "the theme didn't apply" when the terminal is the visible pane.
    for (const session of terminalSessions.values()) {
        try { session.term.options.theme = terminalThemeFor(name); } catch { /* disposed */ }
    }

    document.querySelectorAll<HTMLElement>('[data-theme-option]').forEach(el => {
        el.classList.toggle('active', el.dataset.themeOption === name);
    });
}

function loadTheme(): void {
    let saved: string | null = null;
    try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* ignore */ }
    applyTheme(isThemeName(saved) ? saved : 'retro', false);
}

function renderThemePicker(): void {
    const host = document.getElementById('theme-picker');
    if (!host) return;
    host.innerHTML = THEMES.map(t => `
        <button class="theme-swatch" data-theme-option="${t.id}"
                data-testid="theme-${t.id}" onclick="selectTheme('${t.id}')"
                title="${tr(t.hintKey)}">
            <span class="theme-swatch-preview theme-preview-${t.id}">
                <span class="tsp-bar"></span><span class="tsp-bar"></span><span class="tsp-bar"></span>
            </span>
            <span class="theme-swatch-label">${tr(t.labelKey)}</span>
        </button>
    `).join('');
    applyTheme(currentTheme, false);
}

function selectTheme(name: string): void {
    if (isThemeName(name)) applyTheme(name);
}

// Which fields each agent actually uses, from `zeltro ai-set --help` and the
// CLI's endpoint table. `--api-base` is no longer aider-only: Zeltro passes it
// to whichever env var each agent CLI reads. gemini has no endpoint at all
// (Google account auth), and claude needs an ANTHROPIC-compatible proxy rather
// than a raw Ollama URL — worth saying, or people point it at :11434 and it fails.
const AI_AGENT_RULES: Record<string, {
    modelRequired: boolean;
    keyRequired: boolean;
    apiBase: boolean;
    // True when talking to the vendor is the normal case, so the endpoint is
    // an advanced option rather than a field waiting to be filled in.
    apiBaseAdvanced?: boolean;
    /** An i18n key, or '' for none. */
    apiBaseNoteKey: string;
    // Which known-good endpoints make sense for this agent's wire format.
    endpoints?: string[];
    minNode?: number;
    // Model optional against the vendor, but needed once an endpoint is set:
    // a bare server has no default model to fall back on.
    modelRequiredWithBase?: boolean;
    /** Shown under the model field: provider/model, or the server's own name. */
    modelFormat?: boolean;
    /** An i18n key for what the installer needs that Node doesn't cover. */
    prereqKey?: string;
}> = {
    claude: { modelRequired: false, keyRequired: false, apiBase: true, apiBaseAdvanced: true,
              apiBaseNoteKey: 'panel.aiEditor.noteAnthropicCompatible', endpoints: ['openrouter-anthropic', 'ollama-anthropic'] },
    codex:  { modelRequired: false, keyRequired: false, apiBase: true,
              apiBaseNoteKey: 'panel.aiEditor.noteOpenAiCompatible', endpoints: ['ollama', 'lmstudio', 'openrouter'] },
    gemini: { modelRequired: false, keyRequired: false, apiBase: false,
              apiBaseNoteKey: '' },
    // Antigravity CLI, Google's replacement for Gemini CLI: a Google account
    // signed in inside agy, or a Gemini API key; no custom endpoint.
    agy:    { modelRequired: false, keyRequired: false, apiBase: false,
              apiBaseNoteKey: '' },
    qwen:   { modelRequired: true,  keyRequired: false, apiBase: true,
              apiBaseNoteKey: 'panel.aiEditor.noteOpenAiCompatible',
              endpoints: ['ollama', 'lmstudio', 'openrouter'], minNode: 22 },
    aider:  { modelRequired: true,  keyRequired: true,  apiBase: true,
              apiBaseNoteKey: 'panel.aiEditor.noteOpenAiCompatible', endpoints: ['ollama', 'lmstudio', 'openrouter'] },
    // Both sign in on their own (`opencode auth login`, `hermes auth`) or take
    // a key, and address models as provider/model when no endpoint is set.
    opencode: { modelRequired: false, modelRequiredWithBase: true, keyRequired: false, apiBase: true, apiBaseAdvanced: true,
              apiBaseNoteKey: 'panel.aiEditor.noteOpenAiCompatible', endpoints: ['ollama', 'lmstudio', 'openrouter'],
              modelFormat: true, minNode: 18 },
    hermes: { modelRequired: false, modelRequiredWithBase: true, keyRequired: false, apiBase: true, apiBaseAdvanced: true,
              apiBaseNoteKey: 'panel.aiEditor.noteOpenAiCompatible', endpoints: ['ollama', 'lmstudio', 'openrouter'],
              modelFormat: true, prereqKey: 'panel.aiEditor.prereqHermes' }
};

function modelNeeded(agent: string, apiBase: string): boolean {
    const rules = AI_AGENT_RULES[agent];
    // A local server (Ollama, LM Studio) has no default model: name one.
    return Boolean(rules?.modelRequired || (rules?.modelRequiredWithBase && apiBase.trim()) || isLocalEndpoint(apiBase));
}

// The parts of the model field that depend on the endpoint as well as the
// agent, so typing an endpoint updates them without a model lookup per key.
function refreshModelRequirement(): void {
    const agent = (document.getElementById('ai-agent') as HTMLSelectElement)?.value || '';
    const apiBase = (document.getElementById('ai-api-base') as HTMLInputElement)?.value || '';
    const rules = AI_AGENT_RULES[agent];
    // OpenRouter as the endpoint: its own sign-in can fill the key.
    const orSignIn = document.getElementById('ai-openrouter-signin');
    if (orSignIn) orSignIn.style.display = editingAuth === 'endpoint' && /(^|\/\/)openrouter\.ai\//i.test(apiBase.trim()) ? '' : 'none';
    const modelReq = document.getElementById('ai-model-req');
    if (modelReq) modelReq.textContent = modelNeeded(agent, apiBase) ? tr('common.required') : tr('common.optional');
    const format = document.getElementById('ai-model-format');
    if (format) {
        format.textContent = rules?.modelFormat
            ? tr(apiBase.trim() ? 'panel.aiEditor.modelFormatEndpoint' : 'panel.aiEditor.modelFormatProvider')
            : '';
        format.style.display = rules?.modelFormat ? '' : 'none';
    }
}

// Endpoints worth not having to remember. These fill the URL field and, where
// the service wants a placeholder token rather than a real key, the key field.
// They deliberately do NOT touch the agent: the previous Preset dropdown did,
// which meant picking a model host silently reassigned the agent above it.
const AI_ENDPOINTS: Record<string, { label: string; url: string; key?: string }> = {
    ollama:     { label: 'Ollama',     url: 'http://localhost:11434/v1', key: 'ollama' },
    lmstudio:   { label: 'LM Studio',  url: 'http://localhost:1234/v1',  key: 'local' },
    openrouter: { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
    // Claude Code speaks Anthropic's format, which OpenRouter serves at /api,
    // and Ollama 0.14 and later at its root (zeltro-cli docs/guide/cheap-models.md).
    'openrouter-anthropic': { label: 'OpenRouter', url: 'https://openrouter.ai/api' },
    'ollama-anthropic': { label: 'Ollama', url: 'http://localhost:11434', key: 'ollama' }
};

function isLocalEndpoint(url: string): boolean {
    return /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(url || '');
}

function renderEndpointPresets(agent: string): void {
    const host = document.getElementById('ai-endpoint-presets');
    if (!host) return;

    const keys = (AI_AGENT_RULES[agent]?.endpoints || []).filter((k) => AI_ENDPOINTS[k]);
    host.innerHTML = keys.map((k) => {
        const e = AI_ENDPOINTS[k]!;
        return `<button type="button" class="endpoint-chip" data-testid="endpoint-${k}"
                        onclick="applyEndpoint('${k}')" title="${escapeHtml(e.url)}">${escapeHtml(e.label)}</button>`;
    }).join('');
    host.style.display = keys.length ? 'flex' : 'none';
}

async function applyEndpoint(key: string): Promise<void> {
    const preset = AI_ENDPOINTS[key];
    if (!preset) return;

    (document.getElementById('ai-api-base') as HTMLInputElement).value = preset.url;

    // Only fill a key the service treats as a placeholder, and only over a
    // blank field — overwriting a real key the user typed would be worse than
    // leaving them to paste it again.
    const keyInput = document.getElementById('ai-api-key') as HTMLInputElement;
    if (preset.key && keyInput && !keyInput.value) keyInput.value = preset.key;

    await onAiAgentChange();
}

// "Sign in with OpenRouter": the browser signs in on openrouter.ai and main
// hands back a key on the person's own account, which fills the key field.
// Saving the form then sets it up like any pasted key.
async function signInOpenRouter(): Promise<void> {
    const note = document.getElementById('ai-openrouter-note');
    const btn = document.querySelector('[data-testid="ai-openrouter-signin-btn"]') as HTMLButtonElement | null;
    if (note) note.textContent = tr('panel.aiEditor.openrouterWaiting');
    if (btn) btn.disabled = true;
    let result: { ok: boolean; key?: string; reason?: string } = { ok: false, reason: 'ipc' };
    try { result = await ipcRenderer.invoke('openrouter-sign-in'); } catch { /* reported below */ }
    if (btn) btn.disabled = false;
    if (result.reason === 'replaced') return;
    track('openrouter_sign_in', result.ok ? { result: 'ok' } : { result: 'failed', reason: result.reason || 'unknown' });
    if (result.ok && result.key) {
        const keyInput = document.getElementById('ai-api-key') as HTMLInputElement | null;
        if (keyInput) keyInput.value = result.key;
        if (note) note.textContent = tr('panel.aiEditor.openrouterDone');
        void refreshModelOptions((document.getElementById('ai-api-base') as HTMLInputElement)?.value || '');
    } else if (note) {
        note.textContent = tr(result.reason === 'declined' ? 'panel.aiEditor.openrouterDeclined' : 'panel.aiEditor.openrouterFailed');
    }
}

function debugAiState(state: any): void {
    console.log('ai-set now reports:', JSON.stringify(state));
}

// Cached per session; the installed CLI does not change underneath us.
let cliCaps: { qwen: boolean; opencode: boolean; hermes: boolean; clearableEndpoint: boolean; unattended: boolean } =
    { qwen: true, opencode: true, hermes: true, clearableEndpoint: true, unattended: false };

// Settings is now the single entry point; the AI form is one tab inside it.
// `showAiSettings()` is kept as an alias rather than removed — it is referenced
// from the first-run prompt and from tests, and there is no reason to break
// those to rename a button.

// ---------------------------------------------------------------------------
// SSH host profiles
//
// Edited here, stored and used by the main process. No secrets: a profile holds
// a path to a private key, never a key and never a password.
// ---------------------------------------------------------------------------

interface SshCredential {
    id: string;
    label: string;
    user: string;
    authType: 'key' | 'password';
    keyPath?: string;
    /** Whether a secret is stored. Never the secret — that stays in main. */
    hasSecret?: boolean;
    /** A newly typed password, sent once on save and then forgotten. */
    newSecret?: string;
    /** Explicitly remove a stored secret, as distinct from not changing it. */
    clearSecret?: boolean;
}

interface SshProfile {
    id: string;
    label: string;
    host: string;
    port: number;
    credentialId?: string;
    user?: string;
    keyPath?: string;
    // Filled in by the connection test, editable. Not fixed: script installers
    // use /usr/local/bin, the .deb uses /usr/bin.
    zeltroPath?: string;
}

let sshProfiles: SshProfile[] = [];
let sshCredentials: SshCredential[] = [];
// Whether the store has been read yet. Saving before it has been is how an
// empty in-memory list gets written over a real configuration — and the write
// looks entirely successful, so nothing reports it.
let sshStoreLoaded = false;
// What the platform's secret storage actually is, so the UI can say so rather
// than implying a protection the machine may not provide.
let sshEncryption = { available: false, backend: 'unknown' };
// Keyed by profile id so a result belongs to the row that produced it — a
// single shared status line would attribute a slow host's failure to whichever
// row was tested last.
let sshTestResults: Record<string, { ok: boolean; stage: string; detail: string; testing?: boolean; missing?: boolean }> = {};
// What an install on each host has printed so far; kept apart from the cards,
// which are re-rendered wholesale.
const sshInstallLogs: Record<string, string> = {};

async function loadSshProfiles(): Promise<void> {
    const store = await ipcRenderer.invoke('get-ssh-store');
    sshProfiles = store?.hosts || [];
    sshCredentials = store?.credentials || [];
    sshEncryption = store?.encryption || { available: false, backend: 'unknown' };
    sshStoreLoaded = true;
}

async function persistSshProfiles(): Promise<void> {
    // Never write what has not been read. Both lists start empty, so a save
    // that beats the initial load replaces every host and credential with
    // nothing — and reports success while doing it.
    if (!sshStoreLoaded) {
        console.warn('Refusing to save SSH settings before they have been loaded');
        return;
    }

    const result = await ipcRenderer.invoke('save-ssh-store',
        { credentials: sshCredentials, hosts: sshProfiles });
    if (!result.success) { showError(tr('panel.ssh.saveFailed', { error: result.error })); return; }

    // Re-read so a just-typed password becomes "stored" rather than lingering
    // in the renderer, and so hasSecret reflects what is actually on disk.
    await loadSshProfiles();
}

// --- Credentials -----------------------------------------------------------

function renderSshCredentials(): void {
    const host = document.getElementById('ssh-credential-list');
    if (!host) return;

    if (sshCredentials.length === 0) {
        host.innerHTML = `<p class="app-list-empty">${tr('panel.ssh.noProfiles')}</p>`;
    } else {
        host.innerHTML = sshCredentials.map((c, i) => `
            <div class="ssh-profile" data-testid="cred-${i}">
                <div class="form-group">
                    <label>${tr('panel.ssh.name')}</label>
                    <input type="text" value="${escapeHtml(c.label)}" data-testid="cred-label-${i}"
                           oninput="updateSshCredential(${i}, 'label', this.value)"
                           placeholder="${tr('panel.ssh.credNamePlaceholder')}">
                </div>
                <div class="ssh-row">
                    <div class="form-group">
                        <label>${tr('panel.ssh.username')}</label>
                        <input type="text" value="${escapeHtml(c.user)}" data-testid="cred-user-${i}"
                               oninput="updateSshCredential(${i}, 'user', this.value)">
                    </div>
                    <div class="form-group">
                        <label>${tr('panel.ssh.authentication')}</label>
                        <select data-testid="cred-auth-${i}"
                                onchange="updateSshCredential(${i}, 'authType', this.value)">
                            <option value="key"${c.authType !== 'password' ? ' selected' : ''}>${tr('panel.ssh.keyFile')}</option>
                            <option value="password"${c.authType === 'password' ? ' selected' : ''}>${tr('panel.ssh.password')}</option>
                        </select>
                    </div>
                </div>
                ${c.authType === 'password' ? `
                    <div class="form-group">
                        <label>${tr('panel.ssh.password')}</label>
                        <input type="password" data-testid="cred-password-${i}"
                               placeholder="${c.hasSecret ? tr('panel.ssh.passwordSaved') : tr('panel.ssh.passwordNotSet')}"
                               onchange="updateSshCredential(${i}, 'newSecret', this.value)">
                        ${c.hasSecret ? `<button class="btn btn-secondary btn-small" data-testid="cred-clear-${i}"
                                    onclick="clearSshSecret(${i})">${tr('panel.ssh.removeSavedPassword')}</button>` : ''}
                    </div>`
                : `
                    <div class="form-group">
                        <label>${tr('panel.ssh.keyFile')}</label>
                        <div class="ssh-row">
                            <input type="text" readonly value="${escapeHtml(c.keyPath || '')}"
                                   data-testid="cred-key-${i}" placeholder="${tr('panel.ssh.noneSelected')}">
                            <button class="btn btn-secondary btn-small" data-testid="cred-browse-${i}"
                                    onclick="browseForKey(${i})">${tr('panel.ssh.browse')}</button>
                        </div>
                    </div>`}
                <div class="ssh-actions">
                    <button class="btn btn-danger btn-small" data-testid="cred-remove-${i}"
                            onclick="removeSshCredential(${i})">${tr('common.remove')}</button>
                </div>
            </div>`).join('');
    }

    // Say what the storage actually is. Electron falls back to a hardcoded key
    // where the OS store is unreachable, which is obfuscation rather than
    // encryption — measured as exactly that on this workstation.
    const note = document.getElementById('ssh-encryption-note');
    if (note) {
        const usesPassword = sshCredentials.some((c) => c.authType === 'password');
        note.textContent = !usesPassword ? ''
            : sshEncryption.available
                ? tr('panel.ssh.encrypted')
                // Accurate rather than reassuring: it is base64 in a 0600 file,
                // which is the same protection an unencrypted key in ~/.ssh has.
                : tr('panel.ssh.unencrypted');
    }
}

// Hosts and profiles are separate lists that happen to reference each other,
// and stacking them made the panel a scroll. Two subtabs, hosts first because
// that is what people come here to add.
function showRemotesTab(which: 'hosts' | 'profiles'): void {
    document.querySelectorAll('[data-remotes-panel]').forEach((el) => {
        (el as HTMLElement).style.display =
            el.getAttribute('data-remotes-panel') === which ? '' : 'none';
    });
    document.querySelectorAll('[data-remotes-tab]').forEach((el) => {
        el.classList.toggle('active', el.getAttribute('data-remotes-tab') === which);
    });
}

async function addSshCredential(): Promise<void> {
    sshCredentials.push({
        id: `cred-${Date.now()}`, label: '', user: '', authType: 'key', keyPath: ''
    });
    renderSshCredentials();
    await persistSshProfiles();
    renderSshCredentials();
    renderSshProfiles();
}

// The password is saved on change (leaving the field), not per keystroke:
// saving it re-renders the list, which took focus from the field after the
// first character, so a typed password was saved as its first letter (found
// adding an SSH host from the Windows app, Oct 2026).
async function updateSshCredential(index: number, field: string, value: string): Promise<void> {
    const c = sshCredentials[index];
    if (!c) return;
    (c as any)[field] = value;
    if (field === 'newSecret') c.clearSecret = false;
    // Switching auth type re-renders, since the fields below it change.
    if (field === 'authType') { renderSshCredentials(); }
    await persistSshProfiles();
    if (field === 'authType' || field === 'newSecret') renderSshCredentials();
    // A renamed credential is shown by name in every host's dropdown.
    if (field === 'label' || field === 'user') renderSshProfiles();
}

async function clearSshSecret(index: number): Promise<void> {
    const c = sshCredentials[index];
    if (!c) return;
    c.clearSecret = true;
    c.newSecret = '';
    c.hasSecret = false;
    await persistSshProfiles();
    renderSshCredentials();
}

// A path chosen from disk rather than typed. A mistyped key path fails as a
// connection error, which sends people to look at the host instead of the path.
async function browseForKey(index: number): Promise<void> {
    const chosen = await ipcRenderer.invoke('browse-for-key');
    if (!chosen) return;
    const c = sshCredentials[index];
    if (!c) return;
    c.keyPath = chosen;
    await persistSshProfiles();
    renderSshCredentials();
}

async function removeSshCredential(index: number): Promise<void> {
    const c = sshCredentials[index];
    if (!c) return;

    // A credential in use is a host that stops working, so say which rather
    // than letting them fail one by one later.
    const users = sshProfiles.filter((p) => p.credentialId === c.id);
    if (users.length > 0) {
        const names = users.map((p) => p.label || p.host).join(', ');
        if (!confirm(tr('panel.ssh.credInUseConfirm', { name: c.label || c.user, hosts: names }))) return;
    }
    sshCredentials.splice(index, 1);
    await persistSshProfiles();
    renderSshCredentials();
    renderSshProfiles();
}

// --- This PC, through WSL2 (Windows) ----------------------------------------
//
// Windows cannot run Zeltro natively, so setup puts Ubuntu in WSL2 and Zeltro
// in that, and from then on it is the "This PC (WSL)" host — driven through
// wsl.exe the way an SSH host is driven over the network. The steps run in the
// main process; this shows them. Closing the window does not stop setup: it
// carries on, and reopening the window shows where it has got to.

interface WslStatus {
    supported: boolean;
    host: { distro: string; user: string } | null;
    pendingReboot: boolean;
    rebooted: boolean;
    running: boolean;
    distro: string;
    /** Restarted into the firmware settings to turn on virtualization. */
    afterFirmware?: boolean;
    /** The firmware is UEFI, so Windows can restart into its settings. */
    uefi?: boolean;
    /** The installer did the admin-only part: setup needs no admin permission. */
    prepared?: boolean;
}

// The host id main.ts gives Zeltro in WSL (wsl.ts WSL_HOST_ID).
const WSL_HOST = 'wsl';
const WSL_STEPS = ['check', 'features', 'runtime', 'distro', 'account', 'zeltro', 'configure'];
let wslStatus: WslStatus | null = null;
let wslSteps: Record<string, { status: string; detail: string }> = {};
let wslPhase: 'idle' | 'running' | 'reboot' | 'done' | 'failed' = 'idle';
// A long step has to look alive: Ubuntu took 12 minutes for a real user with
// nothing moving on screen (Oct 2026). The running step shows how long it has
// been going and the latest line of output, and the output itself is open.
let wslStepStarted: Record<string, number> = {};
let wslLogText = '';
let wslLastLine = '';
let wslPendingCr = false;
let wslTicker: ReturnType<typeof setInterval> | null = null;
const WSL_LONG_STEPS = ['distro', 'zeltro'];
let wslMessage = '';
/** Why the last run stopped, as its reason code ('uac_declined', …). */
let wslFailReason = '';
/** Said under the BIOS help when restarting into the firmware didn't happen. */
let wslBiosNote = '';
/** The screen is waiting on a choice (start, remote host, close), for the usage counts. */
let wslChoicePending = false;
/** The BIOS help has been counted as shown for this run. */
let wslBiosCounted = false;
/** This run started on its own after a restart into the firmware settings. */
let wslAfterBios = false;

async function loadWslStatus(): Promise<WslStatus> {
    wslStatus = await ipcRenderer.invoke('wsl-status');
    return wslStatus!;
}

// This computer's card in Remotes held only its autonomy switch, which is
// per project now (the project's panel), so there's no card.
function renderLocalHostCard(): void {
    const el = document.getElementById('local-host-card');
    if (el) { el.style.display = 'none'; el.innerHTML = ''; }
}

async function renderWslCard(): Promise<void> {
    const el = document.getElementById('wsl-host-card');
    if (!el) return;
    const s = await loadWslStatus();
    if (!s.supported) { el.style.display = 'none'; el.innerHTML = ''; return; }
    el.style.display = '';

    let body: string;
    let actions: string;
    if (s.host) {
        body = `<p class="ssh-status ok" data-testid="wsl-ready">${tr('wsl.card.ready', {
            distro: escapeHtml(s.host.distro), user: escapeHtml(s.host.user) })}</p>`;
        actions = `<button class="btn btn-danger btn-small" data-testid="wsl-forget"
                           onclick="forgetWsl()">${tr('wsl.card.forget')}</button>`;
    } else if (s.pendingReboot && !s.rebooted) {
        body = `<p class="form-help" data-testid="wsl-reboot-pending">${tr('wsl.card.rebootPending')}</p>`;
        actions = `<button class="btn btn-primary btn-small" data-testid="wsl-restart-card"
                           onclick="restartForWsl()">${tr('wsl.card.restartNow')}</button>`;
    } else {
        body = `<p class="form-help">${tr('wsl.card.intro')}</p>`;
        actions = `<button class="btn btn-primary btn-small" data-testid="wsl-setup-open"
                           onclick="showWslSetup()">${s.pendingReboot || s.running
                               ? tr('wsl.card.continue') : tr('wsl.card.setUp')}</button>`;
    }
    el.innerHTML = `
        <div class="ssh-profile wsl-card" data-testid="wsl-card">
            <h4>${tr('wsl.card.title')}</h4>
            ${body}
            <div class="ssh-actions">${actions}</div>
        </div>`;
}

function wslStepIcon(status: string): string {
    return ({ running: '⏳', done: '✓', skipped: '✓', warning: '⚠', failed: '✗' } as Record<string, string>)[status] || '○';
}

function renderWslSetup(): void {
    const list = document.getElementById('wsl-setup-steps');
    const distro = wslStatus?.distro || 'Ubuntu';
    const prepared = !!wslStatus?.prepared;
    if (list) {
        list.innerHTML = WSL_STEPS.map((id) => {
            const s = wslSteps[id] || { status: 'pending', detail: '' };
            // A failure's reason is in the message box below; once is enough.
            const detail = s.status === 'skipped'
                ? tr('wsl.step.already')
                : (s.detail && s.detail !== distro && s.status !== 'failed' ? escapeHtml(s.detail) : '');
            const live = s.status === 'running' && wslPhase === 'running' ? `
                <span class="form-help wsl-step-live" data-testid="wsl-step-live">
                    <span id="wsl-step-elapsed">${wslElapsed(id)}</span>${WSL_LONG_STEPS.includes(id) ? ` · ${tr('wsl.setup.longStep')}` : ''}
                    <span id="wsl-step-last" class="wsl-step-last">${escapeHtml(wslLastLine)}</span>
                </span>` : '';
            return `<li class="wsl-step ${s.status}" data-testid="wsl-step-${id}" data-status="${s.status}">
                <span class="wsl-step-icon">${wslStepIcon(s.status)}</span>
                <span class="wsl-step-text">${tr(`wsl.step.${id}`, { distro: escapeHtml(distro) })}
                    ${detail ? `<span class="form-help">${detail}</span>` : ''}${live}</span>
            </li>`;
        }).join('');
    }

    // Said before the admin prompt appears, and again after it was declined:
    // a prompt nobody expected is easy to say No to.
    const intro = document.getElementById('wsl-setup-intro');
    if (intro) intro.style.display = wslPhase === 'idle' || (wslPhase === 'failed' && wslFailReason === 'uac_declined') ? '' : 'none';
    // Only when this PC will see a prompt: not after the installer did that part.
    const admin = document.getElementById('wsl-setup-admin');
    if (admin) admin.style.display = prepared ? 'none' : '';
    // Virtualization off in the firmware: the top reason real Windows users
    // stopped (Oct 2026). Windows can't change it, but can restart into it.
    const bios = document.getElementById('wsl-bios-help');
    const vtOff = wslPhase === 'failed' && wslFailReason === 'wsl.check.vtDisabled';
    if (vtOff && !wslBiosCounted) {
        wslBiosCounted = true;
        track('wsl_bios_shown', { uefi: wslStatus?.uefi !== false, after_bios: wslAfterBios });
    }
    if (bios) {
        bios.style.display = vtOff ? '' : 'none';
        bios.innerHTML = vtOff ? `
            <h4>${tr('wsl.bios.title')}</h4>
            <p>${tr('wsl.bios.body')}</p>
            ${wslStatus?.uefi !== false ? `<button class="btn btn-primary btn-small" data-testid="wsl-bios-restart"
                onclick="restartIntoFirmware()">${tr('wsl.bios.restart')}</button>` : ''}
            ${wslBiosNote ? `<p class="ssh-status bad" data-testid="wsl-bios-note">${escapeHtml(wslBiosNote)}</p>` : ''}
            <p>${tr('wsl.bios.what')}</p>
            <p class="form-help">${tr('wsl.bios.keysTitle')}</p>
            <ul class="wsl-bios-keys">${tr('wsl.bios.keys').split('\n').map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : '';
    }
    const remote = document.getElementById('wsl-remote-instead');
    if (remote) remote.style.display = wslPhase === 'idle' || wslPhase === 'failed' ? '' : 'none';
    // No way out while it runs: no Close, no ×, and Escape or a click outside
    // does nothing (closeModal). Back once it's done or has failed.
    for (const id of ['wsl-setup-close', 'wsl-setup-x']) {
        const el = document.getElementById(id);
        if (el) el.style.display = wslPhase === 'running' ? 'none' : '';
    }
    const message = document.getElementById('wsl-setup-message');
    if (message) {
        message.style.display = wslMessage ? '' : 'none';
        message.textContent = wslMessage;
        message.classList.toggle('ok', wslPhase === 'done');
    }
    const start = document.getElementById('wsl-setup-start') as HTMLButtonElement | null;
    if (start) {
        start.style.display = wslPhase === 'done' || wslPhase === 'reboot' ? 'none' : '';
        start.disabled = wslPhase === 'running';
        start.textContent = wslPhase === 'running' ? tr('wsl.setup.running')
            : vtOff ? tr('wsl.bios.checkAgain')
            : wslPhase === 'failed' ? tr('wsl.setup.retry') : tr('wsl.setup.start');
    }
    const restart = document.getElementById('wsl-restart-btn');
    if (restart) restart.style.display = wslPhase === 'reboot' ? '' : 'none';
    // Straight on to a project: a real user finished setup and then did nothing.
    const first = document.getElementById('wsl-first-project');
    if (first) first.style.display = wslPhase === 'done' ? '' : 'none';
}

// `source` says where it was opened from, for the usage counts: a real
// question was whether new Windows users ever saw this screen (Nov 2026).
async function showWslSetup(source = 'card'): Promise<void> {
    const s = await loadWslStatus();
    if (s.running) wslPhase = 'running';
    renderWslSetup();
    showModal('wsl-setup-modal');
    wslChoicePending = wslPhase === 'idle' || wslPhase === 'failed';
    track('wsl_setup_shown', { source, phase: wslPhase, prepared: !!s.prepared });
}

// What someone did with the screen: start (or retry), a remote host instead,
// or close it. Once per showing, and again after a failed run.
function wslChoice(choice: string): void {
    if (!wslChoicePending) return;
    wslChoicePending = false;
    track('wsl_setup_choice', { choice, prepared: !!wslStatus?.prepared, ...(wslFailReason ? { after: wslFailReason } : {}) });
}

function closeWslSetup(): void {
    wslChoice('close');
    closeModal();
}

function wslRemoteInstead(): void {
    wslChoice('remote');
    closeModal();
    showSettings('hosts');
}

// Closed some other way than its own buttons (Escape, a click outside).
function wslSetupClosed(): void {
    if (wslChoicePending && !document.getElementById('wsl-setup-modal')?.classList.contains('show')) wslChoice('close');
}

function wslElapsed(step: string): string {
    const secs = Math.max(0, Math.floor((Date.now() - (wslStepStarted[step] || Date.now())) / 1000));
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

// Setup's output as a terminal would show it: a progress bar redraws its line
// with \r, so only its latest drawing is kept (and a \r\n split across two
// chunks is still one line break).
function appendWslLog(text: string): void {
    let s = wslPendingCr && !text.startsWith('\n') ? wslLogText.slice(0, wslLogText.lastIndexOf('\n') + 1) : wslLogText;
    wslPendingCr = false;
    const parts = text.split(/(\r\n|\n|\r)/);
    parts.forEach((part, i) => {
        if (part === '\r') {
            if (i === parts.length - 2 && parts[i + 1] === '') wslPendingCr = true;
            else s = s.slice(0, s.lastIndexOf('\n') + 1);
        } else {
            s += part === '\r\n' ? '\n' : part;
        }
    });
    wslLogText = s.slice(-200000);
    const lines = wslLogText.slice(-2000).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (line) { wslLastLine = line.length > 140 ? `${line.slice(0, 140)}…` : line; break; }
    }
    const log = document.getElementById('wsl-setup-log');
    if (log) {
        const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
        log.textContent = wslLogText;
        if (atEnd) log.scrollTop = log.scrollHeight;
    }
    const last = document.getElementById('wsl-step-last');
    if (last) last.textContent = wslLastLine;
}

async function startWslSetup(auto = false): Promise<void> {
    if (wslPhase === 'running') return;
    wslChoice(auto ? 'auto' : wslPhase === 'failed' ? 'retry' : 'start');
    wslBiosCounted = false;
    wslPhase = 'running';
    wslSteps = {};
    wslMessage = '';
    wslFailReason = '';
    wslBiosNote = '';
    wslStepStarted = {};
    wslLogText = '';
    wslLastLine = '';
    wslPendingCr = false;
    const log = document.getElementById('wsl-setup-log');
    if (log) log.textContent = '';
    // The output is open while setup runs: it is the proof that it is working.
    const details = log?.closest('details') as HTMLDetailsElement | null;
    if (details) details.open = true;
    if (wslTicker) clearInterval(wslTicker);
    wslTicker = setInterval(() => {
        const running = Object.keys(wslSteps).find((id) => wslSteps[id]?.status === 'running');
        const el = document.getElementById('wsl-step-elapsed');
        if (running && el) el.textContent = wslElapsed(running);
    }, 1000);
    renderWslSetup();

    let result: any;
    try {
        result = await ipcRenderer.invoke('wsl-setup-run', {});
    } finally {
        if (wslTicker) { clearInterval(wslTicker); wslTicker = null; }
    }

    if (result.ok) {
        wslPhase = 'done';
        wslMessage = tr('wsl.setup.done');
        await loadProjects();
        // GitHub waited for this computer to be ready; then, on a first run,
        // Add Project.
        void afterSetupSteps();
    } else if (result.reboot) {
        wslPhase = 'reboot';
        // Said now, so the prompt after the restart isn't a surprise.
        wslMessage = tr(result.adminAfterRestart ? 'wsl.setup.rebootBodyAdmin' : 'wsl.setup.rebootBody');
    } else {
        wslPhase = 'failed';
        wslMessage = tr('wsl.setup.failed', { detail: result.error || '' });
        wslChoicePending = true;
    }
    wslAfterBios = false;
    renderWslSetup();
    void renderWslCard();
}

async function restartForWsl(): Promise<void> {
    if (!confirm(tr('wsl.setup.restartConfirm'))) return;
    await ipcRenderer.invoke('wsl-restart-windows');
}

async function restartIntoFirmware(): Promise<void> {
    if (!confirm(tr('wsl.bios.restartConfirm'))) return;
    wslBiosNote = '';
    const result = await ipcRenderer.invoke('wsl-restart-firmware').catch(() => ({ ok: false, declined: false }));
    track('wsl_bios_restart', { result: result?.ok ? 'done' : result?.declined ? 'declined' : 'failed' });
    if (!result?.ok) {
        wslBiosNote = result?.declined ? tr('wsl.bios.declined') : tr('wsl.bios.restartFailed');
        renderWslSetup();
    }
}

async function forgetWsl(): Promise<void> {
    if (!confirm(tr('wsl.card.forgetConfirm'))) return;
    await ipcRenderer.invoke('wsl-forget');
    wslPhase = 'idle';
    wslSteps = {};
    wslMessage = '';
    await renderWslCard();
    await loadProjects();
}

// At launch. Setup that stopped for a restart carries on by itself; and a PC
// with nowhere to run a project — no WSL yet, no remote host — opens setup
// straight away, since that is the one thing to do there. Which is every
// first run on Windows.
async function maybeResumeWslSetup(): Promise<void> {
    try { await resumeWslSetup(); } finally { setSetupCurtain(false); }
    void afterSetupSteps();
}

// The end of the setup chain: GitHub if it waited for this computer to be
// ready (Windows), then, closing a first run, Add Project (Shawn, Nov 2026),
// so a new person goes straight on to making something. Only with no
// projects yet: an install walked through the first run again by a release
// (FIRST_RUN_VERSION) already has some. Once, and one run at a time: the
// end of Windows setup and the end of the chain can both arrive here.
let firstRunActive = false;
let afterSetupRunning = false;
async function afterSetupSteps(): Promise<void> {
    if (afterSetupRunning) return;
    afterSetupRunning = true;
    try {
        while (document.querySelector('.modal.show')) await new Promise((r) => setTimeout(r, 300));
        // Its own finish comes back here, through maybeResumeWslSetup.
        if (await maybeOfferGithub().catch(() => false)) return;
        void checkStarterAtLaunch();
        if (!firstRunActive) return;
        firstRunActive = false;
        if (!dashboardHosts.length || projects.length) return;
        track('first_run_add_project', {});
        await createNewProject();
    } finally {
        afterSetupRunning = false;
    }
}

async function resumeWslSetup(): Promise<void> {
    const s = await loadWslStatus();
    if (!s.supported || s.host || s.running) return;
    // Back from the firmware settings: see whether virtualization is on now.
    if (s.afterFirmware) {
        wslAfterBios = true;
        await showWslSetup('after_bios');
        await startWslSetup(true);
        return;
    }
    if (s.pendingReboot && s.rebooted) {
        await showWslSetup('after_restart');
        await startWslSetup(true);
    } else if (s.pendingReboot) {
        // Turned on, and waiting on the restart (the installer's, or setup's
        // own): say so, rather than show nothing.
        if (dashboardHosts.length === 0) {
            wslPhase = 'reboot';
            wslMessage = tr('wsl.setup.rebootBody');
            await showWslSetup('restart_pending');
        }
    } else if (dashboardHosts.length === 0) {
        // The installer already did the part that needs admin, so there is
        // nothing to ask: carry on with it, once. Closed or failed, later
        // launches show the screen with its Start button as before.
        if (s.prepared && localStorage.getItem('zeltro-wsl-autostart') !== 'done') {
            localStorage.setItem('zeltro-wsl-autostart', 'done');
            await showWslSetup('installer');
            await startWslSetup(true);
        } else {
            await showWslSetup('launch');
        }
    }
}

ipcRenderer.on('wsl-setup-event', (_event: any, ev: { type: string; step?: string; status?: string; detail?: string; text?: string; reason?: string }) => {
    if (ev.type === 'step' && ev.step) {
        wslSteps[ev.step] = { status: ev.status || 'running', detail: ev.detail || '' };
        if ((ev.status || 'running') === 'running') { wslStepStarted[ev.step] = Date.now(); wslLastLine = ''; }
        if (ev.status === 'failed') wslFailReason = ev.reason || 'unknown';
        // Whether the trip into the BIOS settings worked.
        if (wslAfterBios && ev.step === 'check' && ev.status !== 'running') {
            track('wsl_bios_after', { result: ev.status === 'failed'
                ? (ev.reason === 'wsl.check.vtDisabled' ? 'still_off' : 'failed') : 'on' });
        }
        if (ev.status === 'done' || ev.status === 'failed' || ev.status === 'skipped') {
            // A failure says why, as a code (the step alone told us nothing).
            track('wsl_setup', ev.status === 'failed'
                ? { step: ev.step, result: ev.status, reason: ev.reason || 'unknown' }
                : { step: ev.step, result: ev.status });
        }
        renderWslSetup();
    } else if (ev.type === 'log' && ev.text) {
        // Capped inside: the Zeltro installer alone prints thousands of lines.
        appendWslLog(ev.text);
    }
});

function renderSshProfiles(): void {
    const host = document.getElementById('ssh-profile-list');
    if (!host) return;

    if (sshProfiles.length === 0) {
        host.innerHTML = `<p class="app-list-empty" data-testid="ssh-empty">
            ${tr('panel.ssh.noHosts')}</p>`;
        return;
    }

    host.innerHTML = sshProfiles.map((p, i) => {
        const r = sshTestResults[p.id];
        const status = r?.testing
            ? `<span class="ssh-status testing">${escapeHtml(r.detail || tr('panel.ssh.testing'))}</span>`
            : r
                ? `<span class="ssh-status ${r.ok ? 'ok' : 'bad'}">${r.ok ? tr('panel.ssh.reachable', { detail: escapeHtml(r.detail) }) : `${escapeHtml(r.stage)}: ${escapeHtml(r.detail)}`}</span>`
                : '';

        return `
        <div class="ssh-profile" data-testid="ssh-profile-${i}">
            <div class="form-group">
                <label>${tr('panel.ssh.name')}</label>
                <input type="text" value="${escapeHtml(p.label)}" data-testid="ssh-label-${i}"
                       oninput="updateSshProfile(${i}, 'label', this.value)" placeholder="EC2 Ubuntu">
            </div>
            <div class="ssh-row">
                <div class="form-group">
                    <label>${tr('common.host')}</label>
                    <input type="text" value="${escapeHtml(p.host)}" data-testid="ssh-host-${i}"
                           oninput="updateSshProfile(${i}, 'host', this.value)" placeholder="44.202.33.176">
                </div>
                <div class="form-group ssh-port">
                    <label>${tr('panel.ssh.port')}</label>
                    <input type="number" value="${p.port || 22}" data-testid="ssh-port-${i}"
                           oninput="updateSshProfile(${i}, 'port', this.value)">
                </div>
                </div>
                <div class="form-group">
                <label>${tr('panel.ssh.profile')}</label>
                <select data-testid="ssh-cred-${i}"
                        onchange="updateSshProfile(${i}, 'credentialId', this.value)">
                    <option value="">${tr('panel.ssh.chooseProfile')}</option>
                    ${sshCredentials.map((c) => `
                        <option value="${escapeHtml(c.id)}"${p.credentialId === c.id ? ' selected' : ''}
                            >${escapeHtml(c.label || c.user || tr('panel.ssh.unnamed'))}</option>`).join('')}
                </select>
                ${sshCredentials.length ? '' : `
                <div class="form-help" data-testid="ssh-no-profiles-${i}">${tr('panel.ssh.noProfilesHint')}
                    <button class="btn btn-secondary btn-small" data-testid="ssh-add-profile-${i}"
                            onclick="showRemotesTab('profiles'); addSshCredential()">${tr('panel.ssh.addProfileNow')}</button>
                </div>`}
                </div>
            <div class="form-group">
                <label>${tr('panel.ssh.zeltroPath')} <span class="form-help">${tr('panel.ssh.zeltroPathHelp')}</span></label>
                <input type="text" value="${escapeHtml(p.zeltroPath || '')}" data-testid="ssh-zeltro-${i}"
                       oninput="updateSshProfile(${i}, 'zeltroPath', this.value)"
                       placeholder="${tr('panel.ssh.zeltroPathPlaceholder')}">
            </div>
            <div class="ssh-actions">
                <button class="btn btn-secondary btn-small" data-testid="ssh-test-${i}"
                        onclick="testSshProfile(${i})">${tr('panel.ssh.testConnection')}</button>
                <button class="btn btn-danger btn-small" data-testid="ssh-remove-${i}"
                        onclick="removeSshProfile(${i})">${tr('common.remove')}</button>
                ${r?.stage === 'configure'
                    ? `<button class="btn btn-primary btn-small" data-testid="ssh-configure-${i}"
                               onclick="installZeltroOnHost(${i})">${tr('panel.ssh.runConfigure')}</button>`
                    : ''}
                ${r?.stage === 'zeltro' && r.missing
                    ? `<button class="btn btn-primary btn-small" data-testid="ssh-install-${i}"
                               onclick="installZeltroOnHost(${i})">${tr('panel.ssh.installZeltro')}</button>`
                    : ''}
                ${status}
            </div>
            <pre class="ssh-install-log" id="ssh-install-log-${escapeHtml(p.id)}" data-testid="ssh-install-log-${i}"
                 style="${sshInstallLogs[p.id] ? '' : 'display: none;'}">${escapeHtml(sshInstallLogs[p.id] || '')}</pre>
        </div>`;
    }).join('');
}

function addSshProfile(): void {
    sshProfiles.push({
        // Stable across reorder and rename, so a test result cannot follow the
        // wrong row.
        id: `host-${Date.now()}-${sshProfiles.length}`,
        label: '', host: '', port: 22, user: '', keyPath: '~/.ssh/id_rsa'
    });
    renderSshProfiles();
    persistSshProfiles();
}

function updateSshProfile(index: number, field: string, value: string): void {
    const p = sshProfiles[index];
    if (!p) return;
    (p as any)[field] = field === 'port' ? (parseInt(value, 10) || 22) : value;
    // A stale "reachable" beside edited connection details is a claim about a
    // host that is no longer described here. Editing the zeltro path clears it
    // too — it is part of what "reachable" asserted.
    delete sshTestResults[p.id];
    persistSshProfiles();
}

async function removeSshProfile(index: number): Promise<void> {
    const p = sshProfiles[index];
    if (!p) return;
    if (!confirm(tr('panel.ssh.removeHostConfirm', { name: p.label || p.host || tr('panel.ssh.unnamed') }))) return;
    delete sshTestResults[p.id];
    sshProfiles.splice(index, 1);
    renderSshProfiles();
    await persistSshProfiles();
}

// Put Zeltro (the CLI and Docker) on an SSH host, or configure one that has
// it: offered when the connection test finds it missing or unconfigured. The
// main process picks the host's installer; if sudo there needs a password, it's
// asked for here and used once (hostSetup).
async function installZeltroOnHost(index: number): Promise<void> {
    const p = sshProfiles[index];
    if (!p) return;
    await persistSshProfiles();
    const name = p.label || p.host || tr('panel.ssh.unnamed');
    const before = sshTestResults[p.id];
    let password: string | undefined;
    sshInstallLogs[p.id] = '';

    for (;;) {
        sshTestResults[p.id] = { ok: false, stage: '', detail: tr('panel.ssh.installing'), testing: true };
        renderSshProfiles();
        const result = await ipcRenderer.invoke('host-setup', p.id, { password });
        password = undefined;
        if (result.ok) {
            showSuccess(tr('panel.ssh.installed', { name }));
            await testSshProfile(index);
            return;
        }
        if (result.reason === 'password' || result.reason === 'wrongPassword') {
            const typed = await askSudoPassword(name, result.reason === 'wrongPassword');
            if (typed !== null) { password = typed; continue; }
            sshTestResults[p.id] = { ...(before || { ok: false, stage: '', detail: '' }), testing: false };
            renderSshProfiles();
            return;
        }
        showError(result.detail || tr('panel.ssh.installFailed'));
        sshTestResults[p.id] = { ok: false, stage: before?.stage || 'zeltro', detail: result.detail || tr('panel.ssh.installFailed'),
            missing: before?.missing === true };
        renderSshProfiles();
        return;
    }
}

ipcRenderer.on('host-setup-data', (_event: any, payload: { hostId: string; text: string }) => {
    if (payload.hostId === 'local') return;
    const text = payload.text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    const log = ((sshInstallLogs[payload.hostId] || '') + text).slice(-20000);
    sshInstallLogs[payload.hostId] = log;
    const el = document.getElementById(`ssh-install-log-${payload.hostId}`);
    if (el) {
        el.style.display = '';
        el.textContent = log;
        el.scrollTop = el.scrollHeight;
    }
});

// The host's sudo password, asked for in the app. Resolves null on cancel. It
// goes straight to the main process for one use and isn't kept anywhere.
function askSudoPassword(hostName: string, wrong: boolean): Promise<string | null> {
    return new Promise((resolve) => {
        const input = document.getElementById('sudo-password-input') as HTMLInputElement | null;
        const text = document.getElementById('sudo-password-text');
        const ok = document.getElementById('sudo-password-ok');
        const cancel = document.getElementById('sudo-password-cancel');
        if (!input || !text || !ok || !cancel) { resolve(null); return; }
        text.textContent = tr(wrong ? 'panel.ssh.passwordWrong' : 'panel.ssh.passwordPrompt', { name: hostName });
        input.value = '';
        const finish = (value: string | null) => {
            ok.onclick = null; cancel.onclick = null; input.onkeydown = null;
            input.value = '';
            hideModal('sudo-password-modal');
            resolve(value);
        };
        ok.onclick = () => finish(input.value);
        cancel.onclick = () => finish(null);
        input.onkeydown = (e) => { if (e.key === 'Enter') finish(input.value); if (e.key === 'Escape') finish(null); };
        showModal('sudo-password-modal');
        setTimeout(() => input.focus(), 50);
    });
}

// Offered only when the connection test found Zeltro installed but not
// configured. Not offered speculatively: on a host that needs a sudo password
// it cannot work, and a button that usually fails is worse than none.
async function configureSshHost(index: number): Promise<void> {
    const p = sshProfiles[index];
    if (!p) return;

    sshTestResults[p.id] = { ok: false, stage: '', detail: tr('panel.ssh.configuring'), testing: true };
    renderSshProfiles();

    const result = await ipcRenderer.invoke('configure-ssh-host', p);
    if (result.ok) {
        showSuccess(tr('panel.ssh.configured', { name: p.label || p.host }));
        // Re-test rather than assuming: configure succeeding is not the same as
        // the host now answering a status call.
        await testSshProfile(index);
        return;
    }

    showError(result.detail);
    sshTestResults[p.id] = { ok: false, stage: 'configure', detail: result.detail };
    renderSshProfiles();
}

async function testSshProfile(index: number): Promise<void> {
    const p = sshProfiles[index];
    if (!p) return;

    sshTestResults[p.id] = { ok: false, stage: '', detail: '', testing: true };
    renderSshProfiles();

    const result = await ipcRenderer.invoke('test-ssh-profile', p);
    sshTestResults[p.id] = result;

    // Remember where zeltro was found, so later calls skip the probe and the
    // user can see and override what was chosen.
    if (result.ok && result.zeltroPath && result.zeltroPath !== p.zeltroPath) {
        p.zeltroPath = result.zeltroPath;
        await persistSshProfiles();
    }
    renderSshProfiles();
}

async function showSettings(tab: 'general' | 'appearance' | 'services' | 'hosts' | 'ai' | 'github' | 'license' = 'appearance'): Promise<void> {
    renderThemePicker();
    await loadSshProfiles();
    renderSshCredentials();
    renderSshProfiles();
    await renderWslCard();
    renderLocalHostCard();

    // Reflect the stored preference rather than the markup's default.
    const autoBox = document.getElementById('auto-update-check') as HTMLInputElement | null;
    if (autoBox) autoBox.checked = autoUpdateCheckEnabled();
    const warnBox = document.getElementById('warn-unreachable-hosts') as HTMLInputElement | null;
    if (warnBox) warnBox.checked = warnUnreachableHosts();

    renderGithubHosts();
    if (!githubStatus) void loadGithubStatus();

    const dictBox = document.getElementById('dictation-enabled') as HTMLInputElement | null;
    if (dictBox) dictBox.checked = dictationEnabled();
    const qualityBox = document.getElementById('dictation-quality') as HTMLSelectElement | null;
    if (qualityBox) qualityBox.value = dictationQuality();
    const langBox = document.getElementById('dictation-language') as HTMLSelectElement | null;
    if (langBox) langBox.value = dictationMultilingual() ? 'multi' : 'en';
    // Enabled but not loaded means a restart happened; bring it back rather
    // than showing a ticked box above an empty panel.
    if (dictationEnabled() && !whisperPipeline && dictationState !== 'downloading') {
        void restoreDictation();
    } else if (dictationEnabled() && whisperPipeline) {
        dictationState = 'ready';
        void listMicrophones();
    }
    renderDictationStatus();
    const busBox = document.getElementById('agent-bus-enabled') as HTMLInputElement | null;
    if (busBox) busBox.checked = agentBusEnabled();
    renderAgentGuiSettings();
    // An agent's reason for opening Settings belongs to that one opening.
    const agentBanner = document.getElementById('settings-agent-request');
    if (agentBanner) agentBanner.style.display = 'none';
    renderFontSizeControls();
    applyUiZoom();
    // Populate BEFORE showing, for the reason the old AI form learned the hard
    // way: a panel that finishes loading after it is interactive resets
    // whatever someone has just picked.
    await renderAiProfileList();
    switchSettingsTab(tab);
    showModal('settings-modal');
}

async function showAiSettings(): Promise<void> {
    await showSettings('ai');
}

let currentSettingsTab = 'appearance';

function switchSettingsTab(tab: string): void {
    currentSettingsTab = tab;
    document.querySelectorAll<HTMLElement>('[data-settings-tab]').forEach(el => {
        el.classList.toggle('active', el.dataset.settingsTab === tab);
    });
    document.querySelectorAll<HTMLElement>('[data-settings-panel]').forEach(el => {
        el.style.display = el.dataset.settingsPanel === tab ? 'block' : 'none';
    });
    if (tab === 'services') void refreshServicesPanel();
    if (tab === 'license') void refreshLicense();
    syncSettingsFooter();
}

// Save and Cancel belong to the one thing in Settings that is a form: editing
// an AI profile. Everything else applies as it is changed. The footer used to
// show on every tab and always saved the AI agent — so pressing Save on the
// Theme tab reinstalled whichever agent the hidden AI form held.
function syncSettingsFooter(): void {
    const footer = document.getElementById('settings-footer');
    if (footer) footer.style.display = currentSettingsTab === 'ai' && editingProfileId !== null ? '' : 'none';
}

// --- Shared Services, now a Settings tab -------------------------------------

async function refreshServicesPanel(): Promise<void> {
    renderServicesHostPicker();
    await loadOptionalServices();
    await loadServices();
    await refreshServiceCatalog();
    servicesInUse = await ipcRenderer.invoke('get-services-in-use', servicesHost) || {};
    renderServiceManager();
}

function showServicesTab(which: 'status' | 'optional'): void {
    document.querySelectorAll<HTMLElement>('[data-services-tab]').forEach((el) => {
        el.classList.toggle('active', el.dataset.servicesTab === which);
    });
    document.querySelectorAll<HTMLElement>('[data-services-panel]').forEach((el) => {
        el.style.display = el.dataset.servicesPanel === which ? '' : 'none';
    });
}

// --- AI profiles in Settings ---------------------------------------------------

// null: the list is showing. Otherwise the profile being edited — '' for a new
// one.
let editingProfileId: string | null = null;

async function renderAiProfileList(): Promise<void> {
    await loadAiProfiles();
    const list = document.getElementById('ai-profile-list');
    if (list) {
        // None yet: Zeltro works without AI, and this says so.
        list.innerHTML = aiProfiles.length === 0
            ? `<p class="app-list-empty" data-testid="ai-profiles-empty">${tr('panel.aiProfiles.empty')}</p>`
            : aiProfiles.map((p) => {
            const id = escapeHtml(p.id);
            return `
            <div class="ai-profile-card${p.id === defaultAiProfileId ? ' is-default' : ''}" data-testid="ai-profile-${id}">
                <label class="ai-profile-default" title="${tr('panel.aiProfiles.defaultTitle')}">
                    <input type="radio" name="ai-default-profile" data-testid="ai-profile-default-${id}"
                           ${p.id === defaultAiProfileId ? 'checked' : ''}
                           onchange="setDefaultAiProfile('${id}')">
                    ${tr('common.default')}
                </label>
                ${aiLogo(p.agent, true)}
                <div class="ai-profile-main">
                    <strong>${escapeHtml(aiProfileLabel(p))}</strong>
                    <span class="form-help">${escapeHtml(aiProfileDetail(p))}</span>
                </div>
                <div class="ai-profile-actions">
                    <button class="icon-btn" title="${tr('common.edit')}" aria-label="${tr('panel.aiProfiles.editAria', { name: escapeHtml(aiProfileLabel(p)) })}"
                            data-testid="ai-profile-edit-${id}" onclick="editAiProfile('${id}')">${icon('edit')}</button>
                    <button class="icon-btn icon-danger" title="${tr('common.delete')}" aria-label="${tr('panel.aiProfiles.deleteAria', { name: escapeHtml(p.name) })}"
                            data-testid="ai-profile-delete-${id}" onclick="deleteAiProfile('${id}')">${icon('trash')}</button>
                </div>
            </div>`;
        }).join('');
    }
    showAiProfileList();
}

// "Choose your AI" beside a problem that choosing one fixes.
function chooseAiButton(problem: ProfileProblem): string {
    return problem.settings
        ? ` <button class="btn btn-secondary btn-small" data-testid="choose-ai"
                onclick="closeAllModals(); showSettings('ai')">${tr('flow.profiles.chooseAi')}</button>`
        : '';
}

function showAiProfileList(): void {
    editingProfileId = null;
    const listView = document.getElementById('ai-profiles-view');
    const editor = document.getElementById('ai-profile-editor');
    if (listView) listView.style.display = '';
    if (editor) editor.style.display = 'none';
    syncSettingsFooter();
}

// The sign-in choice being edited, and whether the editor is the optional
// first-run step (which adds "Skip" and makes the profile the default).
let editingAuth: AiAuth = 'subscription';
let aiFirstRun = false;

async function editAiProfile(id: string): Promise<void> {
    editingProfileId = id;
    clearFieldErrors();
    const profile = aiProfiles.find((p) => p.id === id);

    const listView = document.getElementById('ai-profiles-view');
    const editor = document.getElementById('ai-profile-editor');
    if (listView) listView.style.display = 'none';
    if (editor) editor.style.display = '';

    const title = document.getElementById('ai-editor-title');
    if (title) title.textContent = aiFirstRun ? tr('panel.aiEditor.firstRunTitle')
        : profile ? tr('panel.aiEditor.editTitle', { name: profile.name }) : tr('panel.aiEditor.newProfile');
    const intro = document.getElementById('ai-editor-intro');
    if (intro) intro.textContent = aiFirstRun ? tr('panel.aiEditor.firstRunIntro') : tr('panel.aiEditor.profileIntro');
    const back = document.querySelector('[data-testid="ai-profile-back"]') as HTMLElement | null;
    if (back) back.style.display = aiFirstRun ? 'none' : '';

    const hostGroup = document.getElementById('ai-host-group');
    if (hostGroup) hostGroup.style.display = 'none';
    // Autonomy is a property of an agent on a host, not of a profile.
    const unattendedGroup = document.getElementById('ai-unattended-group');
    if (unattendedGroup) unattendedGroup.style.display = 'none';
    cliCaps = await ipcRenderer.invoke('get-cli-capabilities');

    const agent = profile?.agent || 'claude';
    (document.getElementById('ai-profile-name') as HTMLInputElement).value = profile?.name || (aiFirstRun ? AI_AGENT_NAMES[agent] || agent : '');
    // Gemini CLI is deprecated: offered only to a profile that already uses it.
    const geminiOption = document.querySelector('#ai-agent option[value="gemini"]') as HTMLOptionElement | null;
    if (geminiOption) { geminiOption.hidden = agent !== 'gemini'; geminiOption.disabled = agent !== 'gemini'; }
    (document.getElementById('ai-agent') as HTMLSelectElement).value = agent;
    (document.getElementById('ai-model') as HTMLInputElement).value = profile?.model || '';
    (document.getElementById('ai-api-base') as HTMLInputElement).value = profile?.apiBase || '';
    (document.getElementById('ai-api-key') as HTMLInputElement).value = '';
    editingAuth = profile?.auth || authChoices(agent)[0] || 'api_key';

    const note = document.getElementById('ai-key-note');
    if (note) note.textContent = profile?.hasKey ? tr('panel.aiEditor.keyStored') : '';
    const clearGroup = document.getElementById('ai-clear-key-group');
    const clearBox = document.getElementById('ai-clear-key') as HTMLInputElement | null;
    if (clearGroup) clearGroup.style.display = 'none';
    if (clearBox) clearBox.checked = false;

    const output = document.getElementById('ai-settings-output-wrap');
    if (output) output.style.display = 'none';
    apiBaseRevealed = true;
    await onAiAgentChange();
    syncSettingsFooter();
    (document.getElementById('ai-profile-name') as HTMLInputElement | null)?.focus();
}

// The sign-in choices the selected agent supports, and the fields each needs.
function renderAuthChoices(): void {
    const agent = (document.getElementById('ai-agent') as HTMLSelectElement)?.value || '';
    const choices = authChoices(agent);
    if (!choices.includes(editingAuth)) editingAuth = choices[0] || 'api_key';
    const sub = AI_AGENT_AUTH[agent]?.subscription || '';
    const label: Record<AiAuth, string> = {
        subscription: tr('panel.aiEditor.authSubscription'),
        api_key: tr('panel.aiEditor.authKey'),
        endpoint: tr('panel.aiEditor.authEndpoint')
    };
    const sublabel: Record<AiAuth, string> = {
        subscription: sub,
        api_key: tr('panel.aiEditor.authKeySub'),
        endpoint: AI_AGENT_AUTH[agent]?.endpoint === 'anthropic' ? tr('panel.aiEditor.authEndpointAnthropic')
            : AI_AGENT_AUTH[agent]?.endpoint === 'openai-responses' ? tr('panel.aiEditor.authEndpointResponses')
            : tr('panel.aiEditor.authEndpointOpenAi')
    };
    const host = document.getElementById('ai-auth-choices');
    if (host) {
        host.innerHTML = choices.map((c) => `
            <label class="auth-choice${c === editingAuth ? ' selected' : ''}" data-testid="ai-auth-${c}">
                <input type="radio" name="ai-auth" value="${c}" ${c === editingAuth ? 'checked' : ''} onchange="setEditingAuth('${c}')">
                <span>${escapeHtml(label[c])}${sublabel[c] ? ` <small>${escapeHtml(sublabel[c])}</small>` : ''}</span>
            </label>`).join('');
    }
    const help = document.getElementById('ai-auth-help');
    if (help) {
        help.textContent = editingAuth === 'subscription'
            ? tr('panel.aiEditor.authSubscriptionHelp', { agent: AI_AGENT_NAMES[agent] || agent, account: sub })
            : editingAuth === 'api_key' ? tr('panel.aiEditor.authKeyHelp') : tr('panel.aiEditor.authEndpointHelp');
    }
    const show = (id: string, on: boolean) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
    const profile = aiProfiles.find((p) => p.id === editingProfileId);
    show('ai-api-key-group', editingAuth !== 'subscription');
    show('ai-clear-key-group', editingAuth === 'endpoint' && !!profile?.hasKey);
    show('ai-api-base-group', editingAuth === 'endpoint');
    show('ai-api-base-advanced', false);
    // A small local model is the one endpoint worth a warning (confident wrong answers).
    const localWarn = document.getElementById('ai-local-warning');
    if (localWarn) localWarn.style.display = editingAuth === 'endpoint'
        && isLocalEndpoint((document.getElementById('ai-api-base') as HTMLInputElement)?.value || '') ? 'block' : 'none';
    const keyReq = document.getElementById('ai-key-req');
    if (keyReq) keyReq.textContent = editingAuth === 'api_key' && !profile?.hasKey ? tr('common.required') : tr('common.optional');
    refreshModelRequirement();
    // Model listing is about an endpoint; without one, its hint has nothing to say.
    if (editingAuth !== 'endpoint') {
        const hint = document.getElementById('ai-model-hint');
        if (hint) hint.textContent = '';
    }
}

function setEditingAuth(auth: AiAuth): void {
    editingAuth = auth;
    renderAuthChoices();
}

function cancelAiEditor(): void {
    if (aiFirstRun) { finishAiFirstRun(); return; }
    showAiProfileList();
}

// --- First run: an AI agent, optional ---------------------------------------
//
// Zeltro works without AI (projects, apps, the preview, services), so setting
// one up is offered once and can be skipped (Shawn, Oct 2026). An install that
// already ran an agent through its host's own setting gets that as its default
// profile instead, with nothing asked: "Host default" is gone, and its users
// must not lose their AI on the update.
async function maybeSetUpAi(): Promise<boolean> {
    if (await ipcRenderer.invoke('ai-setup-asked').catch(() => false)) return false;
    await loadAiProfiles();
    // A first run this release brought back (FIRST_RUN_VERSION) shows the AI
    // screens even to an install that has profiles already.
    const forced = await ipcRenderer.invoke('first-run-forced').catch(() => false);
    if (aiProfiles.length && !forced) { markAiSetupAsked(); return false; }

    // Only an agent someone actually uses is carried over without asking: one
    // signed in to its subscription. `zeltro configure` sets claude as every
    // fresh host's agent, so the host's setting alone skipped this step for
    // every new Linux and Mac install (Joe's laptop, Oct 2026). Never on a
    // first launch, which always shows the screens: so it doesn't ask the
    // host either (two zeltro runs, seconds under WSL, before the screen).
    const host = dashboardHosts[0]?.id || 'local';
    const caps = !firstLaunch ? await aiCapsFor(host).catch(() => null) : null;
    const agent = caps?.reachable !== false ? caps?.agent || '' : '';
    const status = agent ? await ipcRenderer.invoke('agent-status', host, agent).catch(() => null) : null;
    if (agent && AI_AGENT_AUTH[agent]?.subscription && status?.signed_in === true && status?.auth === 'subscription') {
        await ipcRenderer.invoke('save-ai-profile', { name: AI_AGENT_NAMES[agent] || agent, agent, auth: 'subscription', makeDefault: true });
        await loadAiProfiles();
        markAiSetupAsked();
        return false;
    }

    // After whatever else is still on screen, then the AI setup screens.
    while (document.querySelector('.modal.show')) await new Promise((r) => setTimeout(r, 100));
    await openAiSetup(true);
    return true;
}

// The first run's order (Shawn, Nov 2026): language, terms, license, then the
// AI, then (Windows) setting up WSL. The AI comes before WSL: choosing one
// needs nothing installed, and its sign-in waits for the first project.
async function afterLicenseStep(): Promise<void> {
    const opened = await maybeSetUpAi().catch(() => false);
    // Otherwise finishAiSetup carries on to them.
    if (!opened) void afterAiStep();
}

// The first run's backdrop (Shawn, Nov 2026: the black faded out and in
// between its windows, showing the app). Up from the first window to the
// last, which is maybeResumeWslSetup deciding whether there's one more; the
// windows' own backdrops go clear meanwhile. While no window is up yet, it
// shows that something is happening. Taken down by itself if nothing has
// been on it for a while, so a missed path can't leave the app behind it.
let setupCurtainIdle = 0;
function setSetupCurtain(on: boolean): void {
    let el = document.getElementById('setup-curtain');
    if (on && !el) {
        el = document.createElement('div');
        el.id = 'setup-curtain';
        el.dataset.testid = 'setup-curtain';
        el.innerHTML = '<img src="../assets/head-96.png" alt="" width="56" height="56" class="setup-curtain-mark">';
        document.body.appendChild(el);
    }
    document.documentElement.classList.toggle('setup-curtain', on);
    setupCurtainIdle = 0;
}
setInterval(() => {
    if (!document.documentElement.classList.contains('setup-curtain')) return;
    setupCurtainIdle = document.querySelector('.modal.show') ? 0 : setupCurtainIdle + 1;
    if (setupCurtainIdle >= 20) setSetupCurtain(false);
}, 1000);

// After the AI: connecting GitHub, then (Windows) setting up the computer.
async function afterAiStep(): Promise<void> {
    if (!(await maybeOfferGithub().catch(() => false))) void maybeResumeWslSetup();
}

// Closed by Escape or a click outside: the same as Skip.
function aiSetupClosed(): void {
    if (aiSetup && !document.getElementById('ai-setup-modal')?.classList.contains('show')) closeAiSetup();
}

// --- AI setup screens (first run, and Settings → AI → Add) --------------------
//
// One question per screen (Shawn, Nov 2026):
//   gift     first, while this computer's free credit is there: "use our key
//            to try it out", your first project on us, which sets up Claude
//            with no more questions. Not called a gift ("free until…", Shawn)
//            and the amount isn't shown. "No thanks" goes on to:
//   pick     which AI, as stacked cards with each one's logo, Claude on top and
//            recommended. Never called a "CLI": people didn't know a CLI from a
//            subscription from a key.
//   how      a subscription sign-in (where the AI has one) or a key.
//   key      the key, with the provider picked from a list that fills in the
//            address (Anthropic, OpenRouter, OpenAI, Ollama…), or your own.
//   github   (first run) connecting GitHub, once an AI is set up or skipped.
// A subscription is saved and signed in right away when this computer already
// runs Zeltro; otherwise the sign-in comes with the first project.
// The editor in Settings stays for changing a profile.

interface AiPickCard { agent: string; logo: string; bg: string; }
const AI_PICK_CARDS: AiPickCard[] = [
    { agent: 'claude', logo: 'claude.svg', bg: '#D97757' },
    { agent: 'codex', logo: 'openai.svg', bg: '#000000' },
    { agent: 'opencode', logo: 'opencode.svg', bg: '#1f1f1f' },
    { agent: 'qwen', logo: 'qwen.svg', bg: '#6950EF' },
    { agent: 'agy', logo: 'google.svg', bg: '#4285F4' },
    { agent: 'hermes', logo: 'hermes.png', bg: 'transparent' },
    { agent: 'aider', logo: 'aider.png', bg: 'transparent' }
];

// Where a key goes. `auth` maps onto the profile: a provider's own key, or an
// endpoint (address + key). A local server takes a placeholder key.
interface AiProvider { id: string; label: string; auth: AiAuth; base?: string; key?: string; }
const AI_PROVIDERS: Record<string, AiProvider> = {
    anthropic:          { id: 'anthropic', label: 'Anthropic', auth: 'api_key' },
    'openai-own':       { id: 'openai-own', label: 'OpenAI', auth: 'api_key' },
    google:             { id: 'google', label: 'Google AI Studio', auth: 'api_key' },
    // Claude Code speaks Anthropic's format, which OpenRouter serves at /api
    // (no /v1); everything else takes its OpenAI-style /api/v1.
    'openrouter-claude': { id: 'openrouter-claude', label: 'OpenRouter', auth: 'endpoint', base: 'https://openrouter.ai/api' },
    openrouter:         { id: 'openrouter', label: 'OpenRouter', auth: 'endpoint', base: 'https://openrouter.ai/api/v1' },
    // Ollama 0.14+ speaks Anthropic's format too, at its root, for Claude Code.
    'ollama-claude':    { id: 'ollama-claude', label: 'Ollama', auth: 'endpoint', base: 'http://localhost:11434', key: 'ollama' },
    openai:             { id: 'openai', label: 'OpenAI', auth: 'endpoint', base: 'https://api.openai.com/v1' },
    ollama:             { id: 'ollama', label: 'Ollama', auth: 'endpoint', base: 'http://localhost:11434/v1', key: 'ollama' },
    lmstudio:           { id: 'lmstudio', label: 'LM Studio', auth: 'endpoint', base: 'http://localhost:1234/v1', key: 'local' },
    custom:             { id: 'custom', label: '', auth: 'endpoint', base: '' }
};
const AI_AGENT_PROVIDERS: Record<string, string[]> = {
    claude: ['anthropic', 'openrouter-claude', 'ollama-claude', 'custom'],
    codex: ['openai-own', 'custom'],
    agy: ['google'],
    gemini: ['google'],
    opencode: ['openrouter', 'openai', 'ollama', 'lmstudio', 'custom'],
    qwen: ['openrouter', 'openai', 'ollama', 'lmstudio', 'custom'],
    aider: ['openrouter', 'openai', 'ollama', 'lmstudio', 'custom'],
    hermes: ['openrouter', 'openai', 'ollama', 'lmstudio', 'custom']
};
/** The AIs the free credit can run: those that take an OpenAI- or Anthropic-style address. */
function starterFormat(agent: string): '' | 'openai' | 'anthropic' {
    const e = AI_AGENT_AUTH[agent]?.endpoint;
    return e === 'openai' || e === 'anthropic' ? e : '';
}

// The names these screens use: never "CLI" (Antigravity's own name has it).
function setupName(agent: string): string {
    return agent === 'agy' ? 'Google Antigravity' : agentName(agent);
}

type AiSetupStep = 'gift' | 'pick' | 'how' | 'key' | 'subscription' | 'github';
let aiSetup: { firstRun: boolean; step: AiSetupStep; agent: string; provider: string; history: AiSetupStep[];
    /** The account the picked AI is already signed in to on this computer, if any. */
    signedInAs: string;
    /** What's selected on a choice screen: clicking a card selects, Continue goes on. */
    choice: string;
    /** Opened because Zeltro's key ran out: the new AI takes its place. */
    replaceStarter?: boolean } | null = null;

// What the free credit runs: Claude Code, on Claude through Zeltro's proxy.
const GIFT_AGENT = 'claude';

async function openAiSetup(firstRun: boolean, replaceStarter = false): Promise<void> {
    // Only the free credit's state decides the first screen, and it's known
    // here without asking anything. Which AIs this computer's Zeltro can run
    // (a zeltro run) comes in behind it, for the list of AIs.
    const starter = await ipcRenderer.invoke('starter-status').catch(() => null);
    void ipcRenderer.invoke('get-cli-capabilities').then((caps: any) => {
        if (!caps) return;
        cliCaps = caps;
        if (aiSetup?.step === 'pick') renderAiSetup();
    }).catch(() => { /* the list stays as it is */ });
    // GitHub's state on the host, asked now so the step after the AI needn't wait.
    if (firstRun) prefetchGithubStatus();
    const gift = !!starter?.available;
    aiSetup = { firstRun, step: gift ? 'gift' : 'pick', agent: '', provider: '', history: [], signedInAs: '', choice: gift ? 'yes' : 'claude', replaceStarter };
    track('ai_setup_shown', { first_run: firstRun, gift });
    renderAiSetup();
    showModal('ai-setup-modal');
}

function aiSetupGo(step: AiSetupStep): void {
    if (!aiSetup) return;
    aiSetup.history.push(aiSetup.step);
    aiSetup.step = step;
    aiSetup.choice = defaultAiChoice();
    renderAiSetup();
}

function aiSetupBack(): void {
    if (!aiSetup?.history.length) return;
    aiSetup.step = aiSetup.history.pop()!;
    // Back on the AI list, the AI picked before stays selected.
    aiSetup.choice = aiSetup.step === 'pick' ? aiSetup.agent || 'claude' : defaultAiChoice();
    renderAiSetup();
}

// What each choice screen starts with selected: the recommended answer.
function defaultAiChoice(): string {
    const s = aiSetup;
    if (!s) return '';
    if (s.step === 'gift') return 'yes';
    if (s.step === 'how') return AI_AGENT_AUTH[s.agent]?.subscription ? 'subscription' : 'key';
    return '';
}

function selectAiSetupChoice(choice: string): void {
    if (!aiSetup) return;
    aiSetup.choice = choice;
    document.querySelectorAll<HTMLElement>('#ai-setup-step .ai-pick').forEach((el) => {
        const on = el.dataset.choice === choice;
        el.classList.toggle('selected', on);
        el.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const go = document.getElementById('ai-setup-save') as HTMLButtonElement | null;
    if (go) go.disabled = !choice;
}

// The footer's Continue (Save on the key screen, Done at the end).
// A click that waits on something (the free credit's claim, GitHub, a
// sign-in) shows it's working, and can't be clicked twice.
async function aiSetupContinue(): Promise<void> {
    const go = document.getElementById('ai-setup-save') as HTMLButtonElement | null;
    if (go?.classList.contains('busy')) return;
    go?.classList.add('busy');
    try { await aiSetupStep(); } finally { document.getElementById('ai-setup-save')?.classList.remove('busy'); }
}

async function aiSetupStep(): Promise<void> {
    const s = aiSetup;
    if (!s) return;
    const c = s.choice;
    if (s.step === 'gift') { await chooseAiStarter(); return; }
    if (s.step === 'github') { await githubSetupContinue(); return; }
    if (s.step === 'pick') { if (c) await pickAiSetupAgent(c); return; }
    if (s.step === 'how') { if (c === 'subscription') await chooseAiSubscription(); else aiSetupGo('key'); return; }
    if (s.step === 'key') { await saveAiSetupKey(); return; }
    finishAiSetup();
}

// A card: selected by a click, chosen by a double-click or Enter.
function aiChoiceCard(choice: string, inner: string, extraClass = ''): string {
    const on = aiSetup?.choice === choice;
    return `<button type="button" role="radio" aria-checked="${on}" class="ai-pick${extraClass}${on ? ' selected' : ''}"
                data-choice="${choice}" data-testid="ai-choice-${choice}"
                onclick="selectAiSetupChoice('${choice}')" ondblclick="selectAiSetupChoice('${choice}'); aiSetupContinue()">${inner}</button>`;
}

// Each agent's logo on its colour; Gemini CLI (retired, but older profiles
// still run it) isn't offered in setup, so it isn't among the cards.
function aiLogo(agent: string, small = false): string {
    const card = AI_PICK_CARDS.find((c) => c.agent === agent)
        || (agent === 'gemini' ? { agent, logo: 'googlegemini.svg', bg: '#1A73E8' } : null);
    if (!card) return `<span class="ai-logo ai-logo-emoji${small ? ' ai-logo-sm' : ''}">🤖</span>`;
    return `<span class="ai-logo${small ? ' ai-logo-sm' : ''}" style="background:${card.bg}"><img src="../assets/ai/${card.logo}" alt=""></span>`;
}

function renderAiSetup(): void {
    const s = aiSetup;
    if (!s) return;
    const set = (id: string, text: string) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const show = (id: string, on: boolean) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
    const body = document.getElementById('ai-setup-step');
    set('ai-setup-error', '');
    show('ai-setup-back', s.history.length > 0);
    // The gift has its own "no thanks"; GitHub, once connected, has nothing to skip.
    show('ai-setup-skip', s.step === 'pick' || (s.step === 'github' && githubConnect.phase !== 'done'));
    set('ai-setup-skip', tr(s.firstRun ? 'aiSetup.skip' : 'common.cancel'));
    const go = document.getElementById('ai-setup-save') as HTMLButtonElement | null;
    if (go) {
        go.textContent = tr(s.step === 'key' ? 'aiSetup.save' : s.step === 'subscription' ? 'aiSetup.done'
            : s.step === 'gift' ? 'aiSetup.gift.accept' : s.step === 'github' ? githubSetupButton() : 'aiSetup.continue');
        go.disabled = ((s.step === 'pick' || s.step === 'how') && !s.choice)
            || (s.step === 'github' && (githubConnect.phase === 'starting' || githubConnect.phase === 'waiting'));
    }
    const name = setupName(s.agent);
    if (!body) return;

    if (s.step === 'gift') {
        set('ai-setup-title', tr('aiSetup.gift.title'));
        set('ai-setup-intro', '');
        body.innerHTML = `
            <div class="ai-gift" data-testid="ai-gift">
                <div class="ai-gift-art" aria-hidden="true">🚀</div>
                <h4>${escapeHtml(tr('aiSetup.gift.headline'))}</h4>
                <p>${escapeHtml(tr('aiSetup.gift.body'))}</p>
                <button type="button" class="btn-link ai-gift-decline" data-testid="ai-gift-decline"
                        onclick="declineGift()">${escapeHtml(tr('aiSetup.gift.decline'))}</button>
            </div>`;
        return;
    }

    if (s.step === 'github') {
        renderGithubSetup(body);
        return;
    }

    if (s.step === 'pick') {
        set('ai-setup-title', tr('aiSetup.pick.title'));
        set('ai-setup-intro', '');
        // What this computer's Zeltro can run; Gemini CLI is retired.
        const offered = AI_PICK_CARDS.filter((c) =>
            (c.agent !== 'qwen' || cliCaps.qwen) && (c.agent !== 'opencode' || cliCaps.opencode) && (c.agent !== 'hermes' || cliCaps.hermes));
        if (!offered.some((c) => c.agent === s.choice)) s.choice = '';
        body.innerHTML = `<div class="ai-pick-list" role="radiogroup">${offered.map((c) => aiChoiceCard(c.agent, `
                ${aiLogo(c.agent)}
                <span class="ai-pick-text">
                    <span class="ai-pick-name">${escapeHtml(setupName(c.agent))}${c.agent === 'claude'
                        ? ` <span class="ai-badge">${escapeHtml(tr('aiSetup.recommended'))}</span>` : ''}</span>
                    <span class="ai-pick-desc">${escapeHtml(tr(`aiSetup.desc.${c.agent}`))}</span>
                </span>`)).join('')}</div>`;
        return;
    }

    if (s.step === 'how') {
        set('ai-setup-title', tr('aiSetup.how.title', { agent: name }));
        set('ai-setup-intro', '');
        const account = AI_AGENT_AUTH[s.agent]?.subscription || '';
        body.innerHTML = `<div class="ai-pick-list" role="radiogroup">
            ${account ? aiChoiceCard('subscription', `<span class="ai-logo ai-logo-emoji">👤</span>
                <span class="ai-pick-text"><span class="ai-pick-name">${escapeHtml(tr('aiSetup.how.subscription', { account }))}</span>
                <span class="ai-pick-desc">${escapeHtml(s.signedInAs
                    ? tr('aiSetup.how.signedInAs', { account: s.signedInAs === '-' ? account : s.signedInAs })
                    : tr('aiSetup.how.subscriptionDesc', { account }))}</span></span>`) : ''}
            ${aiChoiceCard('key', `<span class="ai-logo ai-logo-emoji">🔑</span>
                <span class="ai-pick-text"><span class="ai-pick-name">${escapeHtml(tr('aiSetup.how.key'))}</span>
                <span class="ai-pick-desc">${escapeHtml(tr('aiSetup.how.keyDesc', {
                    providers: (AI_AGENT_PROVIDERS[s.agent] || []).map((p) => AI_PROVIDERS[p]?.label).filter(Boolean).join(', ') }))}</span></span>`)}</div>`;
        return;
    }

    if (s.step === 'subscription') {
        set('ai-setup-title', tr('aiSetup.sub.title', { agent: name }));
        set('ai-setup-intro', tr('aiSetup.sub.later', { agent: name, account: AI_AGENT_AUTH[s.agent]?.subscription || '' }));
        body.innerHTML = '';
        return;
    }

    // key
    set('ai-setup-title', tr('aiSetup.key.title', { agent: name }));
    set('ai-setup-intro', '');
    const providers = AI_AGENT_PROVIDERS[s.agent] || ['custom'];
    if (!providers.includes(s.provider)) s.provider = providers[0]!;
    const p = AI_PROVIDERS[s.provider]!;
    const needsModel = p.auth === 'endpoint' && modelNeeded(s.agent, p.base || 'custom');
    body.innerHTML = `
        <div class="form-group">
            <label for="ai-setup-provider">${escapeHtml(tr('aiSetup.key.provider'))}</label>
            <select id="ai-setup-provider" data-testid="ai-setup-provider" onchange="setAiSetupProvider(this.value)">
                ${providers.map((id) => `<option value="${id}"${id === s.provider ? ' selected' : ''}>${escapeHtml(
                    AI_PROVIDERS[id]!.label || tr('aiSetup.key.custom'))}</option>`).join('')}
            </select>
        </div>
        <div class="form-group" style="${p.id === 'custom' ? '' : 'display:none'}">
            <label for="ai-setup-base">${escapeHtml(tr('aiSetup.key.address'))}</label>
            <input type="text" id="ai-setup-base" data-testid="ai-setup-base" placeholder="https://…/v1" value="${escapeHtml(p.base || '')}">
            <span class="form-help">${escapeHtml(tr(AI_AGENT_AUTH[s.agent]?.endpoint === 'anthropic' ? 'panel.aiEditor.authEndpointAnthropic'
                : AI_AGENT_AUTH[s.agent]?.endpoint === 'openai-responses' ? 'panel.aiEditor.authEndpointResponses' : 'panel.aiEditor.authEndpointOpenAi'))}</span>
        </div>
        <div class="form-group" style="${p.key ? 'display:none' : ''}">
            <label for="ai-setup-key">${escapeHtml(tr('aiSetup.key.key'))}</label>
            <input type="password" id="ai-setup-key" data-testid="ai-setup-key" autocomplete="off" spellcheck="false">
            ${p.base?.includes('openrouter.ai') ? `<div class="ai-openrouter-signin">
                <button type="button" class="btn btn-secondary btn-small" data-testid="ai-setup-openrouter"
                        onclick="aiSetupOpenRouterSignIn()">${escapeHtml(tr('panel.aiEditor.openrouterSignIn'))}</button>
                <span class="form-help" id="ai-setup-openrouter-note"></span></div>` : ''}
        </div>
        <div class="form-group" style="${p.auth === 'endpoint' ? '' : 'display:none'}">
            <label for="ai-setup-model">${escapeHtml(tr('aiSetup.key.model'))} <span class="form-help">${escapeHtml(tr(needsModel ? 'common.required' : 'common.optional'))}</span></label>
            <input type="text" id="ai-setup-model" data-testid="ai-setup-model" list="ai-setup-models" autocomplete="off" spellcheck="false">
            <datalist id="ai-setup-models"></datalist>
        </div>`;
    // OpenRouter's Anthropic-style address has no model list of its own; its
    // OpenAI-style one lists the same models (Qwen Coder runs fine under Claude
    // Code there, tested Nov 2026).
    if (p.auth === 'endpoint' && p.base) void fillAiSetupModels(p.id === 'openrouter-claude' ? `${p.base}/v1` : p.base);
}

async function fillAiSetupModels(base: string): Promise<void> {
    const result = await ipcRenderer.invoke('list-models', base, '').catch(() => null);
    const list = document.getElementById('ai-setup-models');
    if (list) list.innerHTML = ((result?.models || []) as string[]).slice(0, 200).map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
}

async function pickAiSetupAgent(agent: string): Promise<void> {
    if (!aiSetup) return;
    aiSetup.agent = agent;
    track('ai_setup_pick', { agent, first_run: aiSetup.firstRun });
    // Already signed in to its subscription here (Claude Code from the terminal,
    // say): the sign-in option says so, and choosing it asks nothing more.
    // Asked behind the next screen (a zeltro run, seconds under WSL), which
    // fills it in when it comes.
    aiSetup.signedInAs = '';
    aiSetupGo('how');
    const host = dashboardHosts[0]?.id;
    if (host && AI_AGENT_AUTH[agent]?.subscription) {
        const st = await ipcRenderer.invoke('agent-status', host, agent).catch(() => null);
        if (aiSetup?.agent !== agent || st?.signed_in !== true || st?.auth !== 'subscription') return;
        aiSetup.signedInAs = String(st.account || '-');
        if (aiSetup.step === 'how') renderAiSetup();
    }
}

// "No thanks" to Zeltro's key: on to choosing an AI, with your own plan or key.
function declineGift(): void {
    if (!aiSetup) return;
    track('ai_setup_gift', { result: 'declined' });
    aiSetupGo('pick');
    aiSetup.choice = 'claude';
    renderAiSetup();
}

function setAiSetupProvider(id: string): void {
    if (!aiSetup) return;
    aiSetup.provider = id;
    renderAiSetup();
}

async function aiSetupOpenRouterSignIn(): Promise<void> {
    const note = document.getElementById('ai-setup-openrouter-note');
    if (note) note.textContent = tr('panel.aiEditor.openrouterWaiting');
    const result = await ipcRenderer.invoke('openrouter-sign-in').catch(() => ({ ok: false, reason: 'ipc' }));
    if (result.reason === 'replaced') return;
    track('openrouter_sign_in', result.ok ? { result: 'ok' } : { result: 'failed', reason: result.reason || 'unknown' });
    if (result.ok && result.key) {
        const key = document.getElementById('ai-setup-key') as HTMLInputElement | null;
        if (key) key.value = result.key;
        if (note) note.textContent = tr('aiSetup.key.openrouterDone');
    } else if (note) {
        note.textContent = tr(result.reason === 'declined' ? 'panel.aiEditor.openrouterDeclined' : 'panel.aiEditor.openrouterFailed');
    }
}

// A name no other profile has: "Claude Code", then "Claude Code · OpenRouter",
// then a number.
function freshProfileName(base: string): string {
    const taken = new Set(aiProfiles.map((p) => p.name.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base} (${i})`.toLowerCase())) return `${base} (${i})`;
}

async function saveAiSetupProfile(input: { auth: AiAuth; apiKey?: string; apiBase?: string; model?: string; suffix?: string }): Promise<string> {
    const s = aiSetup!;
    await loadAiProfiles();
    const result = await ipcRenderer.invoke('save-ai-profile', {
        name: freshProfileName(`${setupName(s.agent)}${input.suffix ? ` · ${input.suffix}` : ''}`),
        agent: s.agent, auth: input.auth, model: input.model || '', apiBase: input.apiBase || '', apiKey: input.apiKey || '',
        // The first one is the default; adding more later doesn't change it,
        // except to take the place of Zeltro's used-up key.
        makeDefault: s.firstRun || aiProfiles.length === 0 || !!s.replaceStarter
    });
    if (!result?.ok) throw new Error(result?.error || tr('panel.aiEditor.saveFailed'));
    await loadAiProfiles();
    if (s.replaceStarter) void replaceStarterProfiles(result.id);
    return result.id;
}

async function saveAiSetupKey(): Promise<void> {
    const s = aiSetup;
    if (!s || s.step !== 'key') return;
    const p = AI_PROVIDERS[s.provider]!;
    const err = document.getElementById('ai-setup-error');
    const val = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() || '';
    const key = p.key || val('ai-setup-key');
    const base = p.id === 'custom' ? val('ai-setup-base') : p.base || '';
    const model = val('ai-setup-model');
    const fail = (msg: string) => { if (err) err.textContent = msg; };
    if (p.id === 'custom' && !base) return fail(tr('panel.aiEditor.endpointRequired'));
    if (p.auth === 'api_key' && !key) return fail(tr('panel.aiEditor.keyRequired'));
    if (p.auth === 'endpoint' && modelNeeded(s.agent, base) && !model) return fail(tr('panel.aiEditor.modelRequired', { agent: setupName(s.agent) }));
    try {
        await saveAiSetupProfile({ auth: p.auth, apiKey: key, apiBase: p.auth === 'endpoint' ? base : '', model,
            suffix: p.auth === 'endpoint' ? (p.label || tr('aiSetup.key.custom')) : '' });
    } catch (e) { return fail((e as Error).message); }
    track('ai_setup_done', { agent: s.agent, how: 'key', provider: p.id, first_run: s.firstRun });
    finishAiSetup();
}

async function chooseAiSubscription(): Promise<void> {
    const s = aiSetup;
    if (!s) return;
    let id = '';
    try { id = await saveAiSetupProfile({ auth: 'subscription' }); } catch (e) {
        const err = document.getElementById('ai-setup-error');
        if (err) err.textContent = (e as Error).message;
        return;
    }
    track('ai_setup_done', { agent: s.agent, how: 'subscription', first_run: s.firstRun });
    // Signed in now where this computer already runs Zeltro, with the AI's own
    // sign-in (the app opens the browser and takes the code back). On a fresh
    // computer (Windows before its setup) that waits for the first project.
    const host = dashboardHosts[0]?.id;
    const status = host ? await ipcRenderer.invoke('agent-status', host, s.agent).catch(() => null) : null;
    if (host && status?.supported) {
        // The sign-in has screens of its own; GitHub comes after it.
        const firstRun = s.firstRun;
        if (firstRun) markAiSetupAsked();
        aiSetup = null;
        hideModal('ai-setup-modal');
        void renderAiProfileList();
        await ensureAgentReady(host, id);
        if (firstRun) await afterAiStep();
        return;
    }
    aiSetupGo('subscription');
}

async function chooseAiStarter(): Promise<void> {
    const s = aiSetup;
    if (!s) return;
    s.agent = GIFT_AGENT;
    const err = document.getElementById('ai-setup-error');
    const go = document.getElementById('ai-setup-save') as HTMLButtonElement | null;
    if (go) go.disabled = true;
    const claim = await ipcRenderer.invoke('starter-claim', starterFormat(s.agent)).catch(() => null);
    if (go) go.disabled = false;
    if (!claim?.ok) {
        track('ai_setup_starter', { agent: s.agent, result: 'failed', reason: claim?.reason || 'unknown' });
        // Gone or not available after all: on to choosing an AI of their own.
        // Too many tries from one network is temporary; anything else means
        // it isn't there for this computer (main.ts decides what's final).
        aiSetupGo('pick');
        s.choice = 'claude';
        renderAiSetup();
        const after = document.getElementById('ai-setup-error');
        // Used here already, or all given out: for good. Switched off, a
        // network problem or anything unexpected: right now.
        const reason = claim?.reason || '';
        if (after) after.textContent = tr(reason === 'rate_limited' ? 'aiSetup.starter.rateLimited'
            : ['used_up', 'claimed', 'pool_exhausted'].includes(reason) ? 'aiSetup.starter.unavailable' : 'aiSetup.starter.notNow');
        return;
    }
    try {
        await saveAiSetupProfile({ auth: 'endpoint', apiBase: claim.base, apiKey: claim.token, model: claim.model,
            suffix: tr('aiSetup.starter.profile') });
    } catch (e) { if (err) err.textContent = (e as Error).message; return; }
    track('ai_setup_done', { agent: s.agent, how: 'starter', first_run: s.firstRun });
    finishAiSetup();
}

async function finishAiSetup(): Promise<void> {
    const firstRun = !!aiSetup?.firstRun;
    if (firstRun) markAiSetupAsked();
    void renderAiProfileList();
    // On the first run, GitHub next, in the same window.
    if (firstRun && await maybeOfferGithub().catch(() => false)) return;
    aiSetup = null;
    hideModal('ai-setup-modal');
    if (firstRun) void maybeResumeWslSetup();
}

// The × and Skip: nothing saved. On the first run that still counts as asked,
// and setup carries on to what's next.
function closeAiSetup(): void {
    if (aiSetup?.step === 'github') { void finishGithubSetup(); return; }
    if (aiSetup) track('ai_setup_closed', { step: aiSetup.step, agent: aiSetup.agent, first_run: aiSetup.firstRun });
    void finishAiSetup();
}

// --- First run: connecting GitHub -------------------------------------------
//
// After the AI (Shawn, Nov 2026): skippable, but recommended, since it's how a
// project made on Lovable, Bolt, v0 or anywhere else comes over. One button:
// gh's own browser sign-in on the host, with the code copied and GitHub's page
// opened here (main.ts, github-web-login-start). Shown once; not at all where
// GitHub is already connected. With no host yet (Windows before its setup) it
// waits for the host and comes after that setup.
type GithubConnectPhase = 'idle' | 'starting' | 'waiting' | 'done' | 'error' | 'missing';
const githubConnect: { phase: GithubConnectPhase; host: string; code: string; login: string; message: string; where: GithubConnectWhere } =
    { phase: 'idle', host: '', code: '', login: '', message: '', where: 'setup' };
type GithubConnectWhere = 'setup' | 'settings' | 'import';

let githubStatusPrefetch: { host: string; result: Promise<any> } | null = null;
function prefetchGithubStatus(): void {
    const host = dashboardHosts[0]?.id;
    if (!host) return;
    githubStatusPrefetch = { host, result: ipcRenderer.invoke('get-github-status', host).catch(() => null) };
}

async function maybeOfferGithub(): Promise<boolean> {
    if (await ipcRenderer.invoke('github-setup-asked').catch(() => true)) return false;
    const host = dashboardHosts[0]?.id;
    if (!host) return false;
    const pre = githubStatusPrefetch?.host === host ? githubStatusPrefetch.result : null;
    githubStatusPrefetch = null;
    const st = await (pre || ipcRenderer.invoke('get-github-status', host).catch(() => null));
    // Not answering (or no gh there): asked again on a later launch.
    if (!st?.installed) return false;
    if (st.loggedIn) { void ipcRenderer.invoke('github-setup-asked', true); return false; }
    Object.assign(githubConnect, { phase: 'idle', host, code: '', login: '', message: '', where: 'setup' });
    if (!aiSetup) aiSetup = { firstRun: true, step: 'github', agent: '', provider: '', history: [], signedInAs: '', choice: '' };
    aiSetup.step = 'github';
    aiSetup.history = [];
    track('github_setup_shown', {});
    renderAiSetup();
    showModal('ai-setup-modal');
    return true;
}

function githubSetupButton(): string {
    const p = githubConnect.phase;
    return p === 'done' ? 'aiSetup.continue' : p === 'waiting' || p === 'starting' ? 'aiSetup.github.waiting'
        : p === 'error' ? 'aiSetup.github.retry' : 'aiSetup.github.connect';
}

const GITHUB_MARK = '<svg viewBox="0 0 16 16" width="56" height="56" aria-hidden="true" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

// The first run's GitHub step (Shawn, Nov 2026: "super blah"): the GitHub
// mark, a green Recommended, and what it's for, then the code while GitHub
// waits, then who's connected.
function renderGithubSetup(body: HTMLElement): void {
    const set = (id: string, text: string) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const g = githubConnect;
    set('ai-setup-title', tr(g.phase === 'done' ? 'aiSetup.github.doneTitle' : 'aiSetup.github.title'));
    set('ai-setup-intro', '');
    body.innerHTML = `
        <div class="github-hero${g.phase === 'done' ? ' done' : ''}" data-testid="github-hero">
            <div class="github-hero-mark">${GITHUB_MARK}</div>
            ${g.phase === 'done' ? '' : `
            <span class="badge-recommended">${escapeHtml(tr('aiSetup.recommended'))}</span>
            <p class="github-hero-intro">${escapeHtml(tr('aiSetup.github.intro'))}</p>`}
            ${githubConnectHtml()}
        </div>`;
}

// The connect panel's body, for the setup screens, Import and Settings alike.
function githubConnectHtml(): string {
    const g = githubConnect;
    if (g.phase === 'done') {
        return `<p class="github-connected" data-testid="github-connected">${tr('aiSetup.github.connectedAs_html',
            { login: escapeHtml(g.login || 'GitHub') })}</p>`;
    }
    if (g.phase === 'waiting') {
        return `
            <div class="github-code" data-testid="github-code-panel">
                <p>${escapeHtml(tr('aiSetup.github.codeHelp'))}</p>
                <div class="github-code-value" data-testid="github-code" data-no-i18n>${escapeHtml(g.code)}</div>
                <div class="github-actions">
                    <button type="button" class="btn btn-secondary btn-small" data-testid="github-copy-code"
                            onclick="copyGithubCode()">${escapeHtml(tr('aiSetup.github.copy'))}</button>
                    <button type="button" class="btn btn-secondary btn-small" data-testid="github-open-again"
                            onclick="openUrl('https://github.com/login/device')">${escapeHtml(tr('aiSetup.github.openAgain'))}</button>
                </div>
            </div>`;
    }
    if (g.phase === 'starting') return `<p class="ssh-status testing">${escapeHtml(tr('aiSetup.github.starting'))}</p>`;
    return `
        ${g.where === 'setup' ? `<ul class="github-why">
            <li>${escapeHtml(tr('aiSetup.github.why1'))}</li>
            <li>${escapeHtml(tr('aiSetup.github.why2'))}</li>
            <li>${escapeHtml(tr('aiSetup.github.why3'))}</li>
        </ul>` : ''}
        ${g.phase === 'error' ? `<p class="ssh-status bad" data-testid="github-connect-error">${escapeHtml(g.message)}</p>` : ''}`;
}

function copyGithubCode(): void {
    if (githubConnect.code) void navigator.clipboard.writeText(githubConnect.code);
    showSuccess(tr('aiSetup.github.copied'));
}

async function startGithubConnect(where: GithubConnectWhere, host: string): Promise<void> {
    Object.assign(githubConnect, { phase: 'starting', host, code: '', message: '', where });
    paintGithubConnect();
    const r = await ipcRenderer.invoke('github-web-login-start', host).catch((e: Error) => ({ ok: false, error: e.message }));
    if (!r?.ok) {
        Object.assign(githubConnect, { phase: 'error', message: r?.error || '' });
        paintGithubConnect();
    }
}

async function githubSetupContinue(): Promise<void> {
    const g = githubConnect;
    if (g.phase === 'done') { await finishGithubSetup(); return; }
    if (g.phase === 'idle' || g.phase === 'error') await startGithubConnect('setup', g.host);
}

async function finishGithubSetup(): Promise<void> {
    if (githubConnect.phase === 'waiting' || githubConnect.phase === 'starting') void ipcRenderer.invoke('github-web-login-cancel');
    track('github_setup_closed', { result: githubConnect.phase === 'done' ? 'connected' : githubConnect.phase });
    void ipcRenderer.invoke('github-setup-asked', true);
    githubConnect.phase = 'idle';
    aiSetup = null;
    hideModal('ai-setup-modal');
    void maybeResumeWslSetup();
}

// Wherever the connect panel is showing.
function paintGithubConnect(): void {
    if (githubConnect.where === 'setup') { if (aiSetup?.step === 'github') renderAiSetup(); return; }
    if (githubConnect.where === 'import') { renderImportGithub(); return; }
    renderGithubStatus();
}

ipcRenderer.on('github-login-event', async (_e: any, ev: { event: string; code?: string; message?: string }) => {
    const g = githubConnect;
    if (ev.event === 'code') {
        Object.assign(g, { phase: 'waiting', code: ev.code || '' });
    } else if (ev.event === 'done') {
        const st = await ipcRenderer.invoke('get-github-status', g.host).catch(() => null);
        Object.assign(g, { phase: 'done', login: st?.login || '' });
        track('github_connected', { where: g.where });
        if (g.where === 'settings') { g.phase = 'idle'; showSuccess(tr('sys.github.signedIn')); void loadGithubStatus(); return; }
        if (g.where === 'import') { g.phase = 'idle'; void loadImportRepos(); return; }
    } else if (ev.event === 'error') {
        Object.assign(g, { phase: 'error', message: ev.message || '' });
    }
    paintGithubConnect();
});

function markAiSetupAsked(): void {
    void ipcRenderer.invoke('ai-setup-asked', true);
}

function finishAiFirstRun(): void {
    aiFirstRun = false;
    markAiSetupAsked();
    const cancel = document.getElementById('ai-editor-cancel');
    if (cancel) cancel.textContent = tr('common.cancel');
    const back = document.querySelector('[data-testid="ai-profile-back"]') as HTMLElement | null;
    if (back) back.style.display = '';
    void renderAiProfileList();
    closeModal();
}

async function saveAiEditor(): Promise<void> {
    if (editingProfileId === null) return;
    clearFieldErrors();

    const name = (document.getElementById('ai-profile-name') as HTMLInputElement)?.value?.trim() || '';
    const agent = (document.getElementById('ai-agent') as HTMLSelectElement)?.value || '';
    const model = (document.getElementById('ai-model') as HTMLInputElement)?.value?.trim() || '';
    const apiKey = (document.getElementById('ai-api-key') as HTMLInputElement)?.value?.trim() || '';
    const apiBase = (document.getElementById('ai-api-base') as HTMLInputElement)?.value?.trim() || '';
    const clearKey = !!(document.getElementById('ai-clear-key') as HTMLInputElement)?.checked;
    const rules = AI_AGENT_RULES[agent];

    const stored = aiProfiles.find((p) => p.id === editingProfileId);
    if (!name) { showFieldError('ai-profile-name', tr('panel.aiEditor.nameRequired')); return; }
    if (!agent) { showFieldError('ai-agent', tr('panel.aiEditor.agentRequired')); return; }
    if (editingAuth === 'api_key' && !apiKey && !stored?.hasKey) { showFieldError('ai-api-key', tr('panel.aiEditor.keyRequired')); return; }
    if (editingAuth === 'endpoint' && !apiBase) { showFieldError('ai-api-base', tr('panel.aiEditor.endpointRequired')); return; }
    if (modelNeeded(agent, editingAuth === 'endpoint' ? apiBase : '') && !model) { showFieldError('ai-model', tr('panel.aiEditor.modelRequired', { agent })); return; }

    const result = await ipcRenderer.invoke('save-ai-profile', {
        id: editingProfileId || undefined, name, agent, auth: editingAuth, model,
        // An endpoint the agent cannot use is not stored, so it cannot leak into
        // a session later.
        apiBase: editingAuth === 'endpoint' && rules?.apiBase ? apiBase : '',
        apiKey, clearKey, makeDefault: aiFirstRun
    });
    if (!result.ok) {
        showFieldError('ai-profile-name', result.error || tr('panel.aiEditor.saveFailed'));
        return;
    }
    if (aiFirstRun) { finishAiFirstRun(); return; }
    await renderAiProfileList();
}

async function deleteAiProfile(id: string): Promise<void> {
    const profile = aiProfiles.find((p) => p.id === id);
    if (!profile) return;
    if (!confirm(tr('panel.aiProfiles.deleteConfirm', { name: profile.name }))) return;
    await ipcRenderer.invoke('delete-ai-profile', id);
    await renderAiProfileList();
}

async function setDefaultAiProfile(id: string): Promise<void> {
    const result = await ipcRenderer.invoke('set-default-ai-profile', id);
    if (result?.ok) defaultAiProfileId = id;
    await renderAiProfileList();
}

async function loadAiSettingsForm(): Promise<void> {
    clearFieldErrors();
    // Which machine this panel is configuring. The agent runs on the host that
    // runs the project, so the setting belongs to a host rather than to the app.
    renderAiHostPicker();

    // Hide agents this CLI cannot actually run. The cheap-models support is on
    // zeltro-cli `dev` and not its `master`, so a current install has no qwen —
    // offering it would produce "Unsupported AI agent" at the point of use.
    // OpenCode and Hermes Agent arrived later still, so they are gated the same way.
    cliCaps = await ipcRenderer.invoke('get-cli-capabilities');
    for (const agent of ['qwen', 'opencode', 'hermes'] as const) {
        const option = document.querySelector(`#ai-agent option[value="${agent}"]`) as HTMLOptionElement | null;
        if (option) {
            option.hidden = !cliCaps[agent];
            option.disabled = !cliCaps[agent];
        }
    }
    const output = document.getElementById('ai-settings-output');
    const wrap = document.getElementById('ai-settings-output-wrap');
    if (output) output.textContent = '';
    if (wrap) wrap.style.display = 'none';

    const current = await ipcRenderer.invoke('get-ai-agent-full', aiHost);

    (document.getElementById('ai-agent') as HTMLSelectElement).value = current.agent || '';
    (document.getElementById('ai-model') as HTMLInputElement).value = current.model || '';
    (document.getElementById('ai-api-base') as HTMLInputElement).value = current.api_base || '';
    (document.getElementById('ai-api-key') as HTMLInputElement).value = '';

    // Autonomy reflects what is actually stored in the AGENT's own config, which
    // the CLI reports as "true"/"false"/"unknown". Anything but an explicit
    // "true" shows unchecked: this is the setting where guessing in the
    // permissive direction is the one mistake that matters.
    const unattendedBox = document.getElementById('ai-unattended') as HTMLInputElement;
    const unattendedGroup = document.getElementById('ai-unattended-group');
    const unattendedHelp = document.getElementById('ai-unattended-help');
    if (unattendedBox) unattendedBox.checked = current.unattended === 'true';
    if (unattendedGroup) unattendedGroup.style.display = cliCaps.unattended ? 'block' : 'none';
    if (unattendedHelp) {
        unattendedHelp.textContent = current.unattended === 'unknown'
            ? tr('panel.aiEditor.unattendedUnknown')
            : tr('panel.aiEditor.unattendedStored');
    }
    // Deliberately NOT through onUnattendedChange(): that asks for confirmation,
    // and merely opening Settings must never put a dialog in front of someone
    // who did not touch the control. Worse, dismissing that dialog turned the
    // setting off on screen while it was still on in the agent's config — the
    // panel would have been lying about a safety setting.
    syncUnattendedWarning();

    const note = document.getElementById('ai-key-note');
    if (note) {
        note.textContent = current.has_api_key
            ? tr('panel.aiEditor.keyStored')
            : tr('panel.aiEditor.noKey');
    }

    // Only offer "clear the key" when there is one to clear.
    const clearGroup = document.getElementById('ai-clear-key-group');
    const clearBox = document.getElementById('ai-clear-key') as HTMLInputElement;
    if (clearGroup) clearGroup.style.display = current.has_api_key ? 'block' : 'none';
    if (clearBox) clearBox.checked = false;

    // Reopening Settings starts from the stored configuration, so an endpoint
    // revealed by hand last time must fold away again if nothing was saved.
    apiBaseRevealed = false;

    await onAiAgentChange();
}

// Turning autonomy ON is a deliberate act, so it asks. Turning it off is not
// confirmed — making the safe direction harder than the unsafe one is exactly
// the mistake the removal dialog had.
function onUnattendedChange(): void {
    const box = document.getElementById('ai-unattended') as HTMLInputElement;
    if (!box) return;

    // Only ticking it ON asks. Turning it off is never confirmed — making the
    // safe direction harder than the unsafe one is the mistake the project
    // removal dialog used to have.
    if (box.checked) {
        const ok = confirm(tr('panel.aiEditor.unattendedConfirm'));
        if (!ok) box.checked = false;
    }

    syncUnattendedWarning();
}

// Display only. Used by the load path, which must not ask anything.
function syncUnattendedWarning(): void {
    const box = document.getElementById('ai-unattended') as HTMLInputElement;
    const warning = document.getElementById('ai-unattended-warning');
    if (warning) warning.style.display = box?.checked ? 'block' : 'none';
}

// Set when the user asks to see an endpoint field that is folded away by
// default; reset each time the form reloads from the stored configuration.
let apiBaseRevealed = false;

async function revealApiBase(): Promise<void> {
    apiBaseRevealed = true;
    await onAiAgentChange();
    (document.getElementById('ai-api-base') as HTMLInputElement)?.focus();
}

async function onAiAgentChange(): Promise<void> {
    // Switching agents invalidates any previous validation message. Without
    // this, selecting aider, failing validation, then switching to Claude left
    // "aider requires a model" sitting under a field marked optional.
    clearFieldErrors();

    const agent = (document.getElementById('ai-agent') as HTMLSelectElement)?.value || '';
    // A name that is just an agent's name (or none yet) follows the agent:
    // picking Codex left a first-run profile called "Claude Code".
    const nameField = document.getElementById('ai-profile-name') as HTMLInputElement | null;
    if (nameField && agent && (!nameField.value.trim() || Object.values(AI_AGENT_NAMES).includes(nameField.value.trim()))) {
        nameField.value = AI_AGENT_NAMES[agent] || agent;
    }
    const rules = AI_AGENT_RULES[agent];

    const status = document.getElementById('ai-agent-status');
    if (status) {
        // A profile installs nothing: it is applied to one session on
        // whichever host that session runs on, and the chooser offers to
        // install the agent there if it is missing.
        status.textContent = agent === 'gemini'
            // Deprecated (zeltro-cli ecef49e): say why, and what replaces it.
            ? tr('panel.aiEditor.geminiDeprecated')
            : editingProfileId !== null
            ? tr('panel.aiEditor.statusProfile')
            : agent
                ? tr('panel.aiEditor.statusInstalls')
                : tr('panel.aiEditor.statusNoAgent');
    }

    // Claude Code talks to Anthropic unless told otherwise, so its endpoint sits
    // behind a disclosure. An endpoint that is already set always shows — hiding
    // a value that is in force would make the panel lie about the configuration.
    const storedBase = (document.getElementById('ai-api-base') as HTMLInputElement)?.value || '';
    const foldAway = !!rules?.apiBaseAdvanced && !storedBase && !apiBaseRevealed;

    const baseGroup = document.getElementById('ai-api-base-group');
    if (baseGroup) baseGroup.style.display = rules?.apiBase && !foldAway ? 'block' : 'none';

    const baseAdvanced = document.getElementById('ai-api-base-advanced');
    if (baseAdvanced) baseAdvanced.style.display = rules?.apiBase && foldAway ? 'block' : 'none';

    const advancedHelp = document.getElementById('ai-api-base-advanced-help');
    if (advancedHelp) {
        advancedHelp.textContent = agent === 'claude'
            ? tr('panel.aiEditor.baseAdvancedClaude')
            : tr('panel.aiEditor.baseAdvancedOther');
    }

    const baseHelp = document.getElementById('ai-api-base-help');
    if (baseHelp) baseHelp.textContent = rules?.apiBaseNoteKey ? tr(rules.apiBaseNoteKey) : '';

    renderEndpointPresets(agent);

    refreshModelRequirement();

    const keyReq = document.getElementById('ai-key-req');
    if (keyReq) keyReq.textContent = rules?.keyRequired ? tr('common.required') : tr('common.optional');

    // The endpoint is never enforced on save — blank means "use the agent's
    // default" — so it is always optional wherever the field is shown at all.
    // It was the only one of the three without a marker, which read as required
    // by omission next to two that said otherwise.
    const baseReq = document.getElementById('ai-base-req');
    if (baseReq) baseReq.textContent = tr('common.optional');

    // Qwen Code wants Node 22+. It runs on 20 with an EBADENGINE warning, which
    // is unsupported — and our own installers pin 20, so say so rather than
    // offering to install something this machine cannot properly run.
    const nodeWarning = document.getElementById('ai-node-warning');
    if (nodeWarning) {
        nodeWarning.style.display = 'none';
        if (rules?.prereqKey) {
            nodeWarning.textContent = tr(rules.prereqKey);
            nodeWarning.style.display = 'block';
        }
        if (rules?.minNode) {
            const major = await ipcRenderer.invoke('get-node-major');
            if (major > 0 && major < rules.minNode) {
                nodeWarning.textContent =
                    tr('panel.aiEditor.nodeTooOld', { agent, min: rules.minNode, major });
                nodeWarning.style.display = 'block';
            }
        }
    }

    const apiBase = (document.getElementById('ai-api-base') as HTMLInputElement)?.value || '';
    const localWarning = document.getElementById('ai-local-warning');
    if (localWarning) localWarning.style.display = isLocalEndpoint(apiBase) ? 'block' : 'none';

    await refreshModelOptions(apiBase);
    // After everything above: the sign-in choice decides which of these fields show.
    renderAuthChoices();
}

// Offer whatever models the configured endpoint actually reports.
//
// This used to ask Ollama only, and only for local endpoints — so anyone using
// a hosted endpoint got an empty field and had to know a model name from
// memory. The lookup now speaks the OpenAI-compatible /v1/models shape as well,
// which OpenRouter, LM Studio, vLLM, Groq and OpenAI all serve. OpenRouter
// answers it with no key at all.
//
// Always falls back to free text: a list that cannot be fetched should not stop
// someone typing a name they already know.
async function refreshModelOptions(apiBase: string): Promise<void> {
    const list = document.getElementById('ai-model-options');
    const hint = document.getElementById('ai-model-hint');
    if (!list) return;

    list.innerHTML = '';
    if (hint) hint.textContent = tr('panel.aiEditor.lookingForModels');

    // A key is sent only if one is set here; most endpoints that need one will
    // simply return nothing without it, which is the same as not knowing.
    const apiKey = (document.getElementById('ai-api-key') as HTMLInputElement)?.value || '';
    const result = await ipcRenderer.invoke('list-models', apiBase, apiKey);
    const models: string[] = result?.models || [];

    if (models.length === 0) {
        if (hint) {
            hint.textContent = isLocalEndpoint(apiBase)
                ? tr('panel.aiEditor.noLocalServer')
                : tr('panel.aiEditor.noModels');
        }
        return;
    }

    // Capped: OpenRouter alone returns several hundred, and a datalist that long
    // is slower to scroll than the name is to type. Typing filters it anyway.
    const shown = models.slice(0, 200);
    list.innerHTML = shown.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    if (hint) {
        hint.textContent = models.length > shown.length
            ? tr('panel.aiEditor.modelsTruncated', { count: models.length, shown: shown.length })
            : tr('panel.aiEditor.modelsAvailable', { count: models.length });
    }
}

let aiSettingsStreaming = false;

ipcRenderer.on('command-stream-data', (_event: any, payload: { type: string; data: string }) => {
    if (!aiSettingsStreaming) return;
    const output = document.getElementById('ai-settings-output');
    if (!output) return;
    output.textContent += payload.data.replace(/\x1b\[[0-9;]*m/g, '');
    output.scrollTop = output.scrollHeight;
});

async function saveAiSettings(): Promise<void> {
    clearFieldErrors();

    const agent = (document.getElementById('ai-agent') as HTMLSelectElement)?.value || '';
    const model = (document.getElementById('ai-model') as HTMLInputElement)?.value?.trim() || '';
    const apiKey = (document.getElementById('ai-api-key') as HTMLInputElement)?.value?.trim() || '';
    const apiBase = (document.getElementById('ai-api-base') as HTMLInputElement)?.value?.trim() || '';
    const rules = AI_AGENT_RULES[agent];

    if (agent && modelNeeded(agent, apiBase) && !model) {
        showFieldError('ai-model', tr('panel.aiEditor.modelRequired', { agent }));
        return;
    }

    const args = ['ai-set', '--agent', agent];
    if (model) args.push('--model', model);

    // Endpoint is sent EVERY time, as a value or as `none`. Omitting it leaves
    // whatever the previous agent stored, so switching from a local preset back
    // to hosted would silently keep pointing at localhost.
    //
    // Older CLIs store `none` VERBATIM rather than clearing, which would leave a
    // nonsense endpoint behind — worse than the stale one. There, only send a
    // real value.
    const endpoint = rules?.apiBase ? apiBase : '';
    if (endpoint) {
        args.push('--api-base', endpoint);
    } else if (cliCaps.clearableEndpoint) {
        args.push('--api-base', 'none');
    }

    // Autonomy is sent EVERY time, in whichever direction the box is in. Sending
    // it only when enabling would make the checkbox one-way: unticking it would
    // silently leave the agent unattended.
    if (cliCaps.unattended) {
        const unattended = (document.getElementById('ai-unattended') as HTMLInputElement)?.checked;
        args.push(unattended ? '--allow-unattended' : '--no-allow-unattended');
    }

    // The key is write-only — blank means "keep what is stored", because the
    // field never shows it. Clearing therefore has to be explicit.
    const clearKey = (document.getElementById('ai-clear-key') as HTMLInputElement)?.checked;
    if (apiKey) {
        args.push('--api-key', apiKey);
    } else if (clearKey) {
        args.push('--api-key', '');
    }

    const wrap = document.getElementById('ai-settings-output-wrap');
    const output = document.getElementById('ai-settings-output');
    if (wrap) wrap.style.display = 'block';
    if (output) output.textContent = '';
    aiSettingsStreaming = true;

    try {
        // Not --json-output: that suppresses the installer's progress, which is
        // the whole reason this streams.
        // Routed to the chosen host rather than spawned locally. On Windows
        // there is no local CLI at all, which is what the bug report showed:
        // `spawn zeltro ENOENT` from a machine that was never meant to have one.
        const result = await ipcRenderer.invoke('execute-zeltro-stream-on',
            aiHost, args[0], args.slice(1));
        aiSettingsStreaming = false;

        if (result.code === 0) {
            // Read back rather than trusting the exit code — the clearing
            // semantics are the fiddly part of this panel — but do not announce
            // it. Closing the panel is the confirmation; reciting the setting
            // back tells someone what they just typed.
            debugAiState(await ipcRenderer.invoke('get-ai-agent-full', aiHost));
            // What Host default means on that host just changed.
            hostAiCaps.delete(aiHost);
            await renderAiProfileList();
        } else {
            showError(tr('panel.aiEditor.setFailed', { code: result.code }));
        }
    } catch (error) {
        aiSettingsStreaming = false;
        showError(tr('panel.aiEditor.setError', { error: (error as Error).message }));
    }
}

// ---------------------------------------------------------------------------
// Create with AI (`zeltro create`, driven phase by phase)
//
// Phase 1 classify -> render choices natively -> phase 2 create -> phase 3 build.
// Shelling out to `zeltro create` in one call is not an option: it presents
// interactive terminal menus a GUI cannot answer, and --json-output silently
// auto-picks the top recommendation instead.
// ---------------------------------------------------------------------------

interface ClassifyCandidate {
    /** 'folder': a plain folder with an AI session (no web server or database). */
    kind: 'app' | 'framework' | 'folder';
    slug: string;
    display: string;
    reason: string;
    database?: string;
    databases?: string[];
}

interface Classification {
    status: 'success' | 'error';
    message?: string;
    /** The CLI's error code, e.g. ai_agent_unavailable. */
    error?: string;
    project_name: string | null;
    recommended: 'app' | 'framework' | 'folder';
    customization_requested: boolean;
    database?: { slug: string; reason: string } | null;
    candidates: ClassifyCandidate[];
}

let classification: Classification | null = null;
let chosenCandidate: ClassifyCandidate | null = null;
let currentIdea = '';
// Where the project will live and which profile works it out and builds it.
// The classifier runs on the same host as the build, so its agent is the one
// the project will actually get.
let createHost = 'local';
let createProfileId = '';

// The build stage shows the CLI's own output as it scaffolds or installs.
// Like installStreamActive, cleared only when a new run starts or the modal
// reopens, never on completion, so the last chunk (the URL) is not dropped.
let createStreamActive = false;

ipcRenderer.on('command-stream-data', (_event: any, payload: { type: string; data: string }) => {
    if (!createStreamActive) return;
    const output = document.getElementById('create-output');
    if (!output) return;
    output.textContent += unseenStreamText('create-output', { ...payload, data: stripAnsi(payload.data) });
    output.scrollTop = output.scrollHeight;
});

function stripAnsi(text: string): string {
    return text.replace(/\x1b\[[0-9;]*m/g, '');
}

async function showCreateWithAI(): Promise<void> {
    refreshMicButtons();
    classification = null;
    chosenCandidate = null;
    currentIdea = '';

    (document.getElementById('create-idea') as HTMLTextAreaElement).value = '';
    (document.getElementById('create-name') as HTMLInputElement).value = '';
    (document.getElementById('create-output') as HTMLElement).textContent = '';
    createStreamActive = false;
    clearFieldErrors();
    setCreateStage('idea');
    showModal('create-ai-modal');

    await loadAiProfiles();
    // A host that has gone away since last time falls back to the first one.
    if (!dashboardHosts.some((h) => h.id === createHost)) createHost = dashboardHosts[0]?.id || 'local';
    createProfileId = defaultAiProfileId;
    renderCreatePickers();
    await checkCreateReady();
}

function renderCreatePickers(): void {
    const hostSel = document.getElementById('create-host') as HTMLSelectElement | null;
    const hostGroup = document.getElementById('create-host-group');
    if (hostSel) {
        hostSel.innerHTML = dashboardHosts.map((h) =>
            `<option value="${escapeHtml(h.id)}"${h.id === createHost ? ' selected' : ''}>${escapeHtml(h.label)}</option>`
        ).join('');
    }
    // One host needs no choosing.
    if (hostGroup) hostGroup.style.display = dashboardHosts.length > 1 ? '' : 'none';

    // The AIs as cards with their logos (Shawn, Nov 2026), and a way to add one.
    const list = document.getElementById('create-profiles');
    if (list) list.innerHTML = profileCardsHtml(createProfileId, 'setCreateProfile(this.dataset.id)');
}

async function setCreateHost(hostId: string): Promise<void> {
    createHost = hostId;
    await checkCreateReady();
}

async function setCreateProfile(profileId: string): Promise<void> {
    createProfileId = profileId;
    document.querySelectorAll<HTMLElement>('#create-profiles .create-profile-card[data-id]').forEach((el) => {
        const on = el.dataset.id === profileId;
        el.classList.toggle('selected', on);
        el.setAttribute('aria-checked', String(on));
    });
    await checkCreateReady();
}

// Creating is meaningless without a usable agent; say so up front rather than
// failing a minute later inside the classifier.
async function checkCreateReady(): Promise<void> {
    const warning = document.getElementById('create-no-agent');
    const classifyBtn = document.getElementById('create-classify-btn') as HTMLButtonElement;
    // No host at all (a Windows PC before WSL setup, or a machine without
    // Zeltro and no remotes): the way forward is setting one up, as on the
    // New Project screen.
    if (dashboardHosts.length === 0) {
        if (warning) {
            warning.innerHTML = `${escapeHtml(tr('dash.newProject.noHosts'))} ${escapeHtml(platformCaps?.wslSupported
                ? tr('wsl.empty.body') : platformCaps?.remoteOnly ? tr('dash.newProject.noHostsWindows') : tr('dash.newProject.noHostsOther'))}
                <div class="create-setup-actions">
                ${platformCaps?.wslSupported
                    ? `<button class="btn btn-primary btn-small" data-testid="create-setup-wsl"
                               onclick="closeModal(); showWslSetup('create')">${tr('wsl.card.setUp')}</button>` : ''}
                <button class="btn btn-secondary btn-small" data-testid="create-open-hosts"
                        onclick="closeModal(); showSettings('hosts')">${tr('dash.newProject.openHostSettings')}</button>
                </div>`;
            warning.style.display = 'block';
        }
        if (classifyBtn) classifyBtn.disabled = true;
        return;
    }
    const problem = await profileProblem(createProfileId, createHost);

    if (warning) {
        warning.innerHTML = escapeHtml(problem.message) + chooseAiButton(problem);
        warning.style.display = problem.message ? 'block' : 'none';
    }
    if (classifyBtn) classifyBtn.disabled = !!problem.message;
}

function setCreateStage(stage: 'idea' | 'thinking' | 'choose' | 'building'): void {
    const stages: Record<string, string> = {
        idea: 'create-stage-idea',
        thinking: 'create-stage-thinking',
        choose: 'create-stage-choose',
        building: 'create-stage-building'
    };

    for (const [name, id] of Object.entries(stages)) {
        const el = document.getElementById(id);
        // Building is a column whose output fills the window (styles.css).
        if (el) el.style.display = name === stage ? (name === 'building' ? 'flex' : 'block') : 'none';
    }
    document.getElementById('create-ai-modal')?.classList.toggle('building', stage === 'building');
    setModalBusy('create-ai-modal', stage === 'building');

    const classifyBtn = document.getElementById('create-classify-btn') as HTMLButtonElement;
    const confirmBtn = document.getElementById('create-confirm-btn') as HTMLButtonElement;
    const cancelBtn = document.getElementById('create-cancel-btn') as HTMLButtonElement;

    if (classifyBtn) classifyBtn.style.display = stage === 'idea' ? '' : 'none';
    if (confirmBtn) confirmBtn.style.display = stage === 'choose' ? '' : 'none';
    if (cancelBtn) {
        cancelBtn.textContent = stage === 'building' ? tr('common.close') : tr('common.cancel');
        // Nothing to cancel or go back to while the project is being made:
        // closing mid-way only looked like stopping it (Shawn, Oct 2026).
        // createDone() brings it back when the run ends.
        cancelBtn.style.display = stage === 'building' ? 'none' : '';
    }
    const starting = document.getElementById('create-starting');
    const output = document.getElementById('create-output');
    if (stage === 'building') {
        if (starting) starting.style.display = 'none';
        if (output) output.style.display = '';
    }
}

/** The create run has ended (failed, or finished with nothing more to build): Close is offered again. */
function createDone(): void {
    const cancelBtn = document.getElementById('create-cancel-btn') as HTMLButtonElement | null;
    if (cancelBtn) cancelBtn.style.display = '';
    setModalBusy('create-ai-modal', false);
}

async function handleClassifyIdea(): Promise<void> {
    const idea = (document.getElementById('create-idea') as HTMLTextAreaElement)?.value?.trim() || '';

    clearFieldErrors();
    if (!idea) {
        showFieldError('create-idea', tr('panel.createAi.ideaRequired'));
        return;
    }

    // A leading dash is read as a command-line flag. `zeltro create` honours
    // `--` so classification could be made to work, but the same text is later
    // handed to `zeltro ai`, where the AGENT's own CLI parses the dash — `--`
    // only stops Zeltro rejecting it, it does not make the agent accept it.
    // Half-working is worse than declining, so decline with a reason.
    if (idea.startsWith('-')) {
        showFieldError('create-idea', tr('panel.createAi.leadingDash'));
        return;
    }

    currentIdea = idea;
    if (!(await ensureAgentReady(createHost, createProfileId))) return;
    setCreateStage('thinking');

    const result: Classification = await ipcRenderer.invoke('classify-idea', idea, createHost, createProfileId);

    // Signed out (or the sign-in expired) since the check: sign in, then ask again.
    if (result.error === 'ai_not_signed_in' && (result as any).agent) {
        setCreateStage('idea');
        if (await signInAgent(createHost, String((result as any).agent))) await handleClassifyIdea();
        return;
    }

    if (result.status !== 'success' || result.candidates.length === 0) {
        setCreateStage('idea');
        showFieldError('create-idea', result.message || tr('panel.createAi.classifyFailed'));
        // The AI itself failed (a rejected key, a model the account can't use):
        // the message is its own error, and the fix is in the profile, so offer
        // that rather than a retry. (zeltro-cli e3abeba; "no_stack" is the other
        // code, for an idea the AI couldn't place.)
        if (result.error === 'agent_failed') {
            const err = document.getElementById('create-idea-error');
            if (err) {
                err.insertAdjacentHTML('beforeend', ` <button class="btn btn-secondary btn-small" data-testid="create-edit-profile"
                    onclick="closeAllModals(); showSettings('ai').then(() => editAiProfile('${escapeHtml(createProfileId)}'))">${
                    tr('panel.createAi.editProfile')}</button>`);
            }
        }
        // No usable agent: look again, so the panel offers choosing an AI
        // instead of a retry that can't work.
        if (result.error === 'ai_agent_unavailable') {
            hostAiCaps.delete(createHost);
            await checkCreateReady();
        }
        return;
    }

    renderClassification(result);
    setCreateStage('choose');
}

// Split out so the rendering can be tested with a fixture rather than a live
// AI round-trip, which is slow and non-deterministic.
function renderClassification(result: Classification): void {
    const list = document.getElementById('create-candidates');
    if (!list) return;

    // Rendering a classification makes it the current one. selectCandidate and
    // handleCreateFromChoice both read this, so setting it here keeps the two
    // in step and makes the function usable on its own.
    classification = result;

    // The CLI orders these apps-first, framework-last, and marks whichever kind
    // it actually recommends — not simply the first row.
    const recommendedIndex = result.candidates.findIndex((c) => c.kind === result.recommended);

    list.innerHTML = result.candidates.map((candidate, index) => {
        const tag = candidate.kind === 'app' ? tr('panel.createAi.tagApp')
            : candidate.kind === 'folder' ? tr('panel.createAi.tagFolder')
            : tr('panel.createAi.tagFramework');
        const badge = index === recommendedIndex
            ? `<span class="rec-badge">${tr('panel.createAi.recommended')}</span>`
            : '';

        return `
            <div class="candidate" onclick="selectCandidate(${index})" data-testid="candidate-${escapeHtml(candidate.slug)}">
                <div class="candidate-header">
                    <strong>${escapeHtml(candidate.display)}</strong>
                    <code class="app-slug">${escapeHtml(candidate.slug)}</code>
                    ${badge}
                </div>
                <p class="candidate-tag">${tag}</p>
                <p class="app-note">${escapeHtml(candidate.reason)}</p>
            </div>
        `;
    }).join('');

    // Prefill the name only when the idea implied a real subject; the CLI
    // returns null rather than inventing "flask-app", and that means ask.
    const nameInput = document.getElementById('create-name') as HTMLInputElement;
    const nameHelp = document.getElementById('create-name-help');
    if (nameInput) nameInput.value = result.project_name || '';
    if (nameHelp) {
        nameHelp.textContent = result.project_name
            ? tr('panel.createAi.nameHelp')
            : tr('panel.createAi.nameNeeded');
    }

    selectCandidate(recommendedIndex >= 0 ? recommendedIndex : 0);
}

function selectCandidate(index: number): void {
    if (!classification) return;

    const candidate = classification.candidates[index];
    if (!candidate) return;

    chosenCandidate = candidate;

    document.querySelectorAll('#create-candidates .candidate').forEach((el, i) => {
        el.classList.toggle('selected', i === index);
    });

    const dbGroup = document.getElementById('create-database-group');
    const dbSelect = document.getElementById('create-database') as HTMLSelectElement;
    const dbWhy = document.getElementById('create-database-why');
    const fixed = document.getElementById('create-fixed-db');
    const fixedText = document.getElementById('create-fixed-db-text');

    if (candidate.kind === 'folder') {
        // Nothing to run, so no database to choose.
        if (dbGroup) dbGroup.style.display = 'none';
        if (fixed) fixed.style.display = 'none';
    } else if (candidate.kind === 'app') {
        // The installer's compose fixes the engine — never offer a choice here.
        if (dbGroup) dbGroup.style.display = 'none';
        if (fixed) fixed.style.display = 'block';
        if (fixedText) {
            fixedText.textContent = candidate.database
                ? tr('panel.createAi.dbFixed', { database: candidate.database, app: candidate.display })
                : tr('panel.createAi.dbInternal', { app: candidate.display });
        }
    } else {
        if (fixed) fixed.style.display = 'none';
        if (dbGroup) dbGroup.style.display = 'block';

        // Offer only engines this framework actually supports, recommended first.
        const allowed = candidate.databases || [];
        const recommended = classification.database?.slug || '';
        const ordered = allowed.includes(recommended)
            ? [recommended, ...allowed.filter((d) => d !== recommended)]
            : allowed;

        if (dbSelect) {
            dbSelect.innerHTML = ordered.map((db, i) =>
                `<option value="${escapeHtml(db)}">${i === 0 && db === recommended
                    ? tr('panel.createAi.dbRecommendedOption', { database: escapeHtml(db) })
                    : escapeHtml(db)}</option>`
            ).join('');
        }
        if (dbWhy) {
            dbWhy.textContent = allowed.includes(recommended)
                ? (classification.database?.reason || '')
                : tr('panel.createAi.dbOnlySupported', { framework: candidate.display });
        }
    }

    const confirmBtn = document.getElementById('create-confirm-btn') as HTMLButtonElement;
    if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = candidate.kind === 'app'
            ? tr('panel.createAi.installApp', { app: candidate.display })
            : tr('panel.createAi.createProject', { framework: candidate.display });
    }
}

async function handleCreateFromChoice(): Promise<void> {
    if (!classification || !chosenCandidate) return;

    clearFieldErrors();

    const name = (document.getElementById('create-name') as HTMLInputElement)?.value?.trim() || '';
    const validation = validateProjectName(name);
    if (!validation.valid) {
        showFieldError('create-name', validation.error!);
        return;
    }

    const sanitized = sanitizeContainerName(name);
    if (!sanitized) {
        showFieldError('create-name', tr('panel.createAi.nameInvalid'));
        return;
    }

    // Only this machine's hosts file is this machine's business. A remote
    // create does its own sudo there, and on Windows there is no local sudo to
    // ask for at all.
    if (createHost === 'local') {
        const sudoOk = await ipcRenderer.invoke('ensure-sudo');
        if (!sudoOk) {
            showError(tr('panel.createAi.sudoFailed'));
            return;
        }
    }

    // Everything this run needs, taken now. The window can be closed while it
    // runs and a second Create with AI started, which replaces these globals;
    // read after the await, the first project would get the second's idea.
    const candidate = chosenCandidate;
    const idea = currentIdea;
    const host = createHost;
    const profileId = createProfileId;
    const customizationRequested = classification.customization_requested;
    installInProgress = true;
    const createOutput = document.getElementById('create-output');
    if (createOutput) createOutput.textContent = '';
    streamSkip['create-output'] = 0;
    createStreamActive = true;
    installStreamActive = false;
    setCreateStage('building');

    const title = document.getElementById('create-build-title');
    if (title) {
        title.textContent = candidate.kind === 'app'
            ? tr('panel.createAi.installing', { app: candidate.display, name: sanitized })
            : candidate.kind === 'folder'
            ? tr('panel.createAi.creatingFolder', { name: sanitized })
            : tr('panel.createAi.creating', { framework: candidate.display, name: sanitized });
    }

    // Phase 2 is deterministic and identical to the existing flows — no AI.
    const args = candidate.kind === 'app'
        ? ['install', candidate.slug, sanitized, '--one-off']
        : candidate.kind === 'folder'
        ? ['new', 'folder', sanitized, '--one-off']
        : ['new', candidate.slug, sanitized,
           ...((document.getElementById('create-database') as HTMLSelectElement)?.value
               ? ['--database', (document.getElementById('create-database') as HTMLSelectElement).value]
               : []),
           '--one-off'];

    try {
        // Routed to the chosen host. This used to spawn `zeltro` on this
        // machine no matter what — the same bug as the AI settings panel, and
        // just as fatal on Windows, where there is no local zeltro to spawn.
        const result = host === 'local'
            ? await ipcRenderer.invoke('execute-command-stream', 'zeltro', args)
            : await ipcRenderer.invoke('execute-zeltro-stream-on', host, args[0], args.slice(1));
        installInProgress = false;
        reconcileStreamOutput('create-output', { ...result, stdout: stripAnsi(result.stdout || '') });

        if (result.code !== 0) {
            showError(tr('panel.createAi.createFailed', { code: result.code }),
                { details: `zeltro ${args[0]} ${args[1] || ''}\n${stripAnsi(result.stdout || '')}\n${result.stderr || ''}`, redact: [sanitized] });
            if (title) title.textContent = tr('panel.createAi.createFailedTitle', { name: sanitized, code: result.code });
            createDone();
            return;
        }
        track('project_created', { method: 'ai', [args[0] === 'install' ? 'app' : 'framework']: String(args[1] || '') });
        // The project keeps the profile it was made with.
        await setProjectProfile(host, sanitized, profileId);

        // Kept with the project: otherwise the idea survives only in the agent's
        // transcript, if it keeps one. Best effort: a failed save must not stop
        // the build.
        if (idea) {
            ideaCache.set(projectKey(host, sanitized), idea);
            ipcRenderer.invoke('project-idea-save', host, sanitized, idea).catch(() => { /* best effort */ });
        }

        loadProjects();
        loadServices();

        // Phase 3. The build is skipped only for a ready-to-run app that the
        // idea asked nothing extra of — a framework scaffold is empty, so it
        // always needs building regardless of customization_requested.
        const needsBuild = !(candidate.kind === 'app' && customizationRequested === false);

        if (needsBuild) {
            // The CLI's own closing words ("project created", its next steps)
            // are for someone at a terminal; here they only sat on screen while
            // the agent started. The output goes, and what happens next shows.
            if (title) title.textContent = tr('panel.createAi.buildingIdea', { name: sanitized });
            const starting = document.getElementById('create-starting');
            if (createOutput) createOutput.style.display = 'none';
            if (starting) starting.style.display = '';
            // The setup is done: the window may close now, as the session
            // opening does.
            setModalBusy('create-ai-modal', false);
            await openBuildTerminal(sanitized, idea, host, profileId);
        } else {
            if (title) title.textContent = tr('panel.createAi.installedTitle', { app: candidate.display, name: sanitized });
            showSuccess(tr('panel.createAi.installedToast', { app: candidate.display, name: sanitized }));
            createDone();
        }
    } catch (error) {
        installInProgress = false;
        showError(tr('panel.createAi.createError', { error: (error as Error).message }));
        createDone();
    }
}

// ---------------------------------------------------------------------------
// AI SESSIONS — one terminal per project, filling the workspace
//
// The project list on the left is the tab strip. A project with a live session
// carries a terminal badge, and selecting its row brings that terminal up in
// the workspace, which it fills top to bottom and edge to edge. One is visible
// at a time; the rest keep running behind it.
//
// This replaced terminals hosted inside project tiles. Those had to be lifted
// out and put back on every ten-second poll, because the grid was rebuilt with
// innerHTML — which cost focus mid-sentence and a pile of machinery to prevent
// it. The workspace is never rebuilt, so none of that exists any more.
// ---------------------------------------------------------------------------

interface TerminalSession {
    id: string;
    key: string;          // stable per target, so re-opening focuses rather than duplicates
    label: string;
    term: any;
    fit: any;
    pane: HTMLElement;
    exited: boolean;
    status: string;
    project: string;
    hostId: string;
    /** Which AI profile it was opened with, shown in its bar. */
    profileLabel: string;
    /** The agent the profile runs; '' for a host default, read from the host. */
    agent: string;
    /** The profile it was opened with ('' for none). */
    profileId?: string;
    /** The agent said it needs the person (needs-input), until they type in its terminal. */
    askEvent?: boolean;
    startedAt: string;
    view: HTMLElement;
    /** When the pty last printed: the "working" sign under the App tab. */
    lastOutputAt?: number;
    /** The terminal question the App tab was last turned away from, if any. */
    promptShown?: string;
    promptSwitched?: boolean;
}

// Sessions outlive selection: choosing another project hides a terminal, it
// does not end it. Only the bar's × kills a pty. The main process already keys
// ptys by id, so nothing there needed changing.
const terminalSessions = new Map<string, TerminalSession>();
let activeTerminalId = '';
// The row the workspace is showing, whether or not it has a session.
let selectedProjectKey = '';

function sessionForProject(hostId: string, project: string): TerminalSession | undefined {
    return [...terminalSessions.values()].find((s) => s.hostId === hostId && s.project === project);
}

function splitProjectKey(key: string): { hostId: string; name: string } {
    const at = key.indexOf(':');
    return at < 0 ? { hostId: 'local', name: key } : { hostId: key.slice(0, at), name: key.slice(at + 1) };
}

function killTerminal(id: string): void {
    const session = terminalSessions.get(id);
    if (!session) return;

    ipcRenderer.invoke('pty-kill', id);
    try { session.term.dispose(); } catch (error) { /* already gone */ }
    terminalSessions.delete(id);
    // The tab stays, with its app and controls; the dock offers a new session.
    sq(session, '.dock-live')?.remove();
    session.view.classList.remove('agent-busy', 'exited');
    dockOfView(session.view)?.classList.remove('agent-busy', 'exited');
    const tab = tabFor(session.hostId, session.project);
    if (tab) renderDockIdle(tab);

    if (activeTerminalId === id) activeTerminalId = '';
    void publishBusSessions();
    // Redrawn now from what is already known, so the session's badge goes the
    // moment the session does; the status reload that follows takes seconds.
    renderProjects();
    loadProjects();
}

function closeActiveTerminal(): void {
    if (activeTerminalId) killTerminal(activeTerminalId);
}

// Kept name-based for the suite and older call sites; the host comes from the
// project list the way every other action finds it.
function closeProjectSession(projectName: string): void {
    const session = sessionForProject(hostOf(projectName), projectName);
    if (session) killTerminal(session.id);
}

// Shows a project's tab, made if it isn't open yet ('' shows Home). Nothing
// is started: openProject does that, for a click on Home.
function selectProject(key: string): void {
    if (key) {
        const { hostId, name } = splitProjectKey(key);
        if (!projectTabs.has(key) && !findProject(hostId, name)) key = '';
        else ensureProjectTab(hostId, name);
    }
    activeTabKey = key;
    selectedProjectKey = key;
    if (key) clearAttention(key);
    const { hostId, name } = splitProjectKey(key);
    const session = key ? sessionForProject(hostId, name) : undefined;
    activeTerminalId = session ? session.id : '';
    if (popout) popoutShow(key);
    renderWorkspace();
    renderTabStrip();
    if (session) setTimeout(() => { fitTerminal(session); session.term.focus(); }, 30);
}

// Home or the showing tab, each tab's app following its project's state, and
// the docks' details and controls.
function renderWorkspace(): void {
    const workspace = document.getElementById('workspace');
    const home = document.getElementById('home-view');
    if (!workspace || !home) return;
    home.style.display = activeTabKey ? 'none' : '';
    workspace.style.display = activeTabKey ? '' : 'none';
    const placeholder = document.getElementById('workspace-placeholder');
    if (placeholder) placeholder.style.display = 'none';

    for (const tab of projectTabs.values()) {
        tab.view.classList.toggle('active', tab.key === activeTabKey);
        // A project started, stopped or reloaded since: its app follows.
        syncSessionPreview(tab);
        renderDockHead(tab);
        if (!sessionForProject(tab.hostId, tab.project)) renderDockIdle(tab);
        const parsed = findProject(tab.hostId, tab.project);
        const ideaKey = tab.key;
        if (parsed && (parsed as any).has_idea && !ideaCache.has(ideaKey)) void loadProjectIdea(tab.hostId, tab.project, ideaKey);
        const idea = ideaCache.get(ideaKey);
        const controls = tab.dock.querySelector('.dock-controls');
        if (idea && controls && !controls.querySelector('.workspace-idea')) {
            controls.insertAdjacentHTML('beforeend', `
                <details class="workspace-idea" data-testid="workspace-idea">
                    <summary>${tr('panel.workspace.idea')}</summary>
                    <p class="workspace-idea-text" data-no-i18n>${escapeHtml(idea)}</p>
                </details>`);
        }
    }
    applyDockPlace();    renderTabStrip();
}

// Each project's original idea (x-metadata, saved by Create with AI), by
// project key: '' while loading or when unreadable, absent until asked. Asked
// once per project per run, and only when status says it has one.
const ideaCache = new Map<string, string>();

async function loadProjectIdea(hostId: string, name: string, key: string): Promise<void> {
    ideaCache.set(key, '');
    let idea = '';
    try { idea = await ipcRenderer.invoke('project-idea-get', hostId, name) || ''; } catch { /* none */ }
    ideaCache.set(key, idea);
    if (idea && projectTabs.has(key)) renderWorkspace();
}

// The pty has to be told the terminal's size whenever it changes, or its
// output wraps at the old width.
function fitTerminal(session: TerminalSession): void {
    // A hidden tab measures as zero and would resize the pty to nothing. It is
    // fitted again when its tab comes back (selectProject).
    if (!session.view.classList.contains('active')) return;
    const viewport = sq(session, '.session-viewport');
    if (!viewport || viewport.clientWidth === 0 || viewport.clientHeight === 0) return;
    try {
        session.fit.fit();
        ipcRenderer.invoke('pty-resize', session.id, session.term.cols, session.term.rows);
    } catch (error) {
        // A fit racing teardown is not worth surfacing.
    }
}

// One observer for every terminal's box. It covers the window resizing, the
// dock being dragged or moved, and a tab becoming visible: every case in which
// the terminal's column count goes stale.
let workspaceObserver: ResizeObserver | null = null;
let fitPending = false;
function watchWorkspaceSize(viewport?: Element | null): void {
    if (!workspaceObserver) {
        workspaceObserver = new ResizeObserver(() => {
            if (fitPending) return;
            fitPending = true;
            requestAnimationFrame(() => {
                fitPending = false;
                const active = terminalSessions.get(activeTerminalId);
                if (active) fitTerminal(active);
            });
        });
        const workspace = document.getElementById('workspace');
        if (workspace) workspaceObserver.observe(workspace);
    }
    if (viewport) workspaceObserver.observe(viewport);
}

function sessionStatus(session: TerminalSession): void {
    const label = sq(session, '.session-status');
    if (label) label.textContent = session.status;
    session.view.classList.toggle('exited', session.exited);
    dockOfView(session.view)?.classList.toggle('exited', session.exited);
}

// Type text into a session as if pasted, then press Enter.
//
// Bracketed paste when the program asked for it, which every agent CLI here
// does: without it, each newline in a multi-line message is an Enter, and the
// agent receives the first line alone and starts acting on it. The Enter goes
// separately and a beat later — sent in the same write, some TUIs take it as
// part of the paste and never submit.
function typeIntoSession(session: TerminalSession, text: string): void {
    const bracketed = !!session.term.modes?.bracketedPasteMode;
    const body = bracketed ? `\x1b[200~${text}\x1b[201~` : text.replace(/\r?\n/g, ' ');
    ipcRenderer.invoke('pty-input', session.id, body);
    setTimeout(() => ipcRenderer.invoke('pty-input', session.id, '\r'), 80);
}

// A session's part of its tab's dock: a bar that names it and its profile,
// shows its status, sizes its text, and ends it; the terminal; and the
// compose box.
function buildSessionView(session: TerminalSession): HTMLElement {
    const project = escapeHtml(session.project);
    const view = document.createElement('div');
    view.className = 'dock-live';
    view.dataset.sessionId = session.id;
    view.dataset.testid = `session-${session.project}`;

    const bar = document.createElement('div');
    bar.className = 'session-bar';
    bar.innerHTML = `
        <span class="session-label">${escapeHtml(session.label)}</span>
        ${session.profileLabel ? `<span class="session-profile" data-testid="session-profile-${project}"
            title="${tr('panel.session.aiProfile')}" data-i18n-title="panel.session.aiProfile">${escapeHtml(session.profileLabel)}</span>` : ''}
        <span class="session-status">${escapeHtml(session.status)}</span>
        <div class="font-size-control" title="${tr('panel.session.textSize')}" data-i18n-title="panel.session.textSize">
            <button class="icon-btn font-smaller" data-testid="font-smaller" aria-label="${tr('panel.session.smallerText')}" data-i18n-aria-label="panel.session.smallerText">A−</button>
            <span class="font-size-readout">${terminalFontSize}px</span>
            <button class="icon-btn font-larger" data-testid="font-larger" aria-label="${tr('panel.session.largerText')}" data-i18n-aria-label="panel.session.largerText">A+</button>
        </div>
        <button class="icon-btn icon-danger session-close"
                title="${tr('panel.session.endSession')}" data-i18n-title="panel.session.endSession" aria-label="${tr('panel.session.endSession')}" data-i18n-aria-label="panel.session.endSession"
                data-testid="session-close-${project}">${icon('close')}</button>
    `;
    bar.querySelector('.font-smaller')!.addEventListener('click', () => nudgeTerminalFontSize(-1));
    bar.querySelector('.font-larger')!.addEventListener('click', () => nudgeTerminalFontSize(1));
    bar.querySelector('.session-close')!.addEventListener('click', () => killTerminal(session.id));

    const viewport = document.createElement('div');
    viewport.className = 'session-viewport';
    viewport.appendChild(session.pane);
    // Capture phase, so xterm's own wheel handler never sees a Ctrl+scroll and
    // scrolls the buffer at the same time as the text changes size.
    viewport.addEventListener('wheel', (e: WheelEvent) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        e.stopPropagation();
        nudgeTerminalFontSize(e.deltaY < 0 ? 1 : -1);
    }, { passive: false, capture: true });

    // A compose box ALONGSIDE the terminal, not instead of it.
    //
    // An agent CLI is a poor text editor: no cursor movement worth the name, no
    // selection, and a stray Ctrl-C ends the session. Most people asking an agent
    // to change something are writing a sentence or two and want to fix a typo
    // halfway through. But the terminal remains fully typable, because a
    // one-keystroke answer to "proceed? (y/n)" is faster where it is asked.
    const compose = document.createElement('div');
    compose.className = 'tile-compose';
    compose.innerHTML = `
        <div class="ask-banner" data-testid="ask-banner-${project}" role="status" aria-live="polite">
            <span class="ask-banner-icon" aria-hidden="true">⌨</span>
            <span class="ask-banner-text" data-i18n="panel.session.asking">${tr('panel.session.asking')}</span>
            <button type="button" class="btn btn-primary btn-small" data-testid="ask-answer-${project}"
                    onclick="answerInTerminal('${project}')" data-i18n="panel.session.answerInTerminal">${tr('panel.session.answerInTerminal')}</button>
        </div>
        <div class="compose-bar" data-testid="compose-bar-${project}"
             title="${tr('panel.session.composeBarTitle')}" data-i18n-title="panel.session.composeBarTitle">
            <button class="compose-toggle" data-testid="compose-toggle-${project}"
                    aria-label="${tr('panel.session.hideMessageBox')}" title="${tr('panel.session.hideMessageBox')}">
                <span class="compose-chevron">▾</span> <span data-i18n="panel.session.messageAgent">${tr('panel.session.messageAgent')}</span></button>

            <span class="compose-grip" aria-hidden="true"></span>
        </div>
        <div class="compose-body">
        <div class="compose-input-wrap">
        <textarea class="tile-compose-input" rows="3"
                  data-testid="compose-input-${project}"
                  placeholder="${tr('panel.session.composePlaceholder')}" data-i18n-placeholder="panel.session.composePlaceholder"></textarea>
        <button type="button" class="compose-clear" data-testid="compose-clear-${project}"
                title="${tr('panel.session.clearMessage')}" data-i18n-title="panel.session.clearMessage"
                aria-label="${tr('panel.session.clearMessage')}" data-i18n-aria-label="panel.session.clearMessage">${icon('close')}</button>
        </div>
        <div class="tile-compose-actions">
            <button class="btn btn-secondary btn-small"
                    data-testid="compose-attach-${project}"
                    title="${tr('panel.session.attachFiles')}" data-i18n-title="panel.session.attachFiles"
                    onclick="attachFiles('${project}')">📎</button>
            <button class="btn btn-secondary btn-small mic-button"
                    data-testid="compose-mic-${project}"
                    title="${tr('panel.session.dictate')}" onclick="toggleDictation(this)">🎤</button>
            <button class="icon-btn icon-ai compose-send"
                    title="${tr('panel.session.sendTitle')}" data-i18n-title="panel.session.sendTitle" aria-label="${tr('common.send')}" data-i18n-aria-label="common.send"
                    data-testid="compose-send-${project}"
                    onclick="sendCompose('${project}')">${icon('send')}</button>
        </div>
        </div>`;
    compose.querySelector('.compose-toggle')!.addEventListener('click', () => {
        setComposeCollapsed(!composeLayout.collapsed);
        if (!composeLayout.collapsed) (compose.querySelector('.tile-compose-input') as HTMLTextAreaElement)?.focus();
    });
    wireComposeResize(compose.querySelector('.compose-bar') as HTMLElement);

    // Ctrl+Enter sends; plain Enter is a newline.
    //
    // The other way round is the chat convention, but this box is not a chat
    // box: it holds a paragraph describing a change, written over a minute or
    // two, and a stray Enter halfway through would fire it half-written at an
    // agent that then acts on it. Sending is the rarer, more consequential
    // action here, so it takes the deliberate chord.
    const input = compose.querySelector('.tile-compose-input') as HTMLTextAreaElement;
    // Clear: one click empties the box (Shawn, Nov 2026). Shown only with
    // something in it; sending, a pick or dictation changes the value too.
    const clear = compose.querySelector('.compose-clear') as HTMLButtonElement;
    const syncClear = () => clear.classList.toggle('shown', input.value.length > 0);
    input.addEventListener('input', syncClear);
    new MutationObserver(syncClear).observe(input, { attributes: true });
    setInterval(syncClear, 700);
    clear.addEventListener('click', () => { input.value = ''; syncClear(); input.focus(); });
    input.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            sendCompose(session.project);
        }
    });

    view.appendChild(bar);
    view.appendChild(viewport);
    view.appendChild(compose);
    // Tagged above, so a language change relabels the parts that stay put.
    applyI18n(view);
    // A new view has to agree with the current dictation setting, not the markup.
    setTimeout(refreshMicButtons, 0);
    return view;
}

// --- GitHub ----------------------------------------------------------------
//
// `zeltro new --github` creates the repository from the machine running the
// project, so gh has to be authenticated THERE. Per host, like services.

let aiHost = 'local';

async function setAiHost(hostId: string): Promise<void> {
    aiHost = hostId;
    await loadAiSettingsForm();
}

function renderAiHostPicker(): void {
    const sel = document.getElementById('ai-host') as HTMLSelectElement | null;
    if (!sel) return;

    // A host removed from settings leaves this pointing at nothing.
    if (!dashboardHosts.some((h) => h.id === aiHost)) {
        aiHost = dashboardHosts[0]?.id || 'local';
    }
    sel.innerHTML = dashboardHosts.map((h) =>
        `<option value="${escapeHtml(h.id)}"${h.id === aiHost ? ' selected' : ''}>${escapeHtml(h.label)}</option>`
    ).join('');
    // One host needs no choosing.
    const group = document.getElementById('ai-host-group');
    if (group) group.style.display = dashboardHosts.length > 1 ? '' : 'none';
}

let githubHost = 'local';
let githubStatus: any = null;

function setGithubHost(hostId: string): void {
    githubHost = hostId;
    void loadGithubStatus();
}

async function loadGithubStatus(): Promise<void> {
    const el = document.getElementById('github-status');
    if (el) el.innerHTML = `<p class="ssh-status testing">${tr('flow.github.checking')}</p>`;
    void loadGitIdentity();
    githubStatus = await ipcRenderer.invoke('get-github-status', githubHost);
    renderGithubStatus();
}

// The host's own git identity: `git config --global` there, the same thing
// `zeltro configure --git-name/--git-email` sets.
async function loadGitIdentity(): Promise<void> {
    const name = document.getElementById('git-identity-name') as HTMLInputElement | null;
    const email = document.getElementById('git-identity-email') as HTMLInputElement | null;
    const status = document.getElementById('git-identity-status');
    if (status) { status.textContent = ''; status.className = 'ssh-status'; }
    const id = await ipcRenderer.invoke('get-git-identity', githubHost);
    if (name) name.value = id.name || '';
    if (email) email.value = id.email || '';
}

async function saveGitIdentity(): Promise<void> {
    const name = (document.getElementById('git-identity-name') as HTMLInputElement | null)?.value || '';
    const email = (document.getElementById('git-identity-email') as HTMLInputElement | null)?.value || '';
    const status = document.getElementById('git-identity-status');
    const result = await ipcRenderer.invoke('set-git-identity', githubHost, name, email);
    if (status) {
        status.textContent = result.ok ? tr('page.settings.github.identitySaved')
            : tr('page.settings.github.identityFailed', { detail: result.detail || '' });
        status.className = `ssh-status ${result.ok ? 'ok' : 'bad'}`;
    }
}

function renderGithubHosts(): void {
    const sel = document.getElementById('github-host') as HTMLSelectElement | null;
    if (!sel) return;
    if (!dashboardHosts.some((h) => h.id === githubHost)) {
        githubHost = dashboardHosts[0]?.id || 'local';
    }
    sel.innerHTML = dashboardHosts.map((h) =>
        `<option value="${escapeHtml(h.id)}"${h.id === githubHost ? ' selected' : ''}>${escapeHtml(h.label)}</option>`).join('');
}

function renderGithubStatus(): void {
    const el = document.getElementById('github-status');
    if (!el || !githubStatus) return;
    const st = githubStatus;

    if (!st.installed) {
        el.innerHTML = `
            <p class="ssh-status bad" data-testid="github-missing">
                ${tr('flow.github.notInstalled')}</p>
            <p class="settings-note">${tr('flow.github.installHint_html')}</p>
            <div class="github-actions">
                <button class="btn btn-secondary btn-small" onclick="loadGithubStatus()">${tr('flow.github.checkAgain')}</button>
            </div>`;
        return;
    }

    if (!st.loggedIn) {
        // One click, as in the first run (github-web-login-start); a token
        // stays as the fallback, for an account where that's preferred.
        const g = githubConnect;
        const live = g.where === 'settings' && g.host === githubHost && g.phase !== 'idle';
        el.innerHTML = `
            <p class="ssh-status bad" data-testid="github-signed-out">${tr('flow.github.notSignedIn')}</p>
            ${live ? githubConnectHtml() : ''}
            <div class="github-actions">
                <button class="btn btn-primary btn-small" data-testid="github-connect"
                        ${live && (g.phase === 'starting' || g.phase === 'waiting') ? 'disabled' : ''}
                        onclick="startGithubConnect('settings', githubHost)">${tr(live && g.phase === 'error'
                            ? 'aiSetup.github.retry' : live && g.phase !== 'error' ? 'aiSetup.github.waiting' : 'aiSetup.github.connect')}</button>
                ${live && g.phase === 'waiting' ? `<button class="btn btn-secondary btn-small"
                        onclick="cancelGithubConnect()">${tr('common.cancel')}</button>` : ''}
            </div>
            <details class="github-token-fallback">
                <summary>${tr('flow.github.useToken')}</summary>
                <div class="form-group">
                    <label for="github-token">${tr('flow.github.tokenLabel')}</label>
                    <input type="password" id="github-token" data-testid="github-token"
                           placeholder="ghp_…">
                    <span class="form-help">
                        ${tr('flow.github.tokenHelp_html')}
                    </span>
                </div>
                <div class="github-actions">
                    <button class="btn btn-secondary btn-small" data-testid="github-signin"
                            onclick="githubSignIn()">${tr('flow.github.signIn')}</button>
                    <button class="btn btn-secondary btn-small"
                            onclick="openUrl('https://github.com/settings/tokens/new?scopes=repo,workflow&description=Zeltro')">
                        ${tr('flow.github.createToken')}</button>
                </div>
                <p class="settings-note">${tr('flow.github.tokenNote_html')}</p>
            </details>`;
        return;
    }

    const missing = st.missingScopes || [];
    el.innerHTML = `
        <p class="ssh-status ok" data-testid="github-signed-in">
            ${tr('flow.github.signedInAs_html', { login: escapeHtml(st.login) })}</p>
        ${missing.length > 0
            ? `<p class="ssh-status bad" data-testid="github-scopes">
                 ${tr('flow.github.missingScopes', { scopes: escapeHtml(missing.join(', ')) })}</p>`
            : ''}
        <p class="settings-note gh-version" data-no-i18n>${escapeHtml(st.version || '')}</p>
        <div class="github-actions">
            <button class="btn btn-secondary btn-small" onclick="loadGithubStatus()">${tr('flow.github.checkAgain')}</button>
            <button class="btn btn-danger btn-small" data-testid="github-signout"
                    onclick="githubSignOut()">${tr('flow.github.signOut')}</button>
        </div>`;
}

async function githubSignIn(): Promise<void> {
    const field = document.getElementById('github-token') as HTMLInputElement | null;
    const token = field?.value?.trim() || '';
    if (!token) { showError(tr('flow.github.pasteToken')); return; }

    const result = await ipcRenderer.invoke('github-login', githubHost, token);
    // Cleared either way: a token that failed is no more welcome in the DOM
    // than one that worked.
    if (field) field.value = '';
    if (result.ok) showSuccess(result.detail); else showError(result.detail);
    await loadGithubStatus();
}

function cancelGithubConnect(): void {
    void ipcRenderer.invoke('github-web-login-cancel');
    githubConnect.phase = 'idle';
    renderGithubStatus();
}

async function githubSignOut(): Promise<void> {
    if (!confirm(tr('flow.github.confirmSignOut'))) return;
    const result = await ipcRenderer.invoke('github-logout', githubHost);
    if (result.ok) showSuccess(result.detail); else showError(result.detail);
    await loadGithubStatus();
}

// --- Dictation -------------------------------------------------------------
//
// Whisper runs locally: the audio never leaves the machine, there is no API key
// and no per-minute cost. transformers.js rather than whisper.cpp because it is
// WASM — no native module to build per platform, which matters given Windows is
// a supported target and node-pty already taught us what that costs.
//
// The model is downloaded on first use and cached by the browser, so the first
// dictation is slow and later ones are not. Loading it at startup would make
// every launch pay for a feature most sessions never touch.

// Which speech model to use. Named for the result rather than the model, since
// "base" and "small" say nothing about the trade being made.
//
// Both are English-only: the .en variants are trained on English alone, which is
// what makes them this accurate at this size.
const DICTATION_MODELS: Record<string, { base: string; mb: number }> = {
    good: { base: 'Xenova/whisper-base',  mb: 180 },
    best: { base: 'Xenova/whisper-small', mb: 547 }
};

function dictationQuality(): 'good' | 'best' {
    return localStorage.getItem('zeltro-dictation-quality') === 'best' ? 'best' : 'good';
}

// English or multilingual, because that is the only choice there is: Whisper
// ships an English-only variant and one covering 99 languages, not a model per
// language. The multilingual one detects the language itself.
function dictationMultilingual(): boolean {
    return localStorage.getItem('zeltro-dictation-multilingual') === 'on';
}

// The .en model is the same download as the multilingual one and more accurate
// on English, having spent none of its capacity on the other 98 languages. So
// English is a free upgrade rather than a restriction.
function dictationModelId(): string {
    const model = DICTATION_MODELS[dictationQuality()]!;
    return dictationMultilingual() ? model.base : `${model.base}.en`;
}


async function setDictationLanguageMode(multilingual: boolean): Promise<void> {
    if (multilingual === dictationMultilingual()) return;
    localStorage.setItem('zeltro-dictation-multilingual', multilingual ? 'on' : 'off');
    await reloadSpeechModel();
}

// Shared by both settings: each switches which model is loaded, so the one in
// memory is the wrong one either way.
async function reloadSpeechModel(): Promise<void> {
    try { await whisperPipeline?.dispose?.(); } catch { /* nothing to free */ }
    whisperPipeline = null;
    whisperLoading = null;
    refreshMicButtons();
    // Only if dictation is already on: changing a setting should not trigger a
    // download nobody asked for.
    if (dictationEnabled()) await restoreDictation();
    renderDictationStatus();
}

async function setDictationQuality(quality: string): Promise<void> {
    if (quality !== 'good' && quality !== 'best') return;
    if (quality === dictationQuality()) return;
    localStorage.setItem('zeltro-dictation-quality', quality);
    await reloadSpeechModel();
}

// Off until someone turns it on, because turning it on costs a download.
// A feature that quietly downloads that on first click is a feature that
// surprises people on a metered connection.
function dictationEnabled(): boolean {
    return localStorage.getItem('zeltro-dictation') === 'on';
}

async function setDictationEnabled(on: boolean): Promise<void> {
    localStorage.setItem('zeltro-dictation', on ? 'on' : 'off');

    if (!on) {
        // Free the weights. A loaded Whisper sits on a few hundred MB of tensors,
        // and someone turning the feature off has said they are not using it —
        // holding that for the rest of the session would make "off" mean nothing
        // except a hidden button.
        //
        // The DOWNLOAD stays cached, so turning it back on is fast. Deleting it
        // would punish a person for changing their mind.
        try { await whisperPipeline?.dispose?.(); } catch { /* nothing to free */ }
        whisperPipeline = null;
        dictationState = 'off';
        stopLevelMeter();
        // A recording in flight has nowhere to go now.
        if (activeRecorder) {
            try { activeRecorder.recorder.stop(); } catch { /* already stopped */ }
            activeRecorder = null;
        }
        renderDictationStatus();
        refreshMicButtons();
        return;
    }

    // Fetch it now rather than at first use, so the wait happens where it was
    // asked for and can be watched.
    if (!whisperPipeline) {
        dictationState = 'downloading';
        dictationDetail = () => tr('flow.dictation.downloading');
        renderDictationStatus();
        try {
            await loadWhisper((msg) => {
                dictationState = msg ? 'downloading' : 'starting';
                dictationDetail = () => msg;
                renderDictationStatus();
            });
            dictationState = 'ready';
        } catch (error) {
            dictationState = 'error';
            const reason = (error as Error).message;
            dictationDetail = () => tr('flow.dictation.loadFailed', { error: reason });
        }
    } else {
        dictationState = 'ready';
    }

    renderDictationStatus();
    if (dictationState === 'ready') await listMicrophones();
    refreshMicButtons();
}

// Load the model again after a restart.
//
// The PREFERENCE survives a restart; the loaded model does not — it is a few
// hundred MB of tensors in this process's memory. Nothing reloaded it, so a
// relaunch left a ticked "Enable dictation" box above an empty panel and no mic
// buttons anywhere. It looked like the setting had not saved. Unchecking and
// re-checking was the only way back, which is not something anyone should have
// to discover.
//
// The download is cached, so this is a load rather than a fetch — seconds, not
// minutes — but it is still reported, because on a slow machine silence for
// several seconds is indistinguishable from nothing happening.
async function restoreDictation(): Promise<void> {
    if (whisperPipeline || !dictationEnabled()) return;

    dictationState = 'starting';
    renderDictationStatus();
    try {
        await loadWhisper((msg) => {
            // A download here means the cache was cleared since last time.
            dictationState = msg ? 'downloading' : 'starting';
            dictationDetail = () => msg;
            renderDictationStatus();
        });
        dictationState = 'ready';
        await listMicrophones();
    } catch (error) {
        dictationState = 'error';
        const reason = (error as Error).message;
        dictationDetail = () => tr('flow.dictation.loadFailed', { error: reason });
    }
    renderDictationStatus();
    refreshMicButtons();
}

// --- Microphone selection and level ----------------------------------------

function dictationDeviceId(): string { return localStorage.getItem('zeltro-mic-device') || ''; }
function dictationGain(): number { return parseFloat(localStorage.getItem('zeltro-mic-gain') || '1') || 1; }

function setDictationDevice(id: string): void {
    localStorage.setItem('zeltro-mic-device', id);
    startLevelMeter();
}

function setDictationGain(value: string): void {
    localStorage.setItem('zeltro-mic-gain', value);
    const label = document.getElementById('dictation-gain-value');
    if (label) label.textContent = `${parseFloat(value).toFixed(1)}×`;
}

// Labels are only populated once permission has been granted, so ask first —
// otherwise the list is a set of blank entries with opaque ids.
async function listMicrophones(): Promise<void> {
    const select = document.getElementById('dictation-device') as HTMLSelectElement | null;
    if (!select) return;
    try {
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
        probe.getTracks().forEach((t) => t.stop());
    } catch {
        select.innerHTML = `<option value="">${tr('flow.dictation.noMicAccess')}</option>`;
        return;
    }

    const devices = (await navigator.mediaDevices.enumerateDevices())
        .filter((d) => d.kind === 'audioinput');
    select.innerHTML = devices.map((d, i) =>
        `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || tr('flow.dictation.microphoneN', { n: i + 1 }))}</option>`).join('');
    if (dictationDeviceId()) select.value = dictationDeviceId();

    const gainInput = document.getElementById('dictation-gain') as HTMLInputElement | null;
    if (gainInput) gainInput.value = String(dictationGain());
    setDictationGain(String(dictationGain()));
    startLevelMeter();
}

let levelStream: MediaStream | null = null;
let levelCtx: AudioContext | null = null;
let levelTimer: number | null = null;

// A live level bar, because "is this microphone the one that hears me" cannot be
// answered by a device name — several will be plausible and only one is plugged in.
async function startLevelMeter(): Promise<void> {
    stopLevelMeter();
    const bar = document.getElementById('dictation-level');
    if (!bar) return;

    try {
        const id = dictationDeviceId();
        levelStream = await navigator.mediaDevices.getUserMedia({
            audio: id ? { deviceId: { exact: id } } : true
        });
        levelCtx = new AudioContext();
        const src = levelCtx.createMediaStreamSource(levelStream);
        const analyser = levelCtx.createAnalyser();
        analyser.fftSize = 512;
        src.connect(analyser);

        const data = new Uint8Array(analyser.frequencyBinCount);
        levelTimer = window.setInterval(() => {
            analyser.getByteTimeDomainData(data);
            let peak = 0;
            for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
            bar.style.width = `${Math.min(100, peak * dictationGain() * 100)}%`;
        }, 100);
    } catch (error) {
        bar.style.width = '0%';
    }
}

function stopLevelMeter(): void {
    if (levelTimer !== null) { clearInterval(levelTimer); levelTimer = null; }
    levelStream?.getTracks().forEach((t) => t.stop());
    levelStream = null;
    void levelCtx?.close();
    levelCtx = null;
}

// An explicit state rather than inferring one from whether the pipeline exists.
//
// Inferring it meant anything that re-rendered mid-download — switching settings
// tabs, for one — replaced the progress with a bare "Preparing…" that then never
// changed. It read as stuck because there was nothing left to say otherwise.
type DictationState = 'off' | 'downloading' | 'starting' | 'ready' | 'error';
let dictationState: DictationState = 'off';
// How to say the current status, not the words themselves: kept as text, a
// language change left an error sitting in the old language until the next
// state change.
let dictationDetail: () => string = () => '';

function renderDictationStatus(): void {
    const el = document.getElementById('dictation-status');
    const group = document.getElementById('dictation-device-group');
    if (!el) return;

    if (group) group.style.display = dictationState === 'ready' ? '' : 'none';

    const line: Record<DictationState, string> = {
        off: '',
        // Percentage included so a slow connection still looks like movement.
        downloading: `<p class="ssh-status testing" data-testid="dictation-progress">${escapeHtml(dictationDetail())}</p>`,
        starting: `<p class="ssh-status testing" data-testid="dictation-progress">${tr('flow.dictation.starting')}</p>`,
        ready: `<p class="ssh-status ok" data-testid="dictation-ready">${tr('flow.dictation.ready')}</p>`,
        error: `<p class="ssh-status bad" data-testid="dictation-error">${escapeHtml(dictationDetail())}</p>`
    };
    el.innerHTML = line[dictationState];
}

// Mic buttons exist only when dictation is on and ready. A button that responds
// Greyed out rather than hidden when dictation is off.
//
// Hiding it meant the compose box quietly had a different set of buttons
// depending on a setting three tabs away, and nothing on screen said the
// feature existed. A disabled control is discoverable; an absent one is not.
function refreshMicButtons(): void {
    const ready = dictationEnabled() && Boolean(whisperPipeline);
    inAllWindows('.mic-button').forEach((b) => {
        const button = b as HTMLButtonElement;
        button.style.display = '';
        button.disabled = !ready;
        button.classList.toggle('mic-button-off', !ready);
        button.title = ready
            ? tr('flow.dictation.dictate')
            : dictationEnabled()
                ? tr('flow.dictation.preparing')
                : tr('flow.dictation.offTitle');
    });
}

let whisperPipeline: any = null;
let whisperLoading: Promise<any> | null = null;
let activeRecorder: { recorder: { stop: () => Promise<void> }; target: HTMLTextAreaElement } | null = null;

async function loadWhisper(onProgress?: (msg: string) => void): Promise<any> {
    if (whisperPipeline) return whisperPipeline;
    if (whisperLoading) return whisperLoading;

    whisperLoading = (async () => {
        const { pipeline, env } = require('@huggingface/transformers');
        // No local model directory is shipped, so do not look for one — without
        // this it probes a path that will never exist and the failure reads as a
        // missing file rather than a download.
        env.allowLocalModels = false;
        // Downloaded models go in Zeltro's own settings folder. The library's
        // default is a .cache beside its own files — inside app.asar in a
        // packaged build, which is read-only, so the model could never be kept.
        env.cacheDir = await ipcRenderer.invoke('get-models-dir');

        const pipe = await pipeline('automatic-speech-recognition', dictationModelId(), {
            progress_callback: (p: any) => {
                if (p.status === 'progress' && p.total) {
                    onProgress?.(tr('flow.dictation.downloadingPercent', { percent: Math.round((p.loaded / p.total) * 100) }));
                }
            }
        });
        whisperPipeline = pipe;
        return pipe;
    })();

    try { return await whisperLoading; } finally { whisperLoading = null; }
}

// Down to 16kHz mono, which is what Whisper takes.
//
// Plain linear interpolation rather than a WebAudio resampler. Speech at 16k is
// forgiving, and the alternative pulls in an API this Electron build cannot be
// trusted with — see captureMicrophone.
function resampleTo16k(input: Float32Array, inputRate: number): Float32Array {
    if (inputRate === 16000) return input;
    const ratio = inputRate / 16000;
    const out = new Float32Array(Math.floor(input.length / ratio));
    for (let i = 0; i < out.length; i++) {
        const at = i * ratio;
        const lo = Math.floor(at);
        const hi = Math.min(lo + 1, input.length - 1);
        const frac = at - lo;
        out[i] = input[lo]! * (1 - frac) + input[hi]! * frac;
    }
    return out;
}

// The textarea this mic button belongs to. Both entry points — a project tile
// and Create with AI — use the same button, so it finds its own box rather than
// each caller passing one.
function boxForMic(button: HTMLElement): HTMLTextAreaElement | null {
    const scope = button.closest('.tile-compose') || button.closest('.dictation-scope');
    return (scope?.querySelector('textarea') as HTMLTextAreaElement | null) || null;
}

async function toggleDictation(button: HTMLElement): Promise<void> {
    if (!dictationEnabled()) {
        showError(tr('flow.dictation.offError'));
        return;
    }
    if (activeRecorder) { stopDictation(button); return; }

    const target = boxForMic(button);
    if (!target) return;

    let stream: MediaStream;
    try {
        const chosen = dictationDeviceId();
        stream = await navigator.mediaDevices.getUserMedia({
            audio: chosen ? { deviceId: { exact: chosen } } : true
        });
    } catch (error) {
        // Denied or absent. Saying which is the difference between "click allow"
        // and "this machine has no microphone".
        showError(tr('flow.dictation.noMicrophone', { error: (error as Error).message }));
        return;
    }

    // Raw samples, not a recording.
    //
    // The obvious route is MediaRecorder -> Blob -> decodeAudioData, and
    // decodeAudioData CRASHES this Electron's renderer — not throws, crashes,
    // so nothing can catch it. Reproduced on a synthetic in-memory WAV with no
    // file access involved, in a normal desktop session as well as a headless
    // one, which rules out both the harness and codec licensing.
    //
    // Tapping the stream gives Float32 samples directly. No container, no codec,
    // and no decode step to crash in.
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const blocks: Float32Array[] = [];

    const gain = dictationGain();
    processor.onaudioprocess = (e) => {
        // Copied, because the event's buffer is reused for the next block. Gain
        // is applied here rather than with a GainNode so the samples Whisper
        // sees are the ones the level meter showed.
        const block = new Float32Array(e.inputBuffer.getChannelData(0));
        if (gain !== 1) {
            for (let i = 0; i < block.length; i++) {
                block[i] = Math.max(-1, Math.min(1, block[i]! * gain));
            }
        }
        blocks.push(block);
    };
    source.connect(processor);
    // ScriptProcessor only runs while connected to a destination, even though
    // nothing should be audible — so the gain is zeroed rather than skipped.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    processor.connect(mute);
    mute.connect(ctx.destination);

    const recorder = {
        stop: async () => {
            processor.disconnect();
            source.disconnect();
            mute.disconnect();
            stream.getTracks().forEach((t) => t.stop());

            button.classList.remove('recording');
            button.textContent = '⏳';

            const total = blocks.reduce((n, b) => n + b.length, 0);
            const joined = new Float32Array(total);
            let at = 0;
            for (const b of blocks) { joined.set(b, at); at += b.length; }
            const audio = resampleTo16k(joined, ctx.sampleRate);
            await ctx.close();

            try {
                const pipe = await loadWhisper((msg) => { button.title = msg; });
                const result = await pipe(audio);
                const text = (result?.text || '').trim();
                if (text) {
                    // Appended, not replaced: dictation adds to what is already
                    // typed rather than discarding it.
                    target.value = target.value ? `${target.value.trimEnd()} ${text}` : text;
                    target.focus();
                } else {
                    showError(tr('flow.dictation.nothingTranscribed'));
                }
            } catch (error) {
                showError(tr('flow.dictation.failed', { error: (error as Error).message }));
            } finally {
                button.textContent = '🎤';
                button.title = tr('flow.dictation.dictate');
                activeRecorder = null;
            }
        }
    };

    activeRecorder = { recorder, target };
    button.classList.add('recording');
    button.textContent = '⏹';
    button.title = tr('flow.dictation.stop');
}

function stopDictation(button: HTMLElement): void {
    if (!activeRecorder) return;
    void activeRecorder.recorder.stop();
}

// Send the compose box's contents to the agent, then clear it.
//
// A trailing carriage return submits it, the same as pressing Enter in the
// terminal would.
// Attach files to a project and reference them in the message being written.
//
// The reference goes into the COMPOSE BOX rather than straight to the agent.
// Sending on its own would interrupt whatever the agent is mid-way through, and
// a bare path tells it nothing about what to do with the file — the person
// attaching it is the one who knows that.
//
// No extraction here either: Claude, Codex and Gemini read PDFs, images and
// documents themselves, and better than a bundled parser would. Handing over a
// path is what makes the file usable, not describing it first.
// Messages pinned inside a project's tile, where its terminal would have gone.
//
// Held in state rather than written once into the DOM: the grid is rebuilt on
// every ten-second poll, so a notice written directly survived less than ten
// seconds — barely better than the toast it was meant to replace. Re-applied
// after each render, next to the terminals, which are restored the same way.
const tileNotices = new Map<string, string>();

// Projects that are mid-action, and what to say about each.
//
// Held in state like the notices, because the grid is rebuilt on every
// ten-second poll — an overlay written straight into a card would vanish partway
// through the very operation it is reporting.
const busyTiles = new Map<string, string>();

// Starting one project used to block the whole window. It is one tile's
// business: everything else stays usable, and the thing that is working is the
// thing that looks like it.
function setTileBusy(project: string, label: string): void {
    busyTiles.set(project, label);
    paintTileBusy();
}

function clearTileBusy(project: string): void {
    busyTiles.delete(project);
    document.querySelector(`[data-testid="tile-busy-${CSS.escape(project)}"]`)?.remove();
    const card = document.querySelector(`.project-card[data-project="${CSS.escape(project)}"]`);
    card?.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = false));
}

function paintTileBusy(): void {
    for (const [project, label] of busyTiles) {
        const card = document.querySelector(`.project-card[data-project="${CSS.escape(project)}"]`);
        if (!card || card.querySelector('.tile-busy')) continue;

        // Its own buttons go dead: a second Start while the first is running is
        // never what someone means.
        card.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = true));

        const busy = document.createElement('div');
        busy.className = 'tile-busy';
        busy.setAttribute('data-testid', `tile-busy-${project}`);
        busy.innerHTML = `<div class="robot-reveal tile-robot"></div>
            <span>${escapeHtml(label)}</span>`;
        card.appendChild(busy);
    }
}

function showTileNotice(project: string, message: string): void {
    tileNotices.set(project, message);
    paintTileNotices();
}

function dismissTileNotice(project: string): void {
    tileNotices.delete(project);
    document.querySelector(`[data-testid="tile-notice-${CSS.escape(project)}"]`)?.remove();
}

function paintTileNotices(): void {
    for (const [project, message] of tileNotices) {
        const host = document.querySelector(`[data-notice-host="${CSS.escape(project)}"]`);
        if (!host) continue;
        // A session that has since opened is the better answer to the same
        // question, so the notice steps aside rather than sitting above it.
        if (sessionForProject(hostOf(project), project)) { tileNotices.delete(project); continue; }
        if (host.querySelector('.tile-notice')) continue;

        const notice = document.createElement('div');
        notice.className = 'tile-notice';
        notice.setAttribute('data-testid', `tile-notice-${project}`);
        notice.innerHTML = `<span>${escapeHtml(message)}</span>
            <button class="btn btn-secondary btn-small"
                    onclick="dismissTileNotice('${escapeHtml(project)}')">${tr('common.dismiss')}</button>`;
        host.appendChild(notice);
    }
}

async function attachFiles(project: string): Promise<void> {
    const paths: string[] = await ipcRenderer.invoke('choose-files');
    if (!paths || paths.length === 0) return;

    const host = hostOf(project);
    const box = document.querySelector(
        `[data-testid="compose-input-${CSS.escape(project)}"]`) as HTMLTextAreaElement | null;
    const button = document.querySelector(
        `[data-testid="compose-attach-${CSS.escape(project)}"]`) as HTMLButtonElement | null;

    // A large file over sftp is not instant, and a button that looks idle
    // invites a second click that uploads everything twice.
    if (button) { button.disabled = true; button.textContent = '⏳'; }

    try {
        const result = await ipcRenderer.invoke('attach-files', host, project, paths);
        if (!result.ok) { showError(result.error || tr('flow.attach.failed')); return; }

        // Named, not counted: the agent needs the paths, and so does the person
        // deciding what to say about them.
        const list = result.attached.join(', ');
        showSuccess(tr('flow.attach.attached', { files: list }));

        if (box) {
            const lead = box.value.trim() ? box.value.replace(/\s*$/, '\n') : '';
            box.value = `${lead}${tr('flow.attach.composeLead', { files: list })}`;
            box.focus();
            // Caret at the end, ready for the sentence saying what to do with it
            // — the only part the person still has to write.
            box.setSelectionRange(box.value.length, box.value.length);
        }
    } finally {
        if (button) { button.disabled = false; button.textContent = '📎'; }
    }
}

function sendCompose(project: string): void {
    const session = sessionForProject(hostOf(project), project);
    const input = session?.view.querySelector('.tile-compose-input') as HTMLTextAreaElement | null;
    if (!session || !input) { showError(tr('flow.compose.sessionEnded')); return; }

    const text = input.value;
    if (!text.trim()) return;

    typeIntoSession(session, text);
    noteTurnStarted(session.id);
    // The outline in the preview was for this message.
    const page = session.view.querySelector('webview') as any;
    if (page) void ipcRenderer.invoke('preview-pick-clear', page.getWebContentsId()).catch(() => null);
    input.value = '';
    input.focus();
}

interface AgentTerminalOptions {
    title: string;
    status: string;
    cwd: string;
    command: string;
    args: string[];
    sessionKey: string;
    /** Shown if the pty cannot start, so the user can run it themselves. */
    fallbackHint?: string;
    /** The project this session belongs to. */
    project?: string;
    /** Old name for `project`, still accepted. */
    tileProject?: string;
    /** Which machine the command runs on. Defaults to this one. */
    hostId?: string;
    /** The AI profile to run it with; absent means the host's own default. */
    profileId?: string;
}

// One embedded-terminal implementation for both agent entry points: the build
// hand-off after `create`, and "Modify with AI" on an existing project.
async function openAgentTerminal(options: AgentTerminalOptions): Promise<void> {
    const { Terminal } = require('@xterm/xterm');
    const { FitAddon } = require('@xterm/addon-fit');

    const project = options.project || options.tileProject || '';
    const hostId = options.hostId || 'local';
    const workspace = document.getElementById('workspace');
    if (!workspace || !project) {
        showError(tr('flow.terminal.nowhereToOpen', { command: options.fallbackHint || '' }));
        return;
    }

    closeModal();

    // Re-opening the same target brings the live session up rather than
    // starting a second agent in the same directory.
    const existing = [...terminalSessions.values()].find((s) => s.key === options.sessionKey && !s.exited)
        || sessionForProject(hostId, project);
    if (existing && !existing.exited) {
        selectProject(projectKey(existing.hostId, existing.project));
        return;
    }
    // The agent has to be on the host, and signed in if the profile runs on a
    // subscription, before a session can do anything.
    if (options.profileId && !(await ensureAgentReady(hostId, options.profileId))) return;

    // A finished session for this project is replaced, not stacked beside it.
    if (existing) killTerminal(existing.id);

    // The chooser has always loaded profiles by now, but nothing guarantees
    // every caller came through it, and an unnamed session is a session whose
    // bar cannot say which agent is driving it.
    if (options.profileId && !aiProfiles.some((p) => p.id === options.profileId)) await loadAiProfiles();
    const profile = options.profileId ? aiProfiles.find((p) => p.id === options.profileId) : undefined;

    const id = `${options.sessionKey}-${performance.now()}`;
    const pane = document.createElement('div');
    pane.className = 'terminal-pane';
    pane.dataset.sessionId = id;

    const term = new Terminal({
        fontSize: terminalFontSize,
        fontFamily: "'JetBrains Mono', ui-monospace, monospace",
        // Fully typable — keystrokes go straight to the pty, so the cursor is
        // shown. An agent asking yes/no is faster to answer in place.
        cursorBlink: true,
        theme: terminalThemeFor(currentTheme)
    });
    const fit = new FitAddon();
    term.loadAddon(fit);

    const session: TerminalSession = {
        id, key: options.sessionKey, label: options.title,
        term, fit, pane, exited: false, status: options.status,
        project, hostId,
        profileLabel: profile ? profile.name : '',
        agent: profile ? profile.agent : '',
        profileId: options.profileId || '',
        startedAt: new Date().toISOString(),
        view: document.createElement('div')
    };
    // In the project's tab: its view is the session's view, and the session's
    // bar, terminal and message box go in the tab's dock.
    const tab = ensureProjectTab(hostId, project);
    session.view = tab.view;
    const live = buildSessionView(session);
    const slot = tab.dock.querySelector('.dock-session') as HTMLElement;
    slot.innerHTML = '';
    slot.appendChild(live);
    terminalSessions.set(id, session);

    // The tab has to be showing before xterm measures it, or the first fit
    // reports zero rows and the pty starts sized for nothing.
    selectProject(tab.key);
    term.open(pane);
    // xterm labels its hidden input for screen readers itself, in English.
    term.textarea?.setAttribute('data-i18n-aria-label', 'panel.session.terminalInput');
    term.textarea?.setAttribute('aria-label', tr('panel.session.terminalInput'));
    term.onData((data: string) => {
        // Answered (or being answered) in the terminal: the banner goes.
        if (session.askEvent) { session.askEvent = false; checkTerminalQuestion(session); }
        if (data.includes('\r')) noteTurnStarted(id);
        ipcRenderer.invoke('pty-input', id, data);
    });
    watchWorkspaceSize(live.querySelector('.session-viewport'));
    renderProjects();
    fitTerminal(session);
    term.focus();
    // Until the agent draws its own screen (a few seconds over SSH or WSL),
    // the terminal says what it is waiting for rather than sitting blank.
    term.writeln(`\x1b[2m${tr('flow.session.startingAgent')}\x1b[0m`);

    const started = await ipcRenderer.invoke('pty-start-on', hostId,
        id, options.cwd, options.command, options.args, options.profileId || '',
        term.cols, term.rows, projectUnattended(hostId, project));
    if (started.ok) {
        const profile = aiProfiles.find((p) => p.id === options.profileId);
        track('ai_session_opened', {
            agent: profile?.agent || hostAiCaps.get(hostId)?.agent || '',
            host_kind: hostId === 'local' ? 'local' : hostId === WSL_HOST ? 'wsl' : 'ssh'
        });
    }

    if (!started.ok) {
        term.writeln(`\r\n\x1b[31m${tr('flow.terminal.couldNotStart')}\x1b[0m`);
        term.writeln(`\x1b[2m${started.error || ''}\x1b[0m`);
        term.writeln('');
        term.writeln(tr('flow.terminal.runYourself'));
        term.writeln(`\x1b[36m  ${options.fallbackHint || `cd ${options.cwd} && ${options.command} ${options.args.join(' ')}`}\x1b[0m`);
        session.status = tr('flow.terminal.unavailable');
        session.exited = true;
        sessionStatus(session);
        return;
    }
    void publishBusSessions();
}

// ---------------------------------------------------------------------------
// AI PROFILES
//
// Named agent setups — agent, model, endpoint, key — kept by the GUI. Every
// session picks one: Modify asks which, Create with AI has a dropdown, and
// whichever is marked default is pre-selected in both.
//
// "Host default" is built in and always present. It means "no override: use
// whatever `zeltro ai-set` says on the project's host", which is exactly what
// Zeltro did before profiles existed, so it keeps working on a CLI too old to
// run a profile per session.
//
// A profile's key never reaches this process. The main process holds it
// encrypted and turns the chosen profile into environment variables on the
// host at the moment a session starts.
// ---------------------------------------------------------------------------

// A profile is an agent and how it signs in (Shawn, Oct 2026). There is no
// "Host default" any more: what the CLI on a host happens to be set to is not
// something people know about, so the app always runs a profile, and one of
// them is the default. With none at all, Zeltro simply has no AI.
type AiAuth = 'subscription' | 'api_key' | 'endpoint';

interface AiProfile {
    id: string;
    name: string;
    agent: string;
    auth: AiAuth;
    model: string;
    apiBase: string;
    hasKey: boolean;
}

let aiProfiles: AiProfile[] = [];
/** '' when there are no profiles. */
let defaultAiProfileId = '';
/** "host:project" -> profile id, for projects not on the default. */
let projectProfiles: Record<string, string> = {};
/** "host:project" -> false for a project whose AI asks before each step. */
let projectUnattendedOff: Record<string, boolean> = {};

async function loadAiProfiles(): Promise<void> {
    const store = await ipcRenderer.invoke('get-ai-profiles');
    aiProfiles = store?.profiles || [];
    defaultAiProfileId = aiProfiles.some((p) => p.id === store?.defaultId) ? store.defaultId : (aiProfiles[0]?.id || '');
    projectProfiles = store?.projects || {};
    projectUnattendedOff = store?.unattended || {};
}

/** Whether a project's AI works without asking before each step (on unless turned off). */
function projectUnattended(hostId: string, project: string): boolean {
    return projectUnattendedOff[`${hostId}:${project}`] !== false;
}

async function setProjectUnattended(key: string, on: boolean): Promise<void> {
    const { hostId, name } = splitProjectKey(key);
    await ipcRenderer.invoke('set-project-unattended', hostId, name, on);
    if (on) delete projectUnattendedOff[key]; else projectUnattendedOff[key] = false;
    track('project_unattended', { result: on ? 'on' : 'off' });
    const live = sessionForProject(hostId, name);
    if (live && !live.exited) showNotification(tr('panel.dock.unattendedNext'), 'info', 5000);
    const tab = projectTabs.get(key);
    if (tab) renderDockHead(tab);
}

/** The profile a project's AI runs as: its own, else the default, else '' (no AI). */
function projectProfileId(hostId: string, project: string): string {
    const own = projectProfiles[`${hostId}:${project}`];
    return own && aiProfiles.some((p) => p.id === own) ? own : defaultAiProfileId;
}

// The "AI profile" dropdown in the project forms: every profile, the given one
// (or the default) selected. Hidden when there are none: no AI, no question.
// Every way of adding a project asks which AI works on it (Shawn, Nov 2026),
// as the same cards with logos as Create with AI. The select stays, hidden,
// as what the forms read (selectedProfile). With no AI yet, the one card sets
// one up; the project can still be made without.
const PROFILE_CARD_SELECTS = new Set(['project-ai-profile', 'folder-ai-profile', 'add-folder-ai-profile', 'import-ai-profile', 'install-ai-profile']);

async function fillProfileSelect(selectId: string, selected = ''): Promise<void> {
    await loadAiProfiles();
    const sel = document.getElementById(selectId) as HTMLSelectElement | null;
    if (!sel) return;
    const group = sel.closest('.project-ai-profile') as HTMLElement | null;
    const cards = PROFILE_CARD_SELECTS.has(selectId);
    if (group) group.style.display = aiProfiles.length || cards ? '' : 'none';
    const pick = selected || defaultAiProfileId;
    sel.innerHTML = aiProfiles.map((p) => `<option value="${escapeHtml(p.id)}"${p.id === pick ? ' selected' : ''}>${
        p.id === defaultAiProfileId ? tr('panel.createAi.defaultProfileOption', { name: escapeHtml(p.name) }) : escapeHtml(p.name)}</option>`).join('');
    if (!cards) return;
    sel.style.display = 'none';
    let list = group?.querySelector('.create-profile-list') as HTMLElement | null;
    if (!list && group) {
        list = document.createElement('div');
        list.className = 'create-profile-list';
        list.setAttribute('role', 'radiogroup');
        list.dataset.testid = `${selectId}-cards`;
        group.appendChild(list);
    }
    if (list) list.innerHTML = profileCardsHtml(pick, `pickProfileCard('${selectId}', this.dataset.id)`, selectId);
}

// The AIs as cards with their logos, the picked one selected, and a card to
// add one. `onPick` runs with `this` the card.
function profileCardsHtml(picked: string, onPick: string, testPrefix = 'create-profile'): string {
    return aiProfiles.map((p) => {
        const id = escapeHtml(p.id);
        const on = p.id === picked;
        return `
        <button type="button" role="radio" aria-checked="${on}" class="create-profile-card${on ? ' selected' : ''}"
                data-id="${id}" data-testid="${testPrefix}-${id}" onclick="${onPick}">
            ${aiLogo(p.agent)}
            <span class="create-profile-text">
                <span class="create-profile-name">${escapeHtml(aiProfileLabel(p))}${p.id === defaultAiProfileId
                    ? ` <span class="rec-badge">${tr('common.default')}</span>` : ''}</span>
                <span class="create-profile-detail">${escapeHtml(aiProfileDetail(p))}</span>
            </span>
        </button>`;
    }).join('') + `
        <button type="button" class="create-profile-card create-profile-add" data-testid="${testPrefix}-add"
                onclick="addAiFromPicker()">
            <span class="ai-logo ai-logo-emoji">＋</span>
            <span class="create-profile-text">
                <span class="create-profile-name">${tr(aiProfiles.length ? 'panel.createAi.addAi' : 'panel.dock.setUpAi')}</span>
            </span>
        </button>`;
}

function pickProfileCard(selectId: string, id: string): void {
    const sel = document.getElementById(selectId) as HTMLSelectElement | null;
    if (sel) sel.value = id;
    const group = sel?.closest('.project-ai-profile');
    group?.querySelectorAll<HTMLElement>('.create-profile-card[data-id]').forEach((el) => {
        const on = el.dataset.id === id;
        el.classList.toggle('selected', on);
        el.setAttribute('aria-checked', String(on));
    });
}

// Adding an AI from a picker: the AI setup screens over the window, and the
// picker refilled when they close, the new AI picked.
async function addAiFromPicker(): Promise<void> {
    const before = new Set(aiProfiles.map((p) => p.id));
    await openAiSetup(false);
    while (document.getElementById('ai-setup-modal')?.classList.contains('show')) await new Promise((r) => setTimeout(r, 300));
    await loadAiProfiles();
    const added = aiProfiles.find((p) => !before.has(p.id))?.id || '';
    for (const id of PROFILE_CARD_SELECTS) {
        const sel = document.getElementById(id) as HTMLSelectElement | null;
        if (sel && sel.closest('.modal.show')) await fillProfileSelect(id, added || sel.value);
    }
    if (document.getElementById('create-ai-modal')?.classList.contains('show')) {
        if (added) createProfileId = added;
        renderCreatePickers();
        await checkCreateReady();
    }
}

function selectedProfile(selectId: string): string {
    return (document.getElementById(selectId) as HTMLSelectElement | null)?.value || defaultAiProfileId;
}

// A new project's profile, and its agent made ready on that host right away
// (installed, signed in), so the first session just opens.
async function projectCreatedWith(hostId: string, project: string, profileId: string): Promise<void> {
    await setProjectProfile(hostId, project, profileId);
    void ensureAgentReady(hostId, profileId);
}

async function setProjectProfile(hostId: string, project: string, profileId: string): Promise<void> {
    // Stored only when it differs from the default, so a project follows the
    // default until someone picks something else for it.
    const value = profileId && profileId !== defaultAiProfileId ? profileId : '';
    await ipcRenderer.invoke('set-project-profile', hostId, project, value);
    if (value) projectProfiles[`${hostId}:${project}`] = value; else delete projectProfiles[`${hostId}:${project}`];
}

function aiProfileLabel(p: AiProfile): string {
    return p.name;
}

// One line saying what a profile will actually run.
function aiProfileDetail(p: AiProfile): string {
    const how = p.auth === 'endpoint'
        ? tr('flow.profiles.via', { host: p.apiBase.replace(/^https?:\/\//, '').replace(/\/.*$/, '') })
        : p.auth === 'api_key' ? tr('flow.profiles.authKey') : tr('flow.profiles.authSubscription');
    return `${AI_AGENT_NAMES[p.agent] || p.agent}${p.model ? ` · ${p.model}` : ''} · ${how}`;
}

// How each agent can sign in, from zeltro-gui INSTRUCTIONS.md (Oct 2026):
// which have a subscription login, and which endpoint format each accepts.
// Claude sign-ins are only for Claude Code itself: Anthropic forbids them in
// other tools, so OpenCode's and Hermes's subscriptions are other accounts.
// As `ai-set --json-output` agent_auth (zeltro-cli#125). Codex 0.128 speaks only
// OpenAI's Responses API to an endpoint, not chat completions.
const AI_AGENT_AUTH: Record<string, { subscription: string; apiKey: boolean; endpoint: '' | 'openai' | 'openai-responses' | 'anthropic' }> = {
    claude:   { subscription: 'Claude Pro / Max', apiKey: true, endpoint: 'anthropic' },
    codex:    { subscription: 'ChatGPT', apiKey: true, endpoint: 'openai-responses' },
    gemini:   { subscription: '', apiKey: true, endpoint: '' },
    agy:      { subscription: 'Google', apiKey: true, endpoint: '' },
    qwen:     { subscription: '', apiKey: true, endpoint: 'openai' },
    aider:    { subscription: '', apiKey: true, endpoint: 'openai' },
    opencode: { subscription: 'ChatGPT', apiKey: true, endpoint: 'openai' },
    hermes:   { subscription: 'Nous Portal / ChatGPT', apiKey: true, endpoint: 'openai' }
};

function authChoices(agent: string): AiAuth[] {
    const a = AI_AGENT_AUTH[agent];
    if (!a) return ['api_key'];
    return [...(a.subscription ? ['subscription' as AiAuth] : []), ...(a.apiKey ? ['api_key' as AiAuth] : []),
        ...(a.endpoint ? ['endpoint' as AiAuth] : [])];
}

const AI_AGENT_NAMES: Record<string, string> = {
    claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity CLI', gemini: 'Gemini CLI', qwen: 'Qwen Code', aider: 'Aider',
    opencode: 'OpenCode', hermes: 'Hermes Agent'
};

// What a host's CLI can do with profiles, asked once per host and cached.
//
// A CLI older than per-session overrides does not reject them: it ignores the
// environment and runs its own global agent. That is the wrong agent with no
// error — the same shape as --classify-only, where an old CLI built a project
// when asked to classify. So a profile is only ever sent to a host whose CLI
// says it understands one.
interface HostAiCaps {
    /** The host's CLI answered. False: not installed, not set up, or unreachable. */
    reachable?: boolean;
    overrides: boolean; installed: string[] | null; agent: string;
    /** The CLI knows `zeltro gui`. */
    gui?: boolean;
    /** Agents whose own hooks report turn-done and needs-input. */
    guiEventAgents?: string[];
}
const hostAiCaps = new Map<string, HostAiCaps>();

async function aiCapsFor(hostId: string, fresh = false): Promise<HostAiCaps> {
    const cached = hostAiCaps.get(hostId);
    if (cached && !fresh) return cached;
    const caps: HostAiCaps = await ipcRenderer.invoke('get-ai-caps', hostId);
    hostAiCaps.set(hostId, caps);
    return caps;
}

// Can this profile run on this host? An empty message means yes; anything else
// is the sentence to show instead of starting a session. `install` names an
// agent that is only missing, which the chooser can offer to put there.
interface ProfileProblem { message: string; /** Offer Settings → AI. */ settings?: boolean; }

async function profileProblem(profileId: string, hostId: string): Promise<ProfileProblem> {
    const hostLabel = dashboardHosts.find((h) => h.id === hostId)?.label || hostId;
    // No profile at all: Zeltro works without AI, and this is where it says
    // how to add one.
    if (!profileId) return { settings: true, message: tr('flow.profiles.noneYet') };
    const caps = await aiCapsFor(hostId);
    // Nothing answered: say that, not "too old". (A Windows PC whose WSL was
    // never set up got "the Zeltro CLI on local is too old".)
    if (caps.reachable === false) {
        hostAiCaps.delete(hostId);
        return { message: tr('flow.profiles.unreachable', { host: hostLabel }) };
    }

    const profile = aiProfiles.find((p) => p.id === profileId);
    if (!profile) return { message: tr('flow.profiles.gone') };
    if (!caps.overrides) {
        return { message: tr('flow.chooser.tooOld', { host: hostLabel }) };
    }
    // An agent that is only missing is not a problem: ensureAgentReady installs
    // it on the way into any session, with its output in front of the user.
    return { message: '' };
}

// --- Agent readiness: installed, and signed in for a subscription -------------
//
// Asked of the project's host before every session and before Create with AI,
// and offered when a project is made (Shawn, Oct 2026). Installing needs no
// question: a profile names its agent, so there is nothing to choose. Signing
// in runs the agent's own sign-in on the host through `zeltro ai-login`.

interface AgentStatus {
    supported: boolean; reachable?: boolean; installed?: boolean; signed_in?: boolean;
    account?: string; login_supported?: boolean;
}

// The one in progress: its promise, and the sign-in process on the host.
let agentReady: {
    host: string; agent: string; resolve: (ok: boolean) => void;
    loginId: string; url: string; mode: 'install' | 'login' | 'manual'; localBrowser: boolean;
} | null = null;

function agentName(agent: string): string { return AI_AGENT_NAMES[agent] || agent; }
// Mid-sentence: "Codex on this computer…".
function hostLabelOf(hostId: string): string {
    if (hostId === 'local') return tr('flow.agentReady.thisComputer');
    return dashboardHosts.find((h) => h.id === hostId)?.label || hostId;
}

async function ensureAgentReady(hostId: string, profileId: string): Promise<boolean> {
    if (!profileId) return true;
    if (!aiProfiles.some((p) => p.id === profileId)) await loadAiProfiles();
    const profile = aiProfiles.find((p) => p.id === profileId);
    // A missing profile is profileProblem's to explain.
    if (!profile) return true;

    let status: AgentStatus = await ipcRenderer.invoke('agent-status', hostId, profile.agent);
    // A CLI from before ai-status: carry on as before; the session says what's wrong.
    if (!status.supported) return true;
    if (!status.installed) {
        if (!(await installAgentForReady(hostId, profile.agent))) return false;
        status = await ipcRenderer.invoke('agent-status', hostId, profile.agent);
        if (status.supported && !status.installed) return false;
    }
    if (profile.auth !== 'subscription' || status.signed_in || !status.supported) return true;
    return signInAgent(hostId, profile.agent, status);
}

function openAgentReadyModal(title: string, intro: string): void {
    const set = (id: string, text: string) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('agent-ready-title', title);
    set('agent-ready-intro', intro);
    set('agent-ready-status', '');
    set('agent-ready-code-error', '');
    const output = document.getElementById('agent-ready-output');
    if (output) { output.textContent = ''; output.style.display = 'none'; }
    for (const id of ['agent-ready-link', 'agent-ready-device', 'agent-ready-paste', 'agent-ready-error', 'agent-ready-retry', 'agent-ready-submit']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    const code = document.getElementById('agent-ready-code') as HTMLInputElement | null;
    if (code) code.value = '';
    const device = document.getElementById('agent-ready-device-code');
    if (device) device.textContent = '';
    const cancel = document.getElementById('agent-ready-cancel');
    if (cancel) cancel.style.display = '';
    showModal('agent-ready-modal');
}

function finishAgentReady(ok: boolean): void {
    const pending = agentReady;
    agentReady = null;
    hideModal('agent-ready-modal');
    pending?.resolve(ok);
}

function showAgentReadyError(message: string, retry = true): void {
    const el = document.getElementById('agent-ready-error');
    if (el) { el.textContent = message; el.style.display = 'block'; }
    const status = document.getElementById('agent-ready-status');
    if (status) status.textContent = '';
    const retryBtn = document.getElementById('agent-ready-retry');
    if (retryBtn) retryBtn.style.display = retry ? '' : 'none';
    for (const id of ['agent-ready-paste', 'agent-ready-submit', 'agent-ready-device']) {
        const e = document.getElementById(id);
        if (e) e.style.display = 'none';
    }
}

function installAgentForReady(hostId: string, agent: string): Promise<boolean> {
    return new Promise((resolve) => {
        agentReady = { host: hostId, agent, resolve, loginId: '', url: '', mode: 'install', localBrowser: false };
        openAgentReadyModal(tr('flow.agentReady.installingTitle', { agent: agentName(agent) }),
            tr('flow.agentReady.installingIntro', { agent: agentName(agent), host: hostLabelOf(hostId) }));
        const output = document.getElementById('agent-ready-output');
        if (output) output.style.display = 'block';
        // Nothing to stop half way: an installer is left to finish.
        const cancel = document.getElementById('agent-ready-cancel');
        if (cancel) cancel.style.display = 'none';
        void runAgentInstall(hostId, agent);
    });
}

async function runAgentInstall(hostId: string, agent: string): Promise<void> {
    const result = await ipcRenderer.invoke('agent-install', hostId, agent);
    hostAiCaps.delete(hostId);
    if (agentReady?.mode !== 'install') return;
    // The installer's own verdict is not the last word: an install that worked
    // was reported failed because ~/.local/bin was not on PATH yet (zeltro-cli
    // before 7f010a6). What the host reports now is.
    const installed = result.code === 0
        || (await ipcRenderer.invoke('agent-status', hostId, agent).catch(() => ({})))?.installed === true;
    if (agentReady?.mode !== 'install') return;
    if (installed) {
        showSuccess(tr('flow.agentReady.installed', { agent: agentName(agent), host: hostLabelOf(hostId) }));
        finishAgentReady(true);
        return;
    }
    const cancel = document.getElementById('agent-ready-cancel');
    if (cancel) cancel.style.display = '';
    showAgentReadyError(tr('flow.agentReady.installFailed', { agent: agentName(agent), host: hostLabelOf(hostId) }));
}

ipcRenderer.on('agent-install-data', (_event: any, chunk: string) => {
    const output = document.getElementById('agent-ready-output');
    if (!output || agentReady?.mode !== 'install') return;
    output.textContent += stripAnsi(chunk);
    output.scrollTop = output.scrollHeight;
});

// Signs the agent in on the host. Resolves true once it is.
function signInAgent(hostId: string, agent: string, status?: AgentStatus): Promise<boolean> {
    return new Promise((resolve) => {
        const supported = status ? status.login_supported !== false : ['claude', 'codex'].includes(agent);
        agentReady = { host: hostId, agent, resolve, loginId: '', url: '', mode: supported ? 'login' : 'manual',
            // Claude's no-paste link redirects to localhost, so only where the
            // browser is on the same machine as the agent.
            localBrowser: hostId === 'local' && agent === 'claude' };
        const account = AI_AGENT_AUTH[agent]?.subscription || agent;
        if (!supported) {
            openAgentReadyModal(tr('flow.agentReady.signInTitle', { agent: agentName(agent) }),
                tr('flow.agentReady.manual', { agent: agentName(agent), host: hostLabelOf(hostId), account,
                    command: AGENT_LOGIN_COMMANDS[agent] || `${agent} login` }));
            const retry = document.getElementById('agent-ready-retry');
            if (retry) { retry.textContent = tr('flow.agentReady.checkAgain'); retry.style.display = ''; }
            return;
        }
        const retry = document.getElementById('agent-ready-retry');
        if (retry) retry.textContent = tr('flow.agentReady.tryAgain');
        openAgentReadyModal(tr('flow.agentReady.signInTitle', { agent: agentName(agent) }),
            tr('flow.agentReady.signInIntro', { agent: agentName(agent), host: hostLabelOf(hostId), account }));
        void startAgentLogin();
    });
}

// Agents Zeltro cannot sign in yet: the command to run on the host instead.
const AGENT_LOGIN_COMMANDS: Record<string, string> = {
    opencode: 'opencode auth login',
    hermes: 'hermes setup',
    // agy signs in to a Google account inside its own first screen.
    agy: 'agy'
};

async function startAgentLogin(): Promise<void> {
    const pending = agentReady;
    if (!pending) return;
    const status = document.getElementById('agent-ready-status');
    if (status) status.textContent = tr('flow.agentReady.starting');
    const started = await ipcRenderer.invoke('agent-login-start', pending.host, pending.agent, pending.localBrowser);
    if (agentReady !== pending) {   // cancelled while it started
        if (started.ok) void ipcRenderer.invoke('agent-login-cancel', started.id);
        return;
    }
    if (!started.ok) { showAgentReadyError(started.error || tr('flow.agentReady.failed', { message: '' })); return; }
    pending.loginId = started.id;
}

ipcRenderer.on('agent-login-event', (_event: any, ev: any) => {
    const pending = agentReady;
    if (!pending || ev.id !== pending.loginId) return;
    const status = document.getElementById('agent-ready-status');
    const show = (id: string, on = true) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };

    if (ev.event === 'open') {
        pending.url = String(ev.url || '');
        if (/^https?:\/\//i.test(pending.url)) shell.openExternal(pending.url);
        show('agent-ready-link');
        if (ev.code) {
            const code = document.getElementById('agent-ready-device-code');
            if (code) code.textContent = String(ev.code);
            show('agent-ready-device');
        }
        if (status) status.textContent = ev.code || pending.localBrowser
            ? tr('flow.agentReady.waitingBrowser') : tr('flow.agentReady.opened');
    } else if (ev.event === 'need_code') {
        show('agent-ready-paste');
        show('agent-ready-submit');
        const submit = document.getElementById('agent-ready-submit') as HTMLButtonElement | null;
        if (submit) submit.disabled = false;
        const err = document.getElementById('agent-ready-code-error');
        if (err) err.textContent = ev.retry ? tr('flow.agentReady.codeRejected') : '';
        if (status) status.textContent = '';
        const input = document.getElementById('agent-ready-code') as HTMLInputElement | null;
        if (input) { if (ev.retry) input.select(); input.focus(); }
    } else if (ev.event === 'done') {
        const account = ev.account ? String(ev.account) : '';
        showSuccess(account
            ? tr('flow.agentReady.signedInAs', { agent: agentName(pending.agent), account })
            : tr('flow.agentReady.signedIn', { agent: agentName(pending.agent) }));
        finishAgentReady(true);
    } else if (ev.event === 'error') {
        pending.loginId = '';
        // Claude's own prompt ("Paste code here if prompted >") can lead the message.
        showAgentReadyError(tr('flow.agentReady.failed', { message: String(ev.message || '').replace(/^.*prompted\s*>\s*/i, '') }));
    }
});

async function submitAgentSignInCode(): Promise<void> {
    const pending = agentReady;
    const input = document.getElementById('agent-ready-code') as HTMLInputElement | null;
    const code = input?.value.trim() || '';
    if (!pending?.loginId || !code) { input?.focus(); return; }
    const submit = document.getElementById('agent-ready-submit') as HTMLButtonElement | null;
    if (submit) submit.disabled = true;
    const err = document.getElementById('agent-ready-code-error');
    if (err) err.textContent = '';
    const status = document.getElementById('agent-ready-status');
    if (status) status.textContent = tr('flow.agentReady.checkingCode');
    await ipcRenderer.invoke('agent-login-code', pending.loginId, code);
}

function openAgentSignInPage(): void {
    if (agentReady && /^https?:\/\//i.test(agentReady.url)) shell.openExternal(agentReady.url);
}

function copyAgentSignInLink(): void {
    if (agentReady?.url) {
        void navigator.clipboard.writeText(agentReady.url);
        showNotification(tr('flow.agentReady.linkCopied'), 'success', 2000);
    }
}

async function retryAgentReady(): Promise<void> {
    const pending = agentReady;
    if (!pending) return;
    if (pending.mode === 'install') {
        const err = document.getElementById('agent-ready-error');
        if (err) err.style.display = 'none';
        const retry = document.getElementById('agent-ready-retry');
        if (retry) retry.style.display = 'none';
        const output = document.getElementById('agent-ready-output');
        if (output) output.textContent = '';
        void runAgentInstall(pending.host, pending.agent);
        return;
    }
    if (pending.mode === 'manual') {
        const status: AgentStatus = await ipcRenderer.invoke('agent-status', pending.host, pending.agent);
        if (status.signed_in) { finishAgentReady(true); return; }
        showAgentReadyError(tr('flow.agentReady.stillNotSignedIn', { agent: agentName(pending.agent), host: hostLabelOf(pending.host) }));
        return;
    }
    if (pending.loginId) void ipcRenderer.invoke('agent-login-cancel', pending.loginId);
    pending.loginId = '';
    pending.url = '';
    const account = AI_AGENT_AUTH[pending.agent]?.subscription || pending.agent;
    openAgentReadyModal(tr('flow.agentReady.signInTitle', { agent: agentName(pending.agent) }),
        tr('flow.agentReady.signInIntro', { agent: agentName(pending.agent), host: hostLabelOf(pending.host), account }));
    await startAgentLogin();
}

function cancelAgentReady(): void {
    const pending = agentReady;
    if (pending?.loginId) void ipcRenderer.invoke('agent-login-cancel', pending.loginId);
    finishAgentReady(false);
}

// --- The chooser Modify opens -------------------------------------------------

let pendingModify: { project: string; host: string } | null = null;
let chosenProfileId = '';

async function showProfileChooser(projectName: string, host: string): Promise<void> {
    await loadAiProfiles();
    pendingModify = { project: projectName, host };
    chosenProfileId = projectProfileId(host, projectName);

    const title = document.getElementById('profile-chooser-title');
    if (title) title.textContent = tr('flow.chooser.title', { project: projectName });
    const warning = document.getElementById('profile-chooser-warning');
    if (warning) warning.style.display = 'none';

    renderProfileChooser();
    showModal('profile-chooser-modal');
    (document.getElementById('profile-chooser-open') as HTMLButtonElement | null)?.focus();
}

function renderProfileChooser(): void {
    const list = document.getElementById('profile-chooser-list');
    if (!list) return;
    list.innerHTML = aiProfiles.map((p) => `
        <label class="profile-choice${p.id === chosenProfileId ? ' selected' : ''}"
               data-testid="profile-choice-${escapeHtml(p.id)}"
               ondblclick="chooseProfile('${escapeHtml(p.id)}'); confirmProfileChoice()">
            <input type="radio" name="profile-choice" value="${escapeHtml(p.id)}"
                   ${p.id === chosenProfileId ? 'checked' : ''}
                   onchange="chooseProfile('${escapeHtml(p.id)}')">
            ${aiLogo(p.agent, true)}
            <span class="profile-choice-main">
                <span class="profile-choice-name">
                    <strong>${escapeHtml(aiProfileLabel(p))}</strong>
                    ${p.id === defaultAiProfileId ? `<span class="rec-badge">${tr('common.default')}</span>` : ''}
                </span>
                <span class="form-help">${escapeHtml(aiProfileDetail(p))}</span>
            </span>
        </label>`).join('');
}

function chooseProfile(id: string): void {
    chosenProfileId = id;
    document.querySelectorAll<HTMLElement>('.profile-choice').forEach((el) => {
        el.classList.toggle('selected', el.dataset.testid === `profile-choice-${id}`);
    });
}

async function confirmProfileChoice(): Promise<void> {
    if (!pendingModify) return;
    const { project, host } = pendingModify;

    // Checked BEFORE the window closes, so a problem is explained where the
    // choice was made and a different profile is one click away.
    const problem = await profileProblem(chosenProfileId, host);
    if (problem.message) {
        const warning = document.getElementById('profile-chooser-warning');
        if (warning) {
            warning.innerHTML = escapeHtml(problem.message) + chooseAiButton(problem);
            warning.style.display = 'block';
        }
        return;
    }
    pendingModify = null;
    closeModal();
    // Picked here, it becomes the project's profile from now on.
    await setProjectProfile(host, project, chosenProfileId);
    await startResumeSession(project, host, chosenProfileId);
}

// Continue the AI session on an existing project.
//
// `zeltro resume <project>` starts the project, prints its status and URL, then
// reopens the agent with its previous conversation (claude --continue,
// codex resume --last, gemini --resume latest, aider --restore-chat-history,
// opencode --continue, hermes chat --continue).
async function modifyWithAI(projectName: string): Promise<void> {
    // A remote project's agent runs on that host, so everything here is asked
    // of that host: which agent, where its projects live, and which machine
    // the terminal opens on.
    const host = hostOf(projectName);

    // A live session is brought up rather than second-guessed: asking which
    // profile to use for an agent that is already running would be a question
    // with no effect.
    const live = sessionForProject(host, projectName);
    if (live && !live.exited) {
        selectProject(projectKey(host, projectName));
        return;
    }
    // A project runs as its own profile (or the default), with no question
    // asked. The chooser only comes up when that cannot work as it is, to say
    // why and offer the fix or another profile.
    await loadAiProfiles();
    const profileId = projectProfileId(host, projectName);
    const problem = await profileProblem(profileId, host);
    if (!problem.message) {
        await startResumeSession(projectName, host, profileId);
        return;
    }
    await showProfileChooser(projectName, host);
    await confirmProfileChoice();
}

async function startResumeSession(projectName: string, host: string, profileId: string): Promise<void> {
    // resume takes the project name and cds itself, so run it from the projects
    // directory rather than inside the project.
    const projectsDir = await ipcRenderer.invoke('get-projects-dir-on', host);

    await openAgentTerminal({
        title: `✨ ${projectName}`,
        status: tr('flow.session.resuming'),
        cwd: projectsDir,
        command: 'zeltro',
        args: ['resume', projectName],
        // Host-scoped: two hosts can each have a project of this name, and a
        // shared key would focus the wrong machine's session.
        sessionKey: `resume-${host}-${projectName}`,
        fallbackHint: `cd ${projectsDir} && zeltro resume ${projectName}`,
        project: projectName,
        hostId: host,
        profileId
    });
}

// Phase 3 of create: hand the original idea to the agent inside the finished
// project, which picks up the AGENTS.md handoff file written there.
async function openBuildTerminal(projectName: string, idea: string, host: string, profileId: string): Promise<void> {
    const projectsDir = await ipcRenderer.invoke('get-projects-dir-on', host);

    // The list has to hold the new project before the session can belong to it.
    await loadProjects();

    await openAgentTerminal({
        title: `🛠️ ${projectName}`,
        status: tr('flow.session.running'),
        cwd: `${projectsDir}/${projectName}`,
        command: 'zeltro',
        // --interactive is the whole point: since zeltro-cli 195517b (2026-07-28)
        // plain `zeltro ai` is one-off, which runs the agent headless (`claude
        // -p`): it builds out of sight, prints nothing until done, and cannot be
        // talked to. The build is meant to be a live session, seeded with the idea.
        args: ['ai', '--interactive', idea],
        sessionKey: `build-${host}-${projectName}`,
        fallbackHint: `cd ${projectsDir}/${projectName} && zeltro ai --interactive`,
        project: projectName,
        hostId: host,
        profileId
    });
}

ipcRenderer.on('pty-data', (_event: any, payload: { sessionId: string; data: string }) => {
    const session = terminalSessions.get(payload.sessionId);
    if (session) {
        session.term.write(payload.data);
        session.lastOutputAt = Date.now();
        checkTerminalQuestion(session);
        // The proxy's own words when Zeltro's key has run out (or its token
        // is gone): the agent prints them.
        if (session.profileId && /starter credit is used up|starter token is not valid/i.test(payload.data)
            && isStarterProfileId(session.profileId)) void starterGone();
    }
    noteOutput(payload.sessionId);
});

ipcRenderer.on('pty-exit', (_event: any, payload: { sessionId: string; exitCode: number }) => {
    const session = terminalSessions.get(payload.sessionId);
    if (!session) return;

    session.exited = true;
    session.status = payload.exitCode === 0
        ? tr('flow.session.finished')
        : tr('flow.session.exitedWithCode', { code: payload.exitCode });
    session.term.writeln(`\r\n\x1b[2m${tr('flow.session.endedMarker', { code: payload.exitCode })}\x1b[0m`);
    // The bar is where a background session reports it is done; the row badge
    // follows on the refresh.
    sessionStatus(session);
    void publishBusSessions();
    renderProjects();
    loadProjects();
});

// ---------------------------------------------------------------------------
// AGENT BUS — project-to-project messages
//
// An agent in one project runs `zeltro send blog -- "…"` (or several targets,
// or --all); the CLI drops a file in its host's outbox; the main process
// collects it; this routes it into each recipient's terminal as if typed. The
// line leads with who sent it and ends with the exact command to reply, so an
// agent that has never heard of the bus still knows what to do with it.
// ---------------------------------------------------------------------------

interface BusMessage {
    id: string;
    from: { project: string; host: string };
    to: string[];
    body: string;
    sent_at: string;
}

const AGENT_BUS_KEY = 'zeltro-gui-agent-bus';

function agentBusEnabled(): boolean {
    try { return localStorage.getItem(AGENT_BUS_KEY) !== 'off'; } catch { return true; }
}

function setAgentBusEnabled(on: boolean): void {
    try { localStorage.setItem(AGENT_BUS_KEY, on ? 'on' : 'off'); } catch { /* not persisted */ }
    // Off publishes an empty list: `zeltro peers` shows nobody and `zeltro send`
    // fails at the sender with a reason, rather than messages vanishing here.
    void publishBusSessions();
}

// hostId → the name agents use in `project@host`, which the main process
// reads from each host so it matches what the CLI itself would say.
const busNames = new Map<string, string>();

async function busNameFor(hostId: string): Promise<string> {
    const cached = busNames.get(hostId);
    if (cached) return cached;
    const names = await ipcRenderer.invoke('bus-host-names', [hostId]);
    const name = names?.[hostId] || hostId;
    busNames.set(hostId, name);
    return name;
}

function busAddressOf(session: TerminalSession): string {
    return `${session.project}@${busNames.get(session.hostId) || session.hostId}`;
}

// One at a time, like the main process's writes. This awaits host names and
// capabilities before sending, so two publishes started a moment apart could
// arrive in the wrong order — closing several sessions at once left the last
// word with an older list, and peers.json kept naming a session that had gone.
let busPublishChain: Promise<void> = Promise.resolve();

function publishBusSessions(): Promise<void> {
    busPublishChain = busPublishChain.then(publishBusSessionsNow, publishBusSessionsNow);
    return busPublishChain;
}

async function publishBusSessionsNow(): Promise<void> {
    const live = [...terminalSessions.values()].filter((s) => !s.exited);
    // Names first, so an address in an incoming message can always be matched.
    await Promise.all([...new Set(live.map((s) => s.hostId))].map(busNameFor));

    const hosts = [...new Set(live.map((s) => s.hostId))];
    const sessions = agentBusEnabled()
        ? await Promise.all(live.map(async (s) => ({
            project: s.project,
            hostId: s.hostId,
            agent: s.agent || (await aiCapsFor(s.hostId)).agent || '',
            profile: s.profileLabel || 'Host default',
            started_at: s.startedAt
        })))
        : [];
    try {
        await ipcRenderer.invoke('bus-set-sessions', sessions,
            { hosts, messaging: agentBusEnabled(), gui: agentGuiEnabled() });
    } catch (error) {
        console.error('Could not publish sessions to the agent bus:', error);
    }
}

function sessionForAddress(address: string): TerminalSession | undefined {
    const at = address.lastIndexOf('@');
    if (at < 0) return undefined;
    const project = address.slice(0, at);
    const host = address.slice(at + 1);
    return [...terminalSessions.values()].find((s) =>
        !s.exited && s.project === project && (busNames.get(s.hostId) || s.hostId) === host);
}

// What the recipient's agent sees. A one-to-many message names the whole group
// and gives a reply-all command, so a conversation among several projects can
// stay among all of them.
function formatBusMessage(message: BusMessage, recipient: string): string {
    const from = `${message.from.project}@${message.from.host}`;
    const others = message.to.filter((t) => t !== recipient);
    if (others.length === 0) {
        return `[Zeltro message from ${from}] ${message.body}\n\n`
            + `(Reply with: zeltro send ${from} -- "…")`;
    }
    return `[Zeltro message from ${from} to ${message.to.join(', ')}] ${message.body}\n\n`
        + `(Reply to ${from}: zeltro send ${from} -- "…"  ·  `
        + `reply to all: zeltro send ${[from, ...others].join(' ')} -- "…")`;
}

function deliverBusMessage(message: BusMessage): { delivered: string[]; missing: string[] } {
    const delivered: string[] = [];
    const missing: string[] = [];
    // A message already in flight when the bus was switched off is not
    // delivered — off means off — and the sender is told.
    for (const address of message.to) {
        const session = agentBusEnabled() ? sessionForAddress(address) : undefined;
        if (!session) { missing.push(address); continue; }
        typeIntoSession(session, formatBusMessage(message, address));
        delivered.push(address);
        flashSessionRow(session);
    }

    const from = `${message.from.project}@${message.from.host}`;
    if (missing.length) {
        const sender = sessionForAddress(from);
        if (sender) {
            typeIntoSession(sender, `[Zeltro] Your message was not delivered to ${missing.join(', ')} — `
                + (agentBusEnabled()
                    ? `${missing.length === 1 ? 'that session has' : 'those sessions have'} ended. `
                      + 'Run `zeltro peers` to see who is still here.'
                    : 'project-to-project messages are switched off in Zeltro.'));
        }
    }
    if (delivered.length) {
        showSuccess(tr('flow.bus.delivered', { from: message.from.project, to: delivered.map((a) => a.slice(0, a.lastIndexOf('@'))).join(', ') }));
    }
    return { delivered, missing };
}

function flashSessionRow(session: TerminalSession): void {
    const row = document.querySelector(`.project-row[data-key="${CSS.escape(projectKey(session.hostId, session.project))}"]`);
    if (!row) return;
    row.classList.remove('bus-flash');
    // Restart the animation even if the previous one is still running.
    void (row as HTMLElement).offsetWidth;
    row.classList.add('bus-flash');
    setTimeout(() => row.classList.remove('bus-flash'), 2600);
}

ipcRenderer.on('bus-message', (_event: any, payload: { hostId: string; message: BusMessage }) => {
    deliverBusMessage(payload.message);
});

// ---------------------------------------------------------------------------
// Install an app (`zeltro install <app> [name]`)
//
// Distinct from New Project on purpose: `new` scaffolds a framework you write,
// `install` deploys finished software. The database is fixed by each installer,
// so it is shown as information and never offered as a choice.
// ---------------------------------------------------------------------------

interface CatalogApp {
    slug: string;
    display: string;
    database: string;
    note: string;
}

let appCatalog: CatalogApp[] = [];
let selectedApp: CatalogApp | null = null;
let installInProgress = false;

// Separate from installInProgress on purpose. Streaming used to be gated on
// that flag, which is cleared the moment `execute-command-stream` resolves —
// and the invoke's reply travels on a different channel from the stream events,
// so it can arrive first. The last chunk was then dropped, which is precisely
// where the CLI prints the URL, credentials and notes. This flag is cleared
// only when a NEW install starts or the modal is closed, never on completion.
let installStreamActive = false;

async function showInstallApp(): Promise<void> {
    selectedApp = null;
    installInProgress = false;
    void fillProfileSelect('install-ai-profile');

    // Reset the modal from any previous run
    const search = document.getElementById('install-search') as HTMLInputElement;
    const nameInput = document.getElementById('install-project-name') as HTMLInputElement;
    const output = document.getElementById('install-output');
    if (search) search.value = '';
    if (nameInput) nameInput.value = '';
    if (output) output.textContent = '';
    installStreamActive = false;

    setInstallView('picker');
    showModal('install-app-modal');

    if (appCatalog.length === 0) {
        const result = await ipcRenderer.invoke('get-app-catalog');
        appCatalog = result.apps || [];

        if (result.error) {
            console.error('Failed to load app catalogue:', result.error);
            const list = document.getElementById('install-app-list');
            if (list) {
                list.innerHTML = `<p class="app-list-empty">${tr('flow.install.catalogError')}<br><small>${escapeHtml(result.error)}</small></p>`;
            }
            return;
        }
    }

    renderAppCatalog();
}

function setInstallView(view: 'picker' | 'progress'): void {
    const picker = document.getElementById('install-picker');
    const progress = document.getElementById('install-progress');
    const submit = document.getElementById('install-submit-btn') as HTMLButtonElement;
    const cancel = document.getElementById('install-cancel-btn') as HTMLButtonElement;
    const back = document.getElementById('install-back-btn') as HTMLButtonElement;

    if (picker) picker.style.display = view === 'picker' ? 'block' : 'none';
    if (progress) progress.style.display = view === 'progress' ? 'block' : 'none';
    if (submit) submit.style.display = view === 'picker' ? '' : 'none';
    // Going "back" mid-install would hide a running install behind a form.
    if (back) back.style.display = view === 'picker' ? '' : 'none';
    if (cancel) cancel.textContent = view === 'picker' ? tr('common.cancel') : tr('common.close');
}

function escapeHtml(value: string): string {
    const div = document.createElement('div');
    div.textContent = value;
    return div.innerHTML;
}

function renderAppCatalog(): void {
    const list = document.getElementById('install-app-list');
    const countLabel = document.getElementById('install-app-count');
    if (!list) return;

    const query = ((document.getElementById('install-search') as HTMLInputElement)?.value || '')
        .trim()
        .toLowerCase();

    const matches = query === ''
        ? appCatalog
        : appCatalog.filter((app: CatalogApp) =>
            app.slug.toLowerCase().includes(query) ||
            app.display.toLowerCase().includes(query) ||
            app.note.toLowerCase().includes(query));

    if (countLabel) {
        countLabel.textContent = query === ''
            ? tr('flow.install.appCount', { count: appCatalog.length })
            : tr('flow.install.matchCount', { shown: matches.length, total: appCatalog.length });
    }

    if (matches.length === 0) {
        list.innerHTML = `<p class="app-list-empty">${tr('flow.install.noMatches')}</p>`;
        return;
    }

    list.innerHTML = matches.map((app: CatalogApp) => {
        const selected = selectedApp?.slug === app.slug ? ' selected' : '';
        // Empty database means the app manages its own storage internally.
        const database = app.database
            ? `<span class="app-db">${escapeHtml(app.database)}</span>`
            : `<span class="app-db app-db-none">${tr('flow.install.selfContained')}</span>`;
        const note = app.note ? `<p class="app-note">${escapeHtml(app.note)}</p>` : '';

        return `
            <div class="app-entry${selected}" onclick="selectApp('${escapeHtml(app.slug)}')" data-testid="app-${escapeHtml(app.slug)}">
                <div class="app-entry-header">
                    <strong>${escapeHtml(app.display)}</strong>
                    <code class="app-slug">${escapeHtml(app.slug)}</code>
                    ${database}
                </div>
                ${note}
            </div>
        `;
    }).join('');
}

function selectApp(slug: string): void {
    selectedApp = appCatalog.find((app: CatalogApp) => app.slug === slug) || null;

    const submit = document.getElementById('install-submit-btn') as HTMLButtonElement;
    if (submit) {
        submit.disabled = selectedApp === null;
        submit.textContent = selectedApp ? tr('flow.install.installApp', { app: selectedApp.display }) : tr('common.install');
    }

    renderAppCatalog();
}

async function handleInstallApp(): Promise<void> {
    if (!selectedApp || installInProgress) return;

    clearFieldErrors();

    const projectName = (document.getElementById('install-project-name') as HTMLInputElement)?.value?.trim() || '';
    if (projectName) {
        const validation = validateProjectName(projectName);
        if (!validation.valid) {
            showFieldError('install-project-name', validation.error!);
            return;
        }
    }

    // Installing writes /etc/hosts through setup + up.
    const sudoOk = await ipcRenderer.invoke('ensure-sudo');
    if (!sudoOk) {
        showError(tr('flow.install.sudoFailed'));
        return;
    }

    const app = selectedApp;
    const target = projectName || app.slug;

    installInProgress = true;
    setModalBusy('install-app-modal', true);
    installStreamActive = true;
    createStreamActive = false;
    streamSkip['install-output'] = 0;
    setInstallView('progress');

    const title = document.getElementById('install-progress-title');
    // A slow app goes quiet for a full minute during its readiness retries —
    // measured at 60s on mautic. A static pane and a static line are
    // indistinguishable from a hang, so keep something visibly moving.
    startInstallClock(app.display, target);

    // Deliberately NOT --json-output: it suppresses all human-readable output,
    // including the URL, credentials and notes printed at the end, and would
    // leave a failure with an empty stdout. --one-off skips the AI handoff,
    // which has nothing to attach to in a GUI.
    const args = ['install', app.slug];
    if (projectName) args.push(projectName);
    args.push('--one-off');

    try {
        const result = await ipcRenderer.invoke('execute-command-stream', 'zeltro', args);

        installInProgress = false;
        setModalBusy('install-app-modal', false);
        stopInstallClock();
        // The result carries the complete captured output, so use it to close
        // any gap the stream left. Belt and braces with the flag change above:
        // the summary block is the whole point of not passing --json-output.
        reconcileInstallOutput(result);

        if (result.code === 0) {
            track('project_created', { method: 'app', app: app.slug });
            await projectCreatedWith('local', target, selectedProfile('install-ai-profile'));
            // Exit 0 is not "it works". `zeltro install` exits 0 after its
            // readiness retries are exhausted, printing "returned HTTP 000 — it
            // may still be initializing". Reporting that as success gave a green
            // toast and a URL for a crash-looping app. Ask the app instead —
            // this runs after the CLI gave up, so it can only be more current.
            // Ask the CLI where the project actually is rather than assuming
            // its name resolves. Zeltro stopped writing /etc/hosts, so
            // http://<name>/ resolves nowhere — this probe would have failed on
            // a perfectly working install and reported it as still initialising.
            const installedUrl = await projectLocalUrl(target);
            const probe = await ipcRenderer.invoke('check-project-url',
                installedUrl.replace(/^https?:\/\//, '').replace(/\/$/, ''));
            const serving = probe.code >= 200 && probe.code < 400;

            if (serving) {
                showSuccess(tr('flow.install.installedAt', { app: app.display, url: installedUrl }));
                if (title) title.textContent = tr('flow.install.installedTitle', { app: app.display, target });
            } else {
                showNotification(
                    tr('flow.install.notResponding', { app: app.display, target }),
                    'warning', 8000);
                if (title) {
                    title.textContent = tr('flow.install.notRespondingTitle', {
                        app: app.display, status: probe.code || tr('flow.install.noResponse'), target });
                }
            }
        } else {
            showError(tr('flow.install.failed', { code: result.code }),
                { details: `zeltro install ${app.slug}\n${stripAnsi(result.stdout || '')}\n${result.stderr || ''}`, redact: [projectName] });
            if (title) title.textContent = tr('flow.install.failedTitle', { app: app.display, code: result.code });
        }

        loadProjects();
        loadServices();
    } catch (error) {
        installInProgress = false;
        setModalBusy('install-app-modal', false);
        stopInstallClock();
        showError(tr('flow.install.error', { error: (error as Error).message }));
    }
}

// Elapsed-time counter for the install progress line.
let installClock: ReturnType<typeof setInterval> | null = null;

function startInstallClock(display: string, target: string): void {
    stopInstallClock();
    const started = Date.now();

    const tick = () => {
        const title = document.getElementById('install-progress-title');
        if (!title) return;
        const secs = Math.floor((Date.now() - started) / 1000);
        const mins = Math.floor(secs / 60);
        const elapsed = mins > 0
            ? tr('flow.install.elapsedMinutes', { minutes: mins, seconds: secs % 60 })
            : tr('flow.install.elapsedSeconds', { seconds: secs });
        title.textContent = tr('flow.install.installing', { app: display, target, elapsed });
    };

    tick();
    installClock = setInterval(tick, 1000);
}

function stopInstallClock(): void {
    if (installClock) {
        clearInterval(installClock);
        installClock = null;
    }
}

// Live output from the streamed install
ipcRenderer.on('command-stream-data', (_event: any, payload: { type: string; data: string }) => {
    const output = document.getElementById('install-output');
    if (!output || !installStreamActive) return;

    output.textContent += unseenStreamText('install-output', payload);
    output.scrollTop = output.scrollHeight;
});

// Reconcile the pane against the command's own captured output.
//
// Appends only what is missing rather than replacing wholesale: the stream
// interleaves stdout and stderr in the order they were produced, and replacing
// with stdout alone would reorder or lose that. When the shown text is a clean
// prefix of the captured stdout — the case when a trailing chunk was lost —
// this restores the tail exactly.
function reconcileInstallOutput(result: { stdout?: string; stderr?: string }): void {
    reconcileStreamOutput('install-output', result);
}

function reconcileStreamOutput(id: string, result: { stdout?: string; stderr?: string }): void {
    const output = document.getElementById(id);
    if (!output) return;

    const captured = result.stdout || '';
    const shown = output.textContent || '';
    if (!captured || captured === shown) return;

    if (captured.startsWith(shown)) {
        output.textContent = captured;
        // The chunks just filled in are usually still in flight, and would be
        // appended a second time when they land.
        streamSkip[id] = captured.length - shown.length;
    } else if (!shown.includes(captured.trimEnd().split('\n').pop() || '')) {
        // Not a clean prefix (stderr interleaved) and the final line never
        // arrived — append the captured tail rather than lose it.
        output.textContent = `${shown}\n${captured.slice(shown.length)}`;
        streamSkip[id] = captured.length - shown.length;
    }
    output.scrollTop = output.scrollHeight;
}

// Characters of stdout already shown by reconcileStreamOutput, per pane, that a
// late stream chunk must not add again. Reset when a pane starts a new run.
const streamSkip: Record<string, number> = {};

function unseenStreamText(id: string, payload: { type: string; data: string }): string {
    const skip = streamSkip[id] || 0;
    if (skip <= 0 || payload.type !== 'stdout') return payload.data;
    const n = Math.min(skip, payload.data.length);
    streamSkip[id] = skip - n;
    return payload.data.slice(n);
}

// --- Importing a project from GitHub (or any Git link) -------------------------
//
// One of Add Project's options (Shawn, Nov 2026), replacing "Clone a
// repository": the repositories of the GitHub account signed in on the host,
// newest first, to pick from; or any Git link pasted in. Runs `zeltro clone`
// on that host. Not signed in, the window connects GitHub right there.
interface GithubRepo { fullName: string; name: string; owner: string; private: boolean; description: string; url: string; updated: string; }
let importRepos: GithubRepo[] | null = null;
let importReposError = '';
let importQuery = '';
let importPicked = '';

/** Add Project, straight to importing. */
function cloneProject(): void {
    pendingKind = 'import';
    void createNewProject();
}

function showImportForm(): void {
    clearFieldErrors();
    const choice = document.getElementById('new-project-choice');
    if (choice) choice.style.display = 'none';
    for (const id of ['new-folder-form', 'add-folder-form']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    const form = document.getElementById('import-form');
    if (form) form.style.display = '';
    for (const id of ['import-url', 'import-name']) {
        const el = document.getElementById(id) as HTMLInputElement | null;
        if (el) el.value = '';
    }
    const mode = document.getElementById('import-mode') as HTMLSelectElement | null;
    if (mode) mode.value = 'work-directly';
    importPicked = '';
    importQuery = '';
    importRepos = null;
    importReposError = '';
    track('import_shown', {});
    void loadImportRepos();
}

async function loadImportRepos(): Promise<void> {
    renderImportGithub();
    const st = await ipcRenderer.invoke('get-github-status', newProjectHost).catch(() => null);
    githubStatus = st;
    if (!st?.loggedIn) { renderImportGithub(); return; }
    const r = await ipcRenderer.invoke('github-repos', newProjectHost).catch((e: Error) => ({ ok: false, error: e.message }));
    importRepos = r?.ok ? r.repos : [];
    importReposError = r?.ok ? '' : String(r?.error || '');
    renderImportGithub();
}

function renderImportGithub(): void {
    const el = document.getElementById('import-github');
    if (!el) return;
    const st = githubStatus;
    const g = githubConnect;
    if (!st) {
        el.innerHTML = `<p class="ssh-status testing">${tr('page.import.loading')}</p>`;
        return;
    }
    if (!st.loggedIn) {
        const live = g.where === 'import' && g.phase !== 'idle';
        el.innerHTML = `
            <div class="import-connect" data-testid="import-connect">
                <p>${escapeHtml(tr('page.import.connect'))}</p>
                ${live ? githubConnectHtml() : ''}
                <button type="button" class="btn btn-primary btn-small" data-testid="import-connect-github"
                        ${live && (g.phase === 'starting' || g.phase === 'waiting') ? 'disabled' : ''}
                        onclick="startGithubConnect('import', newProjectHost)">${tr(live && g.phase === 'error'
                            ? 'aiSetup.github.retry' : live ? 'aiSetup.github.waiting' : 'aiSetup.github.connect')}</button>
            </div>`;
        return;
    }
    if (importRepos === null) {
        el.innerHTML = `<p class="ssh-status testing">${tr('page.import.loading')}</p>`;
        return;
    }
    const q = importQuery.toLowerCase();
    const shown = importRepos.filter((r) => !q || r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q));
    el.innerHTML = `
        <div class="import-repos-head">
            <label for="import-search">${tr('page.import.yourRepos', { login: escapeHtml(st.login || '') })}</label>
            <input type="search" id="import-search" data-testid="import-search" autocomplete="off" spellcheck="false"
                   placeholder="${escapeHtml(tr('page.import.search'))}" value="${escapeHtml(importQuery)}"
                   oninput="setImportQuery(this.value)">
        </div>
        <div class="import-repos" role="listbox" data-testid="import-repos">
            ${importReposError ? `<p class="ssh-status bad">${escapeHtml(tr('page.import.failedList', { error: importReposError }))}</p>`
            : shown.length === 0 ? `<p class="app-list-empty">${tr('page.import.none')}</p>`
            : shown.map((r) => `
            <button type="button" role="option" class="import-repo${r.url === importPicked ? ' selected' : ''}" aria-selected="${r.url === importPicked}"
                    data-url="${escapeHtml(r.url)}" data-testid="import-repo-${escapeHtml(r.fullName)}"
                    onclick="pickImportRepo(this.dataset.url)" ondblclick="pickImportRepo(this.dataset.url); submitImport()">
                <span class="import-repo-name">${r.owner !== st.login ? `<span class="import-repo-owner">${escapeHtml(r.owner)} /</span> ` : ''}${escapeHtml(r.name)}
                    ${r.private ? `<span class="import-repo-private">${tr('page.import.private')}</span>` : ''}</span>
                ${r.description ? `<span class="import-repo-desc">${escapeHtml(r.description)}</span>` : ''}
                <span class="import-repo-when">${escapeHtml(tr('page.import.updated', { date: formatRepoDate(r.updated) }))}</span>
            </button>`).join('')}
        </div>`;
    if (document.activeElement?.id !== 'import-url') {
        const search = document.getElementById('import-search') as HTMLInputElement | null;
        if (search && importQuery) { search.focus(); search.setSelectionRange(importQuery.length, importQuery.length); }
    }
}

function formatRepoDate(iso: string): string {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleDateString(i18n.intlLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
}

function setImportQuery(q: string): void {
    importQuery = q;
    renderImportGithub();
}

function pickImportRepo(url: string): void {
    importPicked = url;
    const field = document.getElementById('import-url') as HTMLInputElement | null;
    if (field) field.value = url;
    document.querySelectorAll<HTMLElement>('.import-repo').forEach((el) => {
        const on = el.dataset.url === url;
        el.classList.toggle('selected', on);
        el.setAttribute('aria-selected', String(on));
    });
}

// A link typed by hand unpicks whatever was picked in the list.
function importUrlTyped(): void {
    const v = (document.getElementById('import-url') as HTMLInputElement | null)?.value.trim() || '';
    if (v === importPicked) return;
    importPicked = '';
    document.querySelectorAll<HTMLElement>('.import-repo.selected').forEach((el) => { el.classList.remove('selected'); el.setAttribute('aria-selected', 'false'); });
}

async function submitImport(): Promise<void> {
    clearFieldErrors();
    const url = (document.getElementById('import-url') as HTMLInputElement | null)?.value.trim() || '';
    const name = (document.getElementById('import-name') as HTMLInputElement | null)?.value.trim() || '';
    const mode = (document.getElementById('import-mode') as HTMLSelectElement | null)?.value || 'work-directly';
    if (!url) { showFieldError('import-url', tr('page.import.pickOne')); return; }
    // https, ssh (git@host:owner/repo) or a bare github.com/owner/repo.
    const repo = /^[\w.-]+\/[\w.-]+$/.test(url) ? `https://github.com/${url}`
        : /^github\.com\//i.test(url) ? `https://${url}` : url;
    if (!/^(https?:\/\/|git@|ssh:\/\/)/i.test(repo)) { showFieldError('import-url', tr('flow.clone.invalidUrl')); return; }
    if (name && !/^[a-zA-Z0-9_\s-]+$/.test(name)) { showFieldError('import-name', tr('flow.validation.nameInvalidChars')); return; }
    const host = newProjectHost;
    const profileId = selectedProfile('import-ai-profile');
    const args = [mode, repo];
    if (name) args.push(name);
    args.push('--json-output');

    closeModal();
    showLoadingOverlay(tr('flow.clone.overlayTitle'), tr('flow.clone.overlayMessage', { repo }));
    let result: any;
    try {
        result = await ipcRenderer.invoke('execute-zeltro-on', host, 'clone', args);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('flow.clone.error', { error: (error as Error).message }));
        return;
    }
    hideLoadingOverlay();
    const out = parseJsonOut(result);
    if (result.code !== 0 || out?.status === 'error') {
        track('project_imported', { result: 'failed', from_list: !!importPicked });
        showError(tr('flow.clone.failed', { error: out?.message || out?.error || result.stderr || result.stdout }));
        return;
    }
    const project = String(out?.project_name || name || repo.replace(/\.git$/, '').split(/[/:]/).pop() || '');
    track('project_imported', { result: 'ok', from_list: !!importPicked, mode });
    await projectCreatedWith(host, project, profileId);
    showSuccess(tr('flow.clone.success', { project }));
    await loadProjects();
    if (findProject(host, project)) void openProject(projectKey(host, project));
}

// Closes the TOP modal only. Closing all of them meant the stats window's own
// Close button also shut the Settings window it was opened from.
function closeModal(): void {
    const open = [...document.querySelectorAll<HTMLElement>('.modal.show')].filter((m) => m.id !== 'terms-modal'
        // Setup work in progress can't be closed (setModalBusy).
        && !modalLocked(m));
    if (open.length === 0) return;
    const z = (el: HTMLElement) => Number(el.style.zIndex) || 1000;
    open.reduce((top, el) => (z(el) >= z(top) ? el : top)).classList.remove('show');
    agentReadyClosed();
    wslSetupClosed();
    aiSetupClosed();
}

function closeAllModals(): void {
    document.querySelectorAll('.modal.show').forEach((m) => {
        if (m.id === 'terms-modal' || modalLocked(m)) return;
        m.classList.remove('show');
    });
    agentReadyClosed();
    wslSetupClosed();
    aiSetupClosed();
}

// Closed some other way than its own buttons (Escape, a click outside): the
// sign-in on the host is stopped too, not left waiting for a code.
function agentReadyClosed(): void {
    if (agentReady && agentReady.mode !== 'install' && !document.getElementById('agent-ready-modal')?.classList.contains('show')) cancelAgentReady();
}

// Function to validate project name: only allow alpha, numbers, underscore, space, dash
function validateProjectName(name: string): { valid: boolean; error?: string } {
    if (!name || name.trim().length === 0) {
        return { valid: false, error: tr('flow.validation.nameRequired') };
    }
    
    if (name.length > 50) {
        return { valid: false, error: tr('flow.validation.nameTooLong') };
    }
    
    const validPattern = /^[a-zA-Z0-9_\s-]+$/;
    if (!validPattern.test(name)) {
        return { valid: false, error: tr('flow.validation.nameInvalidChars') };
    }
    
    return { valid: true };
}

// Function to validate description: anything except double quotes (since it goes in YAML as description: "VALUE")
function validateDescription(description: string): { valid: boolean; error?: string } {
    if (description.length > 200) {
        return { valid: false, error: tr('flow.validation.descriptionTooLong') };
    }
    
    if (description.includes('"')) {
        return { valid: false, error: tr('flow.validation.descriptionQuotes') };
    }
    
    return { valid: true };
}

// Function to validate version input
function validateVersion(version: string, framework: string): { valid: boolean; error?: string } {
    // Allow "latest" for all frameworks
    if (version === 'latest') return { valid: true };
    
    // Empty version defaults to "latest" so it's valid
    if (version.trim() === '') return { valid: true };
    
    if (framework === 'laravel') {
        // Laravel versions: major.minor.patch (e.g., 11.2.1)
        if (!/^\d+(\.\d+){0,2}$/.test(version)) {
            return { valid: false, error: tr('flow.validation.laravelVersion') };
        }
    } else if (framework === 'wordpress') {
        // WordPress versions: major.minor or major.minor.patch (e.g., 6.4 or 6.4.2)
        if (!/^\d+\.\d+(\.\d+)?$/.test(version)) {
            return { valid: false, error: tr('flow.validation.wordpressVersion') };
        }
    }
    
    return { valid: true };
}

// Function to sanitize container name: remove special chars, spaces to dashes, lowercase
function sanitizeContainerName(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '') // Remove all special characters except spaces and dashes
        .replace(/\s+/g, '-') // Convert spaces to dashes
        .replace(/-+/g, '-') // Convert multiple dashes to single dash
        .replace(/^-|-$/g, ''); // Remove leading/trailing dashes
}

// Function to sanitize metadata strings: escape quotes and problematic characters
function sanitizeMetadata(text: string): string {
    return text
        .replace(/"/g, '\\"') // Escape double quotes
        .replace(/\\/g, '\\\\') // Escape backslashes
        .replace(/\n/g, '\\n') // Escape newlines
        .replace(/\r/g, '\\r'); // Escape carriage returns
}

// Function to show form validation errors
function showFieldError(fieldId: string, message: string): void {
    const field = document.getElementById(fieldId) as HTMLInputElement;
    if (!field) return;

    field.style.borderColor = '#e74c3c';

    // Reuse the markup's own <div id="<field>-error"> when it exists. The
    // previous version removed it and appended a replacement with no id, which
    // made every id in the HTML dead weight and the errors unaddressable.
    const named = document.getElementById(`${fieldId}-error`);
    if (named) {
        named.textContent = message;
        named.classList.add('field-error');
        return;
    }

    const existingError = field.parentNode?.querySelector('.field-error');
    if (existingError) {
        existingError.remove();
    }

    const errorDiv = document.createElement('div');
    errorDiv.className = 'field-error';
    errorDiv.textContent = message;
    field.parentNode?.appendChild(errorDiv);
}

// Function to clear field errors
function clearFieldErrors(): void {
    // Clear every error slot rather than a hardcoded pair of fields — the forms
    // have grown well past project-name/description, and errors on the others
    // used to persist across reopening a modal.
    //
    // Empty the markup's own <div id="…-error"> instead of removing it; those
    // elements are addressable and must survive.
    document.querySelectorAll('.field-error').forEach((el) => {
        if (el.id.endsWith('-error')) {
            el.textContent = '';
        } else {
            el.remove();
        }
    });

    document.querySelectorAll<HTMLElement>('input, select, textarea').forEach((field) => {
        field.style.borderColor = '';
    });
}

async function submitNewProject(): Promise<void> {
    console.log('DEBUG: submitNewProject called');
    
    // Clear any previous errors
    clearFieldErrors();
    
    const projectName = (document.getElementById('project-name') as HTMLInputElement)?.value;
    const projectDescription = (document.getElementById('project-description') as HTMLInputElement)?.value || '';
    const projectEmoji = (document.getElementById('project-emoji') as HTMLSelectElement)?.value || '🚀';
    const projectType = (document.getElementById('framework-choice') as HTMLInputElement)?.value;
    
    console.log('DEBUG: Form values:', { projectName, projectDescription, projectEmoji, projectType });
    
    // Validate project name
    const nameValidation = validateProjectName(projectName);
    console.log('DEBUG: Name validation:', nameValidation);
    if (!nameValidation.valid) {
        console.log('DEBUG: Name validation failed');
        showFieldError('project-name', nameValidation.error!);
        return;
    }
    
    // Validate description
    const descriptionValidation = validateDescription(projectDescription);
    if (!descriptionValidation.valid) {
        showFieldError('project-description', descriptionValidation.error!);
        return;
    }
    
    // Validate version if applicable
    if (projectType === 'laravel') {
        const versionInput = document.getElementById('laravel-version') as HTMLInputElement;
        const version = versionInput?.value?.trim() || 'latest';
        const versionValidation = validateVersion(version, 'laravel');
        if (!versionValidation.valid) {
            showFieldError('laravel-version', versionValidation.error!);
            return;
        }
    } else if (projectType === 'wordpress') {
        const versionInput = document.getElementById('wordpress-version') as HTMLInputElement;
        const version = versionInput?.value?.trim() || 'latest';
        const versionValidation = validateVersion(version, 'wordpress');
        if (!versionValidation.valid) {
            showFieldError('wordpress-version', versionValidation.error!);
            return;
        }
    }
    
    // Check project type is selected
    if (!projectType) {
        showError(tr('flow.newProject.selectType'));
        return;
    }
    
    // Sanitize the project name for use as container name
    const sanitizedContainerName = sanitizeContainerName(projectName);
    if (!sanitizedContainerName) {
        showFieldError('project-name', tr('flow.validation.nameNoValidChars'));
        return;
    }
    
    try {
        closeModal();
        showLoadingOverlay(tr('flow.newProject.overlayTitle'), tr('flow.newProject.overlayMessage', { framework: projectType, project: projectName }), true);
        
        // Signature is `zeltro new <framework> <name>` — framework is the FIRST
        // positional, not a flag. There is no --framework option, and the
        // display-name/description/emoji flags no longer exist; the GUI stores
        // that metadata itself after creation (see updateMetadataAfterCreate).
        const args = [projectType, sanitizedContainerName, '--json-output'];

        // Only send --database when the user picked a specific engine. Left on
        // "Auto" the CLI applies its own per-framework default, which is better
        // than the GUI guessing: it used to hardcode mysql for every framework,
        // and the CLI silently coerced it to something the framework supports.
        const database = (document.getElementById('project-database') as HTMLSelectElement)?.value || '';
        if (database) {
            args.push('--database', database);
        }

        // --version only means something for these three.
        if (projectType === 'laravel' || projectType === 'wordpress') {
            const versionInput = document.getElementById(`${projectType}-version`) as HTMLInputElement;
            const version = versionInput?.value?.trim();
            if (version) {
                args.push('--version', version);
            }
        }

        // GitHub: exactly one of these, never both. The org flag is
        // --github-org (not --org, which the CLI rejects as unknown).
        const createGithub = (document.getElementById('create-github-repo') as HTMLInputElement)?.checked;
        if (createGithub) {
            const org = (document.getElementById('organization') as HTMLInputElement)?.value?.trim();
            if (org) {
                args.push('--github-org', org);
            } else {
                args.push('--github');
            }
        } else {
            args.push('--no-github');
        }

        // Streamed rather than buffered, so the overlay can show progress.
        // --json-output is dropped here: it suppresses exactly the human-readable
        // output we now want to display, and success is judged by exit code.
        // Routed to the chosen host. The remote path streams on the same
        // channel, so the progress pane above needs no knowledge of which
        // machine is doing the work.
        const cleanArgs = args.filter((a) => a !== '--json-output');
        const result = newProjectHost === 'local'
            ? await ipcRenderer.invoke('execute-command-stream', 'zeltro', ['new', ...cleanArgs])
            : await ipcRenderer.invoke('execute-zeltro-stream-on', newProjectHost, 'new', cleanArgs);

        if (result.code !== 0) {
            // Leave the overlay up: the output pane above already holds the real
            // reason, and it is far more use than a toast full of progress bars.
            failLoadingOverlay(
                tr('flow.newProject.failedTitle'),
                tr('flow.newProject.failedDetail', { code: result.code })
            );
            return;
        }
        track('project_created', { method: 'framework', framework: String(cleanArgs[0] || '') });
        await projectCreatedWith(newProjectHost, sanitizedContainerName, selectedProfile('project-ai-profile'));

        hideLoadingOverlay();

        if (result.code === 0) {
            // The CLI no longer stores display metadata, so persist it here.
            await ipcRenderer.invoke('update-project-metadata', sanitizedContainerName, {
                display_name: sanitizeMetadata(projectName),
                description: projectDescription ? sanitizeMetadata(projectDescription) : '',
                emoji: projectEmoji
            }, newProjectHost);

            showSuccess(tr('flow.newProject.success', { project: projectName }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 3000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('flow.newProject.error', { error: (error as Error).message }));
    }
}

// Variables to track current project being edited/removed
let currentProjectName = '';
let currentServiceName = '';

// Show manage service modal
async function showManageModal(serviceName: string): Promise<void> {
    currentServiceName = serviceName;
    
    const titleElement = document.getElementById('manage-service-title');
    if (titleElement) {
        titleElement.textContent = tr('flow.stats.manageTitle', { service: serviceName.charAt(0).toUpperCase() + serviceName.slice(1) });
    }
    
    showModal('manage-service-modal');
    
    // Load initial stats
    await refreshServiceStats();
}

// Refresh service statistics
async function refreshServiceStats(): Promise<void> {
    if (!currentServiceName) return;
    
    const statsContainer = document.getElementById('service-stats');
    if (!statsContainer) return;
    
    try {
        // Show loading state
        statsContainer.innerHTML = `<div class="stat-item"><div class="stat-value">...</div><div class="stat-label">${tr('flow.stats.loading')}</div></div>`;
        
        // Get service statistics
        const result = await ipcRenderer.invoke('get-service-stats', currentServiceName);
        
        if (result.success) {
            renderServiceStats(result.stats);
        } else {
            statsContainer.innerHTML = `<div class="stat-item"><div class="stat-value">${tr('common.error')}</div><div class="stat-label">${result.error}</div></div>`;
        }
    } catch (error) {
        statsContainer.innerHTML = `<div class="stat-item"><div class="stat-value">${tr('common.error')}</div><div class="stat-label">${tr('flow.stats.loadFailed')}</div></div>`;
        console.error('Failed to load service stats:', error);
    }
}

// Render service statistics in the modal
function renderServiceStats(stats: any): void {
    const statsContainer = document.getElementById('service-stats');
    if (!statsContainer) return;
    
    if (currentServiceName === 'redis') {
        statsContainer.innerHTML = `
            <div class="stat-item">
                <div class="stat-value">${stats.used_memory_human || tr('flow.stats.notAvailable')}</div>
                <div class="stat-label">${tr('flow.stats.memoryUsed')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.total_commands_processed || '0'}</div>
                <div class="stat-label">${tr('flow.stats.commandsProcessed')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.connected_clients || '0'}</div>
                <div class="stat-label">${tr('flow.stats.connectedClients')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.keyspace_hits || '0'}</div>
                <div class="stat-label">${tr('flow.stats.keyspaceHits')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.keyspace_misses || '0'}</div>
                <div class="stat-label">${tr('flow.stats.keyspaceMisses')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.total_keys || '0'}</div>
                <div class="stat-label">${tr('flow.stats.totalKeys')}</div>
            </div>
        `;
    } else if (currentServiceName === 'memcached') {
        statsContainer.innerHTML = `
            <div class="stat-item">
                <div class="stat-value">${stats.bytes || tr('flow.stats.notAvailable')}</div>
                <div class="stat-label">${tr('flow.stats.memoryUsed')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.cmd_get || '0'}</div>
                <div class="stat-label">${tr('flow.stats.getCommands')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.cmd_set || '0'}</div>
                <div class="stat-label">${tr('flow.stats.setCommands')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.curr_connections || '0'}</div>
                <div class="stat-label">${tr('flow.stats.currentConnections')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.get_hits || '0'}</div>
                <div class="stat-label">${tr('flow.stats.cacheHits')}</div>
            </div>
            <div class="stat-item">
                <div class="stat-value">${stats.get_misses || '0'}</div>
                <div class="stat-label">${tr('flow.stats.cacheMisses')}</div>
            </div>
        `;
    }
}

// Flush service data
async function flushServiceData(): Promise<void> {
    if (!currentServiceName) return;
    
    const confirmed = confirm(tr('flow.stats.confirmFlush', { service: currentServiceName }));
    if (!confirmed) return;
    
    try {
        showLoadingOverlay(tr('flow.stats.flushTitle'), tr('flow.stats.flushMessage', { service: currentServiceName }));
        
        const result = await ipcRenderer.invoke('flush-service-data', currentServiceName);
        
        hideLoadingOverlay();
        
        if (result.success) {
            showSuccess(tr('flow.stats.flushed', { service: currentServiceName }));
            // Refresh stats to show empty state
            await refreshServiceStats();
        } else {
            showError(tr('flow.stats.flushFailed', { service: currentServiceName, error: result.error }));
        }
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('flow.stats.flushError', { error: (error as Error).message }));
    }
}

// Show remove project modal
function showRemoveProjectModal(projectName: string): void {
    currentProjectName = projectName;
    const nameElement = document.getElementById('remove-project-name');
    if (nameElement) {
        nameElement.textContent = projectName;
    }
    
    // Reset checkbox
    const preserveCheckbox = document.getElementById('preserve-database') as HTMLInputElement;
    if (preserveCheckbox) {
        preserveCheckbox.checked = false;
    }
    
    showModal('remove-project-modal');
}

// Confirm project removal
async function confirmRemoveProject(): Promise<void> {
    if (!currentProjectName) return;
    
    try {
        closeModal();
        showLoadingOverlay(tr('flow.remove.overlayTitle'), tr('flow.remove.overlayMessage', { project: currentProjectName }));
        
        const preserveDatabase = (document.getElementById('preserve-database') as HTMLInputElement)?.checked || false;
        const args = [currentProjectName, '--json-output'];
        
        if (preserveDatabase) {
            args.push('--preserve-database');
        }
        
        const result = await zeltroFor(currentProjectName, 'remove', args);

        hideLoadingOverlay();
        
        if (result.code === 0) {
            closeRemovedProjectTab(currentProjectName);
            showSuccess(tr('flow.remove.success', { project: currentProjectName }));
        } else {
            showError(tr('flow.remove.failed', { error: result.stderr || result.stdout }));
        }
        
        // Refresh project list
        setTimeout(() => {
            loadProjects();
            loadServices();
        }, 1000);
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('flow.remove.error', { error: (error as Error).message }));
    }
}

// Show edit project modal
function editProject(projectName: string): void {
    currentProjectName = projectName;
    
    // Find the project data
    const parsed = projects.find(p => p.name === projectName);
    if (!parsed) {
        showError(tr('flow.edit.notFound'));
        return;
    }

    // Same reason as renderProjects: read display metadata from the cache, not
    // from the parsed status object, which does not carry it.
    const project = withMetadata(parsed);

    // Populate the form
    const displayNameField = document.getElementById('edit-display-name') as HTMLInputElement;
    const descriptionField = document.getElementById('edit-description') as HTMLInputElement;
    const emojiField = document.getElementById('edit-emoji') as HTMLSelectElement;
    
    if (displayNameField) displayNameField.value = project.display_name || project.name;
    if (descriptionField) descriptionField.value = project.description || '';
    if (emojiField) emojiField.value = project.emoji || '🚀';

    clearFieldErrors();
    const nameField = document.getElementById('edit-project-name') as HTMLInputElement | null;
    if (nameField) { nameField.value = projectName; nameField.disabled = true; }
    const nameHelp = document.getElementById('edit-project-name-help');
    if (nameHelp) nameHelp.textContent = tr('page.editProject.projectNameHelp');
    const githubRow = document.getElementById('edit-rename-github-row');
    if (githubRow) githubRow.style.display = 'none';
    const githubBox = document.getElementById('edit-rename-github') as HTMLInputElement | null;
    if (githubBox) githubBox.checked = false;

    showModal('edit-project-modal');
    void fillProfileSelect('edit-ai-profile', projectProfileId(hostOf(projectName), projectName));
    void previewRename(projectName);
}

// Asks the CLI whether this project can be renamed and whether its GitHub repo
// can follow. The name field stays read-only until it answers, and for good
// on a CLI too old to have `rename`.
async function previewRename(projectName: string): Promise<void> {
    const out = parseJsonOut(await zeltroFor(projectName, 'rename', [projectName, '--dry-run', '--json-output']));
    if (currentProjectName !== projectName) return;   // the modal moved on
    const nameField = document.getElementById('edit-project-name') as HTMLInputElement | null;
    const help = document.getElementById('edit-project-name-help');
    if (out.status !== 'preview') {
        if (help) help.textContent = tr('page.editProject.projectNameUnavailable');
        return;
    }
    if (nameField) nameField.disabled = false;
    const githubRow = document.getElementById('edit-rename-github-row');
    if (githubRow && out.github?.can_rename) githubRow.style.display = '';
}

// Renames a project with `zeltro rename`, after closing its terminal (its
// working directory is inside the folder that moves). Returns the name it got,
// or '' if it was not renamed.
async function renameProject(oldName: string, newName: string, github: boolean): Promise<string> {
    const hostId = hostOf(oldName);
    const session = sessionForProject(hostId, oldName);
    if (session) {
        if (!confirm(tr('flow.rename.closeSession', { project: oldName }))) return '';
        killTerminal(session.id);
    }

    const run = (force: boolean) => {
        const args = [oldName, newName, '--json-output'];
        if (github) args.push('--github');
        if (force) args.push('--force');
        return zeltroFor(oldName, 'rename', args);
    };

    showLoadingOverlay(tr('flow.rename.overlayTitle'), tr('flow.rename.overlayMessage', { project: oldName, name: newName }));
    let out = parseJsonOut(await run(false));
    if (out.error === 'in_use') {
        hideLoadingOverlay();
        const procs = (out.in_use || []).map((p: any) => `${p.name} (${p.pid})`).join(', ');
        if (!confirm(tr('flow.rename.inUse', { project: oldName, processes: procs }))) return '';
        showLoadingOverlay(tr('flow.rename.overlayTitle'), tr('flow.rename.overlayMessage', { project: oldName, name: newName }));
        out = parseJsonOut(await run(true));
    }
    hideLoadingOverlay();

    if (out.status !== 'success') {
        const known: Record<string, string> = {
            name_taken: 'flow.rename.nameTaken', bad_name: 'flow.rename.badName',
            container_exists: 'flow.rename.leftovers', volume_exists: 'flow.rename.leftovers',
            github_unavailable: 'flow.rename.githubUnavailable'
        };
        const key = known[out.error];
        showError(key
            ? tr(key, { name: newName })
            : tr('flow.rename.failed', { error: out.message || out.error || '' }));
        return '';
    }

    const renamed = String(out.project_name || newName);
    // Everything here that is keyed on the old name follows it.
    const oldKey = projectKey(hostId, oldName);
    const newKey = projectKey(hostId, renamed);
    // Its tab is made again under the new name: the name is in its buttons.
    const hadTab = projectTabs.has(oldKey);
    const wasShowing = activeTabKey === oldKey;
    if (hadTab) closeProjectTab(oldKey);
    const idea = ideaCache.get(oldKey);
    if (idea !== undefined) { ideaCache.delete(oldKey); ideaCache.set(newKey, idea); }
    tileNotices.delete(oldName);
    busyTiles.delete(oldName);
    clearAttention(oldKey);
    const listed = projects.find((p) => p.name === oldName && ((p as any).hostId || 'local') === hostId);
    if (listed) listed.name = renamed;
    if (hadTab) { ensureProjectTab(hostId, renamed); if (wasShowing) selectProject(newKey); else renderTabStrip(); }
    if (selectedProjectKey === oldKey) selectedProjectKey = newKey;

    track('project_renamed', { method: out.kind === 'folder' ? 'folder' : 'docker' });
    if (out.start_error) showError(tr('flow.rename.notRestarted', { name: renamed }));
    if (github && out.github && !out.github.renamed) {
        showError(tr('flow.rename.githubFailed', { error: out.github.error || '' }));
    }
    return renamed;
}

// Submit edit project changes
async function submitEditProject(): Promise<void> {
    if (!currentProjectName) return;
    
    let displayName = (document.getElementById('edit-display-name') as HTMLInputElement)?.value;
    const description = (document.getElementById('edit-description') as HTMLInputElement)?.value || '';
    const emoji = (document.getElementById('edit-emoji') as HTMLSelectElement)?.value || '🚀';
    
    // Validate inputs
    const nameValidation = validateProjectName(displayName);
    if (!nameValidation.valid) {
        showError(nameValidation.error!);
        return;
    }
    
    const descriptionValidation = validateDescription(description);
    if (!descriptionValidation.valid) {
        showError(descriptionValidation.error!);
        return;
    }

    // A new project name renames it first; the details are then saved under
    // the name it got.
    const nameField = document.getElementById('edit-project-name') as HTMLInputElement | null;
    const wanted = nameField && !nameField.disabled ? nameField.value.trim() : '';
    if (wanted && wanted !== currentProjectName) {
        const clean = sanitizeContainerName(wanted);
        clearFieldErrors();
        if (!clean) { showFieldError('edit-project-name', tr('flow.validation.nameNoValidChars')); return; }
        if (clean !== currentProjectName) {
            const github = (document.getElementById('edit-rename-github') as HTMLInputElement | null)?.checked || false;
            closeModal();
            const renamed = await renameProject(currentProjectName, clean, github);
            if (!renamed) { await loadProjects(); return; }
            // A display name that was just the old name follows it.
            if (displayName.trim() === currentProjectName) displayName = renamed;
            currentProjectName = renamed;
        }
    }

    // The project's AI profile, under the name it now has.
    if (aiProfiles.length) await setProjectProfile(hostOf(currentProjectName), currentProjectName, selectedProfile('edit-ai-profile'));

    try {
        closeModal();
        showLoadingOverlay(tr('flow.edit.overlayTitle'), tr('flow.edit.overlayMessage', { project: displayName }));
        
        // On the project's own host (folder projects keep it outside any compose file).
        const result = await ipcRenderer.invoke('update-project-metadata', currentProjectName, {
            display_name: displayName,
            description: description,
            emoji: emoji
        }, hostOf(currentProjectName));
        
        hideLoadingOverlay();
        
        if (result.success) {
            // Update the project in place so the grid reflects the edit at once
            // rather than after the next poll. There is no separate cache to
            // keep in step any more — this IS the state the grid renders.
            const edited = projects.find(p => p.name === currentProjectName);
            if (edited) {
                edited.display_name = displayName;
                edited.description = description;
                edited.emoji = emoji;
            }

            showSuccess(tr('flow.edit.success', { project: displayName }));
            renderProjects();
            renderFilterBar();   // counts derive from the project list

            // Refresh project list
            setTimeout(() => {
                loadProjects();
            }, 1000);
        } else {
            showError(tr('flow.edit.failed', { error: result.error }));
        }
    } catch (error) {
        hideLoadingOverlay();
        showError(tr('flow.edit.error', { error: (error as Error).message }));
    }
}

// Export functions for global access
(window as any).showLoadingOverlay = showLoadingOverlay;
(window as any).failLoadingOverlay = failLoadingOverlay;
(window as any).hideLoadingOverlay = hideLoadingOverlay;
// Test hook: feed the overlay as if execute-command-stream had emitted.
(window as any).__feedOverlay = (data: string) => {
    const output = document.getElementById('loading-output');
    if (overlayStreaming && output) output.textContent += data;
};
(window as any).showAiSettings = showAiSettings;
(window as any).showSettings = showSettings;
(window as any).setRunFilter = setRunFilter;
(window as any).setHostFilter = setHostFilter;
(window as any).__hostFilter = () => hostFilter;
(window as any).setSortKey = setSortKey;
(window as any).toggleEmojiFilter = toggleEmojiFilter;
(window as any).clearEmojiFilter = clearEmojiFilter;
(window as any).resetFilters = resetFilters;
(window as any).setProjectSearch = setProjectSearch;
(window as any).projectSearchKey = projectSearchKey;
(window as any).closeProjectSession = closeProjectSession;
(window as any).selectProject = selectProject;
(window as any).__selectedProject = () => selectedProjectKey;
(window as any).__activeSession = () => {
    const s = terminalSessions.get(activeTerminalId);
    return s ? { project: s.project, hostId: s.hostId, profile: s.profileLabel, exited: s.exited } : null;
};
(window as any).setTerminalFontSize = setTerminalFontSize;
(window as any).setUiZoom = setUiZoom;
(window as any).setUiLanguage = setUiLanguage;
(window as any).setAgentLanguage = setAgentLanguage;
(window as any).confirmFirstLanguage = confirmFirstLanguage;
(window as any).previewFirstLanguage = previewFirstLanguage;
(window as any).maybeAskLanguage = maybeAskLanguage;
(window as any).__i18n = () => ({ ...i18nState, current: i18n.getLanguage() });
(window as any).__tr = tr;
// Test hook: behave as if no language had been chosen yet.
(window as any).__forgetLanguageChoice = () => { i18nState.chosen = false; };
(window as any).__zeltroGlitch = () => zeltroPainter.glitchNow();
(window as any).__themeBackground = () => ({
    canvas: !!bgCanvas && bgCanvas.style.display !== 'none', theme: bgCanvas?.dataset.theme || '',
    running: !!bgRaf, painter: !!bgPainter
});
(window as any).setComposeCollapsed = setComposeCollapsed;
(window as any).setComposeHeight = setComposeHeight;
(window as any).saveComposeLayout = saveComposeLayout;
(window as any).__composeLayout = () => ({ ...composeLayout });
(window as any).nudgeUiZoom = nudgeUiZoom;
(window as any).__uiZoom = () => ({ setting: uiZoom, actual: require('electron').webFrame.getZoomFactor() });
(window as any).nudgeTerminalFontSize = nudgeTerminalFontSize;
(window as any).__terminalFontSize = () => terminalFontSize;
(window as any).__terminalFontSizes = () => [...terminalSessions.values()].map((s) => s.term.options.fontSize);
(window as any).modifyWithAI = modifyWithAI;
(window as any).showProfileChooser = showProfileChooser;
(window as any).chooseProfile = chooseProfile;
(window as any).confirmProfileChoice = confirmProfileChoice;
(window as any).cancelAgentReady = cancelAgentReady;
(window as any).retryAgentReady = retryAgentReady;
(window as any).submitAgentSignInCode = submitAgentSignInCode;
(window as any).openAgentSignInPage = openAgentSignInPage;
(window as any).copyAgentSignInLink = copyAgentSignInLink;
(window as any).ensureAgentReady = ensureAgentReady;
(window as any).setCreateHost = setCreateHost;
(window as any).setCreateProfile = setCreateProfile;
(window as any).loadAiProfiles = loadAiProfiles;
(window as any).__aiProfiles = () => aiProfiles.map((p) => ({ ...p }));
(window as any).__defaultAiProfile = () => defaultAiProfileId;
(window as any).__createTarget = () => ({ host: createHost, profile: createProfileId });
// NOT named typeIntoSession. This file is a classic script, so every top-level
// function IS a window property — assigning a wrapper under the same name
// replaced the real function for every caller, and bus delivery silently
// typed nothing.
(window as any).__typeIntoProject = (project: string, text: string) => {
    const s = sessionForProject(hostOf(project), project);
    if (s) typeIntoSession(s, text);
};
(window as any).selectTheme = selectTheme;
(window as any).switchSettingsTab = switchSettingsTab;
(window as any).onAiAgentChange = onAiAgentChange;
(window as any).onUnattendedChange = onUnattendedChange;
(window as any).addSshProfile = addSshProfile;
(window as any).updateSshProfile = updateSshProfile;
(window as any).removeSshProfile = removeSshProfile;
(window as any).testSshProfile = testSshProfile;
(window as any).showRemotesTab = showRemotesTab;
(window as any).showUpdates = showUpdates;
(window as any).setAutoUpdateCheck = setAutoUpdateCheck;
(window as any).setWarnUnreachableHosts = setWarnUnreachableHosts;
(window as any).__warnUnreachableHosts = warnUnreachableHosts;
(window as any).dismissUpdateBanner = dismissUpdateBanner;
(window as any).__autoUpdateCheck = autoUpdateCheckEnabled;
(window as any).runUpdate = runUpdate;
(window as any).downloadAppUpdate = downloadAppUpdate;
(window as any).installAppUpdate = installAppUpdate;
(window as any).__renderAppUpdateRow = renderAppUpdateRow;
(window as any).__updateStatus = () => updateStatus;
(window as any).addSshCredential = addSshCredential;
(window as any).updateSshCredential = updateSshCredential;
(window as any).removeSshCredential = removeSshCredential;
(window as any).clearSshSecret = clearSshSecret;
(window as any).browseForKey = browseForKey;
(window as any).__sshCredentials = () => sshCredentials;
(window as any).configureSshHost = configureSshHost;
(window as any).installZeltroOnHost = installZeltroOnHost;
(window as any).setAutoLocalCli = setAutoLocalCli;
(window as any).addExistingFolder = addExistingFolder;
(window as any).browseFolderToAdd = browseFolderToAdd;
(window as any).createFolderProject = createFolderProject;
(window as any).removeFolderProject = removeFolderProject;
(window as any).openProjectFolder = openProjectFolder;
(window as any).__sshProfiles = () => sshProfiles;
(window as any).applyEndpoint = applyEndpoint;
(window as any).signInOpenRouter = signInOpenRouter;
(window as any).openAiSetup = openAiSetup;
(window as any).aiSetupBack = aiSetupBack;
(window as any).aiSetupGo = aiSetupGo;
(window as any).closeAiSetup = closeAiSetup;
(window as any).pickAiSetupAgent = pickAiSetupAgent;
(window as any).setAiSetupProvider = setAiSetupProvider;
(window as any).aiSetupOpenRouterSignIn = aiSetupOpenRouterSignIn;
(window as any).saveAiSetupKey = saveAiSetupKey;
(window as any).chooseAiSubscription = chooseAiSubscription;
(window as any).chooseAiStarter = chooseAiStarter;
(window as any).finishAiSetup = finishAiSetup;
(window as any).selectAiSetupChoice = selectAiSetupChoice;
(window as any).aiSetupContinue = aiSetupContinue;
(window as any).revealApiBase = revealApiBase;
(window as any).saveAiSettings = saveAiSettings;
(window as any).showCreateWithAI = showCreateWithAI;
(window as any).handleClassifyIdea = handleClassifyIdea;
(window as any).selectCandidate = selectCandidate;
(window as any).handleCreateFromChoice = handleCreateFromChoice;
(window as any).renderClassification = renderClassification;
(window as any).setCreateStage = setCreateStage;
(window as any).killTerminal = killTerminal;
(window as any).closeActiveTerminal = closeActiveTerminal;
(window as any).openAgentTerminal = openAgentTerminal;
// Small hooks so the e2e suite can inspect and tear down sessions without
// reaching into module state.
(window as any).__terminalCount = () => terminalSessions.size;
(window as any).__killFirstTerminal = () => {
    const first = [...terminalSessions.keys()][0];
    if (first) killTerminal(first);
};
(window as any).__killAllTerminals = () => {
    [...terminalSessions.keys()].forEach((id) => killTerminal(id));
};
// Rows of the first live session — collapsing a tile terminal must not change
// this, and there is no way to observe it from the DOM.
(window as any).__terminalRows = () => [...terminalSessions.values()][0]?.term?.rows ?? 0;
(window as any).renderProjects = renderProjects;
(window as any).disableProject = disableProject;
(window as any).enableProject = enableProject;
(window as any).isDisabled = isDisabled;
(window as any).showServiceManager = showServiceManager;
(window as any).showServicesTab = showServicesTab;
(window as any).closeAllModals = closeAllModals;
(window as any).refreshServicesPanel = refreshServicesPanel;
(window as any).editAiProfile = editAiProfile;
(window as any).cancelAiEditor = cancelAiEditor;
(window as any).setEditingAuth = setEditingAuth;
(window as any).showAiProfileList = showAiProfileList;
(window as any).saveAiEditor = saveAiEditor;
(window as any).deleteAiProfile = deleteAiProfile;
(window as any).setDefaultAiProfile = setDefaultAiProfile;
(window as any).setAgentBusEnabled = setAgentBusEnabled;
(window as any).__agentBusEnabled = agentBusEnabled;
(window as any).__deliverBusMessage = (m: BusMessage) => deliverBusMessage(m);
(window as any).__formatBusMessage = (m: BusMessage, r: string) => formatBusMessage(m, r);
(window as any).__busAddress = (project: string) => {
    const s = sessionForProject(hostOf(project), project);
    return s ? busAddressOf(s) : '';
};
(window as any).publishBusSessions = publishBusSessions;
// Everything a session's terminal holds, scrollback included, as plain text —
// how the suite checks what actually arrived rather than what was sent.
(window as any).__terminalText = (project: string, hostId?: string) => {
    const s = sessionForProject(hostId || hostOf(project), project);
    if (!s) return null;
    const buf = s.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        const text = line?.translateToString(true) ?? '';
        // A soft-wrapped row continues the one above; only real newlines split.
        if (line?.isWrapped && lines.length) lines[lines.length - 1] += text;
        else lines.push(text);
    }
    return lines.join('\n');
};
(window as any).toggleOptionalService = toggleOptionalService;
(window as any).setServicesHost = setServicesHost;
(window as any).__servicesHost = () => servicesHost;
(window as any).setServiceRowBusy = setServiceRowBusy;
(window as any).__optionalServices = () => optionalServices.map(s => s.slug);
// Unfiltered, unlike __visibleProjects — the suite needs to reason about
// projects the default view deliberately hides.
(window as any).__allProjects = () => projects.map(withMetadata);
// Feed synthetic status JSON through the real parser. Every project on this
// machine carries metadata, so the shapes that matter most for existing users —
// an empty metadata object, or none at all — cannot occur here naturally.
(window as any).__parseStatus = (json: string) => { parseProjectStatusJSON(json); return projects; };
// Test hook: drive the disabled state without shelling out to the CLI and
// mutating a real project's compose file.
(window as any).__setMetaStatus = (name: string, value: any) => {
    const p = projects.find(x => x.name === name) as any;
    if (!p) return;
    p.status_meta = (value === undefined || value === null) ? '' : value;
};
// The filtered+sorted list the grid is built from, so the suite can assert on
// the ordering rather than on tile text.
(window as any).__visibleProjects = () => visibleProjects().map(withMetadata);
(window as any).modifyWithAI = modifyWithAI;
(window as any).showInstallApp = showInstallApp;
(window as any).showProjectKindStep = showProjectKindStep;
(window as any).chooseProjectKind = chooseProjectKind;
(window as any).showProjectHostStep = showProjectHostStep;
(window as any).chooseProjectHost = chooseProjectHost;
(window as any).__newProjectHost = () => newProjectHost;
(window as any).backToProjectKind = backToProjectKind;
(window as any).renderAppCatalog = renderAppCatalog;
(window as any).selectApp = selectApp;
(window as any).handleInstallApp = handleInstallApp;
(window as any).reconcileInstallOutput = reconcileInstallOutput;
(window as any).showNotification = showNotification;
(window as any).refreshProjects = refreshProjects;
(window as any).manualRefresh = manualRefresh;
(window as any).startAutoRefresh = startAutoRefresh;
(window as any).stopAutoRefresh = stopAutoRefresh;
(window as any).showCreateProject = showCreateProject;
(window as any).restartIntoFirmware = restartIntoFirmware;
(window as any).closeWslSetup = closeWslSetup;
(window as any).wslRemoteInstead = wslRemoteInstead;
(window as any).onFrameworkChange = onFrameworkChange;
(window as any).onRuntimeChange = onRuntimeChange;
(window as any).sendCompose = sendCompose;
(window as any).previewBack = previewBack;
(window as any).previewForward = previewForward;
(window as any).previewReload = previewReload;
(window as any).previewOpenExternal = previewOpenExternal;
(window as any).previewPick = previewPick;
(window as any).toggleDictation = toggleDictation;
(window as any).attachFiles = attachFiles;
(window as any).dismissTileNotice = dismissTileNotice;
(window as any).__resampleTo16k = resampleTo16k;
(window as any).setDictationEnabled = setDictationEnabled;
(window as any).setDictationQuality = setDictationQuality;
(window as any).setDictationLanguageMode = setDictationLanguageMode;
(window as any).__dictationModelId = dictationModelId;
(window as any).__dictationQuality = dictationQuality;
(window as any).setGithubHost = setGithubHost;
(window as any).setAiHost = setAiHost;
(window as any).__dashboardHosts = () => dashboardHosts;
(window as any).__aiHost = () => aiHost;
(window as any).loadGithubStatus = loadGithubStatus;
(window as any).githubSignIn = githubSignIn;
(window as any).githubSignOut = githubSignOut;
(window as any).__githubStatus = () => githubStatus;
(window as any).setDictationDevice = setDictationDevice;
(window as any).setDictationGain = setDictationGain;
(window as any).__dictationState = () => dictationState;
(window as any).restoreDictation = restoreDictation;
// Test-only: drive the panel through each state without a 150MB download.
(window as any).__setDictationState = (st: DictationState) => {
    dictationState = st;
    // The same keys the real code path uses, so the panel reads as it would.
    dictationDetail = () => st === 'downloading' ? tr('flow.dictation.downloadingPercent', { percent: 42 })
        : st === 'error' ? tr('flow.dictation.loadFailed', { error: 'test' }) : '';
    renderDictationStatus();
};
(window as any).refreshMicButtons = refreshMicButtons;
(window as any).__dictationEnabled = dictationEnabled;
(window as any).loadFrameworkCatalog = loadFrameworkCatalog;
(window as any).startProject = startProject;
(window as any).stopProject = stopProject;
(window as any).removeProject = removeProject;
(window as any).showRemoveProjectModal = showRemoveProjectModal;
(window as any).confirmRemoveProject = confirmRemoveProject;
(window as any).editProject = editProject;
(window as any).submitEditProject = submitEditProject;
(window as any).showManageModal = showManageModal;
(window as any).refreshServiceStats = refreshServiceStats;
(window as any).flushServiceData = flushServiceData;

// Dropdown and Modal functions
function toggleDropdown(): void {
    const dropdown = document.getElementById('help-dropdown');
    if (dropdown) {
        dropdown.classList.toggle('show');
    }
}

// --- Updates ---------------------------------------------------------------

let updateStatus: any[] = [];
const UPDATE_RECHECK_MS = 4 * 60 * 60 * 1000;

// Checked at startup by default. Off is a deliberate choice someone makes, so
// the absence of the setting means on rather than off.
function autoUpdateCheckEnabled(): boolean {
    return localStorage.getItem('zeltro-auto-update-check') !== 'off';
}

function setAutoUpdateCheck(on: boolean): void {
    localStorage.setItem('zeltro-auto-update-check', on ? 'on' : 'off');
    if (!on) dismissUpdateBanner();
}

// Whether to warn about an SSH remote that did not answer.
//
// On by default: silently dropping a host's projects is the worse failure, and
// someone who has not thought about it should be told. Off is for the case
// Shawn described — a remote that is usually powered down, where the warning is
// noise about a state you already know.
function warnUnreachableHosts(): boolean {
    return localStorage.getItem('zeltro-warn-unreachable') !== 'off';
}

function setWarnUnreachableHosts(on: boolean): void {
    localStorage.setItem('zeltro-warn-unreachable', on ? 'on' : 'off');
    renderProjects();
}

function dismissUpdateBanner(): void {
    const bar = document.getElementById('update-banner');
    if (bar) bar.style.display = 'none';
}

// A bar at the top, not a toast: a toast disappears, and this is a state rather
// than an event.
function renderUpdateBanner(): void {
    const bar = document.getElementById('update-banner');
    if (!bar) return;

    // A new Zeltro, downloaded in the background: one click to restart into
    // it. Never restarted for the person, because that ends every session.
    const appRow = updateStatus.find((r) => r.kind === 'app');
    if (appRow?.appState === 'ready' && autoUpdateCheckEnabled()) {
        bar.style.display = '';
        bar.innerHTML = `
            <span data-testid="update-ready-text">${escapeHtml(tr('flow.updates.readyBanner', { version: appRow.remote }))}</span>
            <button class="btn btn-primary btn-small" data-testid="update-banner-restart"
                    onclick="installAppUpdate()">${tr('flow.updates.restartToUpdate')}</button>
            <button class="btn btn-secondary btn-small" data-testid="update-banner-dismiss"
                    onclick="dismissUpdateBanner()">${tr('flow.updates.later')}</button>`;
        return;
    }
    // Zeltro's own code changed on disk: only a restart runs it.
    if (guiRestartNeeded && autoUpdateCheckEnabled()) {
        bar.style.display = '';
        bar.innerHTML = `
            <span data-testid="gui-restart-text">${escapeHtml(tr('flow.updates.guiUpdated'))}</span>
            <button class="btn btn-primary btn-small" data-testid="gui-restart"
                    onclick="restartZeltro()">${tr('flow.updates.restartNow')}</button>
            <button class="btn btn-secondary btn-small" data-testid="update-banner-dismiss"
                    onclick="dismissUpdateBanner()">${tr('flow.updates.later')}</button>`;
        return;
    }
    // While it downloads there is nothing to do about it yet. The CLI isn't
    // offered here at all: it updates itself (autoUpdateHostClis); nor is
    // Zeltro's own clean checkout, which updates itself too.
    const behind = updateStatus.filter((r) => r.behind > 0 && r.id !== 'cli' && !(r.id === 'gui' && guiAutoUpdatable(r))
        && !(r.kind === 'app' && r.appState === 'downloading'));
    if (behind.length === 0 || !autoUpdateCheckEnabled()) {
        bar.style.display = 'none';
        return;
    }
    const names = behind.map((r) => tr('flow.updates.behindShort', { label: r.label, count: r.behind })).join(', ');
    bar.style.display = '';
    bar.innerHTML = `
        <span>${tr('flow.updates.available', { names: escapeHtml(names) })}</span>
        <button class="btn btn-primary btn-small" onclick="showUpdates()">${tr('flow.updates.review')}</button>
        <button class="btn btn-secondary btn-small" data-testid="update-banner-dismiss"
                onclick="dismissUpdateBanner()">${tr('common.dismiss')}</button>`;
}

// Checked once at startup, in the background. A network call on the critical
// path would delay the dashboard for something nobody asked for yet.
// Zeltro's own checkout (a source install): updated quietly when it's clean
// and only behind, like the CLI; then the banner asks for a restart.
let guiRestartNeeded = false;
function guiAutoUpdatable(r: any): boolean {
    return r.id === 'gui' && r.behind > 0 && !r.dirty && !(r.ahead > 0) && !r.error;
}

async function refreshGuiRestart(): Promise<void> {
    const changed = await ipcRenderer.invoke('gui-code-changed').catch(() => false);
    if (changed && !guiRestartNeeded) { guiRestartNeeded = true; renderUpdateBanner(); }
}
setInterval(() => { void refreshGuiRestart(); }, 60000);

function restartZeltro(): void {
    track('gui_restart', {});
    void ipcRenderer.invoke('restart-app');
}

async function checkUpdatesInBackground(): Promise<void> {
    try {
        updateStatus = await ipcRenderer.invoke('check-updates') || [];
    } catch {
        updateStatus = [];
    }
    const gui = updateStatus.find((r) => r.id === 'gui');
    if (gui && guiAutoUpdatable(gui) && autoUpdateCheckEnabled()) {
        const done = await ipcRenderer.invoke('update-repo', 'gui').catch(() => null);
        track('gui_auto_update', { result: done?.ok ? 'ok' : 'failed' });
        if (done?.ok) updateStatus = await ipcRenderer.invoke('check-updates').catch(() => updateStatus) || updateStatus;
    }
    await refreshGuiRestart();
    await refreshHostCliStatus();
    renderUpdateBanner();
    // A newer Zeltro is fetched straight away, so it is ready to go in with
    // one restart (Shawn, Oct 2026: it should update itself).
    const appRow = updateStatus.find((r) => r.kind === 'app');
    if (appRow?.appState === 'available' && autoUpdateCheckEnabled()) void downloadAppUpdate(true);
    // The CLI updates itself, so it's no reason for a badge.
    const behind = updateStatus.filter((r) => r.behind > 0 && r.id !== 'cli');
    const badge = document.getElementById('update-badge');
    if (badge) {
        // Only shown when there is something to do. A permanent badge is
        // wallpaper within a day.
        badge.style.display = behind.length > 0 ? '' : 'none';
        badge.textContent = behind.length > 0 ? String(behind.length) : '';
    }
}

function renderUpdates(): void {
    const host = document.getElementById('updates-list');
    if (!host) return;

    if (updateStatus.length === 0 && Object.keys(hostCliStatus).length === 0) {
        host.innerHTML = `<p class="app-list-empty">${tr('flow.updates.noCheckouts')}</p>`;
        return;
    }

    host.innerHTML = updateStatus.map((r) => {
        if ((r as any).kind === 'app') return renderAppUpdateRow(r as any);
        let state: string;
        let cls: string;
        if (r.error)            { state = r.error; cls = 'bad'; }
        else if (r.behind > 0)  { state = tr('flow.updates.commitsBehind', { count: r.behind }); cls = 'bad'; }
        else if (r.ahead > 0)   { state = tr('flow.updates.ahead', { count: r.ahead }); cls = 'ok'; }
        else                    { state = tr('flow.updates.upToDate'); cls = 'ok'; }

        return `
        <div class="update-row" data-testid="update-${escapeHtml(r.id)}">
            <div class="update-head">
                <strong>${escapeHtml(r.label)}</strong>
                <span class="update-branch">${escapeHtml(r.branch)} @ ${escapeHtml(r.local || '?')}</span>
            </div>
            <p class="ssh-status ${cls}" data-testid="update-state-${escapeHtml(r.id)}">${escapeHtml(state)}</p>
            ${r.dirty ? `<p class="settings-note">${tr('flow.updates.dirtyDev')}</p>` : ''}
            ${r.behind > 0 && !r.dirty
                ? `<button class="btn btn-primary btn-small" data-testid="update-run-${escapeHtml(r.id)}"
                           onclick="runUpdate('${escapeHtml(r.id)}')">${tr('common.update')}</button>`
                : ''}
        </div>`;
    }).join('') + Object.values(hostCliStatus).map(renderHostCliRow).join('');
}

// --- Zeltro CLI on the other hosts --------------------------------------------
//
// The local CLI shows above with the checkouts. Remote hosts and WSL each have
// their own, asked for over whatever reaches them. At startup their CLIs are
// brought up to date automatically (a fast-forward pull; running projects are
// left alone) unless that is switched off in Settings; the Update button here
// does the same by hand.

interface HostCliStatus {
    hostId: string; kind: 'git' | 'package' | 'unknown';
    local: string; remote: string; behind: number; behindUnknown?: boolean; dirty: boolean; error?: string;
    /** Commits of its own, not upstream: someone works in it. */
    ahead?: number;
    updating?: boolean;
}

let hostCliStatus: Record<string, HostCliStatus> = {};
const AUTO_CLI_KEY = 'zeltro-gui-auto-cli-update';

function autoCliUpdates(): boolean {
    try { return localStorage.getItem(AUTO_CLI_KEY) !== 'off'; } catch { return true; }
}

function setAutoLocalCli(on: boolean): void {
    void ipcRenderer.invoke('set-local-cli-auto', on);
}

function setAutoCliUpdates(on: boolean): void {
    try { localStorage.setItem(AUTO_CLI_KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
}

function remoteHostIds(): string[] {
    return dashboardHosts.filter((h) => h.id !== 'local').map((h) => h.id);
}

async function refreshHostCliStatus(): Promise<void> {
    const ids = remoteHostIds();
    const results = await Promise.all(ids.map((id) =>
        ipcRenderer.invoke('cli-host-status', id).catch(() => ({ hostId: id, kind: 'unknown', local: '', remote: '', behind: 0, dirty: false, error: tr('flow.updates.hostUnreachable') }))));
    hostCliStatus = Object.fromEntries(results.map((r: HostCliStatus) => [r.hostId, r]));
}

function renderHostCliRow(h: HostCliStatus): string {
    const label = dashboardHosts.find((d) => d.id === h.hostId)?.label || h.hostId;
    let state: string; let cls: string; let action = '';
    if (h.updating)                     { state = tr('flow.updates.updating'); cls = 'testing'; }
    else if (h.error)                   { state = h.error; cls = 'bad'; }
    else if (h.kind === 'package')      { state = tr('flow.updates.cliPackage'); cls = 'ok'; }
    else if (h.behind > 0 && h.dirty)   { state = tr('flow.updates.dirty'); cls = 'bad'; }
    else if (h.behind > 0) {
        state = h.behindUnknown ? tr('flow.updates.cliBehind') : tr('flow.updates.commitsBehind', { count: h.behind }); cls = 'bad';
        action = `<button class="btn btn-primary btn-small" data-testid="update-run-host-cli-${escapeHtml(h.hostId)}"
                          onclick="runHostCliUpdate('${escapeHtml(h.hostId)}')">${tr('common.update')}</button>`;
    } else                              { state = tr('flow.updates.upToDate'); cls = 'ok'; }
    return `
        <div class="update-row" data-testid="update-host-cli-${escapeHtml(h.hostId)}">
            <div class="update-head">
                <strong>${escapeHtml(tr('flow.updates.cliOn', { host: label }))}</strong>
                <span class="update-branch" data-no-i18n>${escapeHtml(h.local || '')}</span>
            </div>
            <p class="ssh-status ${cls}" data-testid="update-state-host-cli-${escapeHtml(h.hostId)}">${escapeHtml(state)}</p>
            ${action}
        </div>`;
}

async function runHostCliUpdate(hostId: string, quiet = false): Promise<boolean> {
    if (hostCliStatus[hostId]) hostCliStatus[hostId]!.updating = true;
    renderUpdates();
    const result = await ipcRenderer.invoke('cli-host-update', hostId);
    const label = dashboardHosts.find((d) => d.id === hostId)?.label || hostId;
    // A background update says nothing either way: a failure shows in the
    // Updates panel and is tried again at the next launch.
    if (!quiet) {
        if (result.ok) showSuccess(tr('flow.updates.cliUpdated', { host: label }));
        else showError(tr('flow.updates.cliUpdateFailed', { host: label, detail: result.output || '' }));
    }
    const fresh = await ipcRenderer.invoke('cli-host-status', hostId).catch(() => null);
    if (fresh) hostCliStatus[hostId] = fresh;
    renderUpdates();
    return !!result.ok;
}

// This computer's own CLI, on its own switch (Settings → General). The same
// rules as the remotes: a clean git checkout that's behind, nothing else.
async function autoUpdateLocalCli(): Promise<void> {
    if (!dashboardHosts.some((h) => h.id === 'local')) return;
    const setting = await ipcRenderer.invoke('local-cli-auto').catch(() => ({ on: false }));
    if (!setting?.on) return;
    const status: HostCliStatus | null = await ipcRenderer.invoke('cli-host-status', 'local').catch(() => null);
    if (!status || !cliAutoUpdatable(status)) return;
    // Quietly (Shawn, Nov 2026: no prompt, no message). A failure shows in
    // the Updates panel, and is tried again at the next launch.
    const result = await ipcRenderer.invoke('cli-host-update', 'local').catch(() => null);
    track('cli_auto_update', { host_kind: 'local', result: result?.ok ? 'ok' : 'failed' });
}

// A CLI that updates itself: a clean checkout only behind its upstream. With
// edits or commits of its own, someone works in it, and it's left alone.
function cliAutoUpdatable(h: HostCliStatus): boolean {
    return h.kind === 'git' && h.behind > 0 && !h.dirty && !h.error && !(h.ahead && h.ahead > 0);
}

// Startup: every remote host whose CLI is a clean checkout behind its upstream
// is updated, and one line says which. Unreachable hosts are skipped quietly;
// the Updates panel shows them.
async function autoUpdateHostClis(): Promise<void> {
    await autoUpdateLocalCli();
    if (!autoCliUpdates()) return;
    await refreshHostCliStatus();
    const due = Object.values(hostCliStatus).filter(cliAutoUpdatable);
    for (const h of due) {
        const ok = await runHostCliUpdate(h.hostId, true);
        track('cli_auto_update', { host_kind: h.hostId === WSL_HOST ? 'wsl' : 'ssh', result: ok ? 'ok' : 'failed' });
    }
}

// An installed copy (the Windows installer) updates from GitHub Releases, not
// git: a version, a download, and a restart to put it in. The restart is the
// person's call — it ends every open terminal session.
function renderAppUpdateRow(r: { local: string; remote: string; error?: string; appState?: string; percent?: number }): string {
    let state = tr('flow.updates.upToDate');
    let cls = 'ok';
    let action = '';
    if (r.error) {
        state = r.error; cls = 'bad';
    } else if (r.appState === 'available') {
        state = tr('flow.updates.appAvailable', { version: r.remote }); cls = 'bad';
        action = `<button class="btn btn-primary btn-small" data-testid="update-run-app"
                          onclick="downloadAppUpdate()">${tr('common.update')}</button>`;
    } else if (r.appState === 'downloading') {
        state = tr('flow.updates.appDownloading', { percent: r.percent ?? 0 }); cls = 'testing';
    } else if (r.appState === 'ready') {
        state = tr('flow.updates.appReady'); cls = 'ok';
        action = `<button class="btn btn-primary btn-small" data-testid="update-install-app"
                          onclick="installAppUpdate()">${tr('flow.updates.restartInstall')}</button>`;
    }
    return `
        <div class="update-row" data-testid="update-app">
            <div class="update-head">
                <strong>Zeltro</strong>
                <span class="update-branch">${escapeHtml(tr('flow.updates.version', { version: r.local }))}</span>
            </div>
            <p class="ssh-status ${cls}" data-testid="update-state-app">${escapeHtml(state)}</p>
            ${action}
        </div>`;
}

function patchAppUpdate(patch: Record<string, unknown>): void {
    updateStatus = updateStatus.map((r: any) => (r.kind === 'app' ? { ...r, ...patch } : r));
    renderUpdates();
    renderUpdateBanner();
}

// `background`: started by the check, not by a click. A failure then leaves
// the usual "update available" banner to try by hand, rather than an error
// out of nowhere.
async function downloadAppUpdate(background = false): Promise<void> {
    patchAppUpdate({ appState: 'downloading', percent: 0 });
    const result = await ipcRenderer.invoke('download-app-update');
    if (!result?.ok) {
        patchAppUpdate({ appState: 'available' });
        if (!background) showError(tr('flow.updates.appDownloadFailed', { error: result?.error || '' }));
    }
}

async function installAppUpdate(): Promise<void> {
    // The whole window says it is happening: on Linux the install runs behind
    // a password prompt and then for a while with nothing changing, which
    // looked like nothing was going on (Shawn, Oct 2026). Zeltro quits and
    // comes back on its own; the overlay only comes down if it doesn't.
    showLoadingOverlay(tr('flow.updates.installingTitle'), tr('flow.updates.installingDetails'));
    const result = await ipcRenderer.invoke('install-app-update').catch((e: Error) => ({ ok: false, error: e.message }));
    if (result && result.ok === false) {
        hideLoadingOverlay();
        if (result.error) showError(result.error);
    }
}

ipcRenderer.on('app-update-progress', (_event: any, u: { state: string; percent: number }) => {
    patchAppUpdate({ appState: u.state, percent: u.percent });
});

async function showUpdates(): Promise<void> {
    showModal('updates-modal');
    const host = document.getElementById('updates-list');
    if (host) host.innerHTML = `<p class="app-list-empty">${tr('flow.updates.checking')}</p>`;
    await checkUpdatesInBackground();
    renderUpdates();
}

async function runUpdate(repoId: string): Promise<void> {
    const row = document.querySelector(`[data-testid="update-state-${repoId}"]`);
    if (row) { row.textContent = tr('flow.updates.updating'); row.className = 'ssh-status testing'; }

    const result = await ipcRenderer.invoke('update-repo', repoId);
    if (result.ok) {
        // Zeltro's own code: the banner offers the restart that runs it.
        if (repoId === 'gui') { guiRestartNeeded = true; renderUpdateBanner(); }
        else showSuccess(tr('flow.updates.restartToUse', { detail: result.detail }));
    } else {
        // A refusal or a conflict is shown as-is. Summarising git's own message
        // loses the part that says which file, which is the part that matters.
        showError(result.detail);
    }
    await checkUpdatesInBackground();
    renderUpdates();
}

// Parts of this region that are built by code and kept, so a language change
// redraws them rather than leaving the old language on screen.
i18nRerenders.push(
    () => renderGithubStatus(), () => refreshMicButtons(), () => renderUpdateBanner(),
    () => { if (document.getElementById('updates-modal')?.classList.contains('show') && updateStatus.length) renderUpdates(); },
    () => { if (document.getElementById('install-app-modal')?.classList.contains('show') && appCatalog.length) renderAppCatalog(); }
);

function showAboutModal(): void {
    const modal = document.getElementById('about-modal');
    if (modal) modal.classList.add('show');
    // Versions are read from the CLI, so refresh them each time rather than
    // showing whatever was true when the app started.
    showAboutVersions();
    // Close dropdown when opening modal (if it exists)
    const dropdown = document.getElementById('help-dropdown');
    if (dropdown) {
        dropdown.classList.remove('show');
    }
}

// Make showAboutModal available globally immediately
(window as any).showAboutModal = showAboutModal;

function closeAboutModal(): void {
    console.log('DEBUG: closeAboutModal called');
    const modal = document.getElementById('about-modal');
    if (modal) {
        modal.classList.remove('show');
    }
}

// Make closeAboutModal available globally immediately
(window as any).closeAboutModal = closeAboutModal;

// Close dropdown when clicking outside
document.addEventListener('click', function(event: Event) {
    const dropdown = document.getElementById('help-dropdown');
    const target = event.target as HTMLElement;
    
    if (dropdown && !target.closest('.dropdown')) {
        dropdown.classList.remove('show');
    }
});

// Close modal when clicking outside content
document.addEventListener('click', function(event: Event) {
    const modal = document.getElementById('about-modal');
    const target = event.target as HTMLElement;
    
    if (modal && target === modal) {
        closeAboutModal();
    }
});



(window as any).showModal = showModal;
(window as any).hideModal = hideModal;
(window as any).openUrl = openUrl;
(window as any).openProjectUrl = openProjectUrl;
(window as any).__projectUrls = projectUrls;
(window as any).startServices = startServices;
(window as any).stopServices = stopServices;
(window as any).startAllProjects = startAllProjects;
(window as any).stopAllProjects = stopAllProjects;
(window as any).createNewProject = createNewProject;
(window as any).cloneProject = cloneProject;
(window as any).closeModal = closeModal;
(window as any).showFieldError = showFieldError;
(window as any).clearFieldErrors = clearFieldErrors;
(window as any).submitNewProject = submitNewProject;
(window as any).handleCreateProject = handleCreateProject;
(window as any).toggleDropdown = toggleDropdown;
(window as any).showAboutModal = showAboutModal;
(window as any).closeAboutModal = closeAboutModal;
(window as any).showModal = showModal;


// ---------------------------------------------------------------------------
// Agents asking the app for things (`zeltro gui`)
//
// The CLI half is `zeltro gui <action>`: an agent in any session, on any host,
// can open a Settings tab, ask a question with buttons, ask for a secret, open
// the project in the browser, or send a notification. The main process fetches
// the requests off each host's bus; this is where they are shown and answered.
//
// The list is short on purpose. Nothing destructive is on it, anything that
// leaves the app asks first, and every request says which project it came
// from — an agent can be talked into asking for things by what it reads.
//
// Replies go to an agent, so their error text is English, like bus messages.
// ---------------------------------------------------------------------------

interface GuiRequest {
    version: number;
    id: string;
    action: string;
    args: Record<string, any>;
    from: { project: string; host: string; session?: string };
    sent_at: string;
}

const AGENT_GUI_KEY = 'zeltro-gui-agent-actions';
const NOTIFY_KEYS = {
    turn: 'zeltro-gui-notify-turn',
    input: 'zeltro-gui-notify-input',
    build: 'zeltro-gui-notify-build',
    os: 'zeltro-gui-notify-os',
    // The "the AI is asking you something" banner over the message box.
    ask: 'zeltro-gui-notify-ask'
} as const;
type NotifyPref = keyof typeof NOTIFY_KEYS;

function agentGuiEnabled(): boolean {
    try { return localStorage.getItem(AGENT_GUI_KEY) !== 'off'; } catch { return true; }
}

function setAgentGuiEnabled(on: boolean): void {
    try { localStorage.setItem(AGENT_GUI_KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
    void publishBusSessions();
}

function notifyPref(which: NotifyPref): boolean {
    try { return localStorage.getItem(NOTIFY_KEYS[which]) !== 'off'; } catch { return true; }
}

function setNotifyPref(which: NotifyPref, on: boolean): void {
    try { localStorage.setItem(NOTIFY_KEYS[which], on ? 'on' : 'off'); } catch { /* private mode */ }
}

function renderAgentGuiSettings(): void {
    const box = document.getElementById('agent-gui-enabled') as HTMLInputElement | null;
    if (box) box.checked = agentGuiEnabled();
    const cli = document.getElementById('auto-cli-updates') as HTMLInputElement | null;
    if (cli) cli.checked = autoCliUpdates();
    const local = document.getElementById('auto-cli-local') as HTMLInputElement | null;
    if (local) void ipcRenderer.invoke('local-cli-auto').then((s: { on: boolean }) => { local.checked = !!s?.on; });
    for (const which of Object.keys(NOTIFY_KEYS) as NotifyPref[]) {
        const el = document.getElementById(`notify-${which}`) as HTMLInputElement | null;
        if (el) el.checked = notifyPref(which);
    }
}

function guiReply(hostId: string, id: string, status: 'ok' | 'declined' | 'refused' | 'error',
                  extra: { result?: Record<string, any>; error?: string } = {}): Promise<unknown> {
    return ipcRenderer.invoke('gui-reply', hostId, { version: 1, id, status, ...extra });
}

// Which session asked: by the id the app gave it, else by project on that host.
function guiSource(hostId: string, req: GuiRequest): { session?: TerminalSession | undefined; project: string; hostId: string; key: string } {
    const session = (req.from.session ? terminalSessions.get(req.from.session) : undefined)
        || sessionForProject(hostId, req.from.project);
    const project = session?.project || req.from.project;
    const host = session?.hostId || hostId;
    return { session, project, hostId: host, key: projectKey(host, project) };
}

// Where a project can be opened from here — the address its row links to.
function projectAddress(hostId: string, name: string): string {
    const project = projects.find((p) => ((p as any).hostId || 'local') === hostId && p.name === name) as any;
    if (!project) return '';
    if (hostId === 'local') return project.localUrl || '';
    if (hostId === WSL_HOST) return project.port ? `http://localhost:${project.port}` : '';
    const profile = sshProfiles.find((p) => p.id === hostId);
    return profile && project.port ? `http://${profile.host}:${project.port}` : '';
}

// --- The dialog -------------------------------------------------------------
//
// One window, used by ask, secret and "open this link?". Requests queue: two
// agents asking at once get their answers in turn, never crossed.

interface GuiDialogSpec {
    project: string;
    text: string;
    reason?: string;
    /** A typed answer. Masked unless `plain`: a secret by default, free text for ask. */
    input?: { label: string; plain?: boolean };
    buttons: Array<{ label: string; value: string; primary?: boolean }>;
}

let guiDialogChain: Promise<unknown> = Promise.resolve();

// An agent can withdraw a request it stopped waiting for. Its dialog closes
// (or never opens, if still queued), and no reply is written.
const WITHDRAWN = { withdrawn: true } as const;
const withdrawnRequests = new Set<string>();
const openDialogCancels = new Map<string, () => void>();

function guiDialog(spec: GuiDialogSpec, requestId = ''): Promise<{ value: string; input: string } | null | typeof WITHDRAWN> {
    const run = () => new Promise<{ value: string; input: string } | null | typeof WITHDRAWN>((resolve) => {
        const modal = document.getElementById('gui-dialog-modal');
        if (!modal) { resolve(null); return; }
        if (requestId && withdrawnRequests.delete(requestId)) { resolve(WITHDRAWN); return; }
        const set = (id: string, text: string) => {
            const el = document.getElementById(id);
            if (el) { el.textContent = text; el.style.display = text ? '' : 'none'; }
        };
        set('gui-dialog-title', tr('flow.gui.fromAgent', { project: spec.project }));
        set('gui-dialog-text', spec.text);
        set('gui-dialog-reason', spec.reason || '');
        const group = document.getElementById('gui-dialog-input-group');
        const input = document.getElementById('gui-dialog-input') as HTMLInputElement | null;
        if (group) group.style.display = spec.input ? '' : 'none';
        set('gui-dialog-input-label', spec.input?.label || '');
        if (input) {
            input.value = '';
            input.type = spec.input?.plain ? 'text' : 'password';
            // Enter answers with what was typed, as the primary button would.
            input.onkeydown = (e: KeyboardEvent) => {
                if (e.key !== 'Enter' || !input.value.trim()) return;
                const primary = spec.buttons.find((b) => b.primary);
                if (primary) { e.preventDefault(); finish({ value: primary.value, input: input.value }); }
            };
        }

        let done = false;
        const finish = (answer: { value: string; input: string } | null | typeof WITHDRAWN) => {
            if (done) return;
            done = true;
            if (requestId) openDialogCancels.delete(requestId);
            observer.disconnect();
            modal.classList.remove('show');
            if (input) input.value = '';
            resolve(answer);
        };
        if (requestId) openDialogCancels.set(requestId, () => finish(WITHDRAWN));
        // Closed any other way (Escape, a stray closeModal) counts as dismissed,
        // so the agent is answered rather than left to time out.
        const observer = new MutationObserver(() => { if (!modal.classList.contains('show')) finish(null); });

        const buttons = document.getElementById('gui-dialog-buttons');
        if (buttons) {
            buttons.innerHTML = '';
            spec.buttons.forEach((b, i) => {
                const el = document.createElement('button');
                el.className = `btn ${b.primary ? 'btn-primary' : 'btn-secondary'}`;
                el.dataset.testid = `gui-dialog-button-${i}`;
                el.textContent = b.label;
                el.onclick = () => finish({ value: b.value, input: input?.value || '' });
                buttons.appendChild(el);
            });
        }
        showModal('gui-dialog-modal');
        observer.observe(modal, { attributes: true, attributeFilter: ['class'] });
        if (spec.input && input) setTimeout(() => input.focus(), 50);
        else (buttons?.querySelector('.btn-primary') as HTMLElement | null)?.focus();
    });
    const next = guiDialogChain.then(run, run);
    guiDialogChain = next;
    return next;
}

// --- Notifications ----------------------------------------------------------

type GuiLevel = 'info' | 'success' | 'warning' | 'danger';

function agentToast(level: GuiLevel, title: string, message: string, key: string): void {
    const host = document.getElementById('agent-toasts');
    if (!host) return;
    const el = document.createElement('div');
    el.className = `agent-toast agent-toast-${level}`;
    el.dataset.testid = `agent-toast-${level}`;
    el.setAttribute('role', level === 'danger' ? 'alert' : 'status');
    el.innerHTML = `
        <div class="agent-toast-body">
            <strong class="agent-toast-title"></strong>
            <span class="agent-toast-message"></span>
        </div>
        <button class="agent-toast-close" aria-label="${escapeHtml(tr('common.close'))}">×</button>`;
    (el.querySelector('.agent-toast-title') as HTMLElement).textContent = title;
    const msg = el.querySelector('.agent-toast-message') as HTMLElement;
    msg.textContent = message;
    if (!message) msg.remove();
    (el.querySelector('.agent-toast-close') as HTMLElement).onclick = (e) => { e.stopPropagation(); el.remove(); };
    el.onclick = () => { el.remove(); if (document.querySelector(`.project-row[data-key="${CSS.escape(key)}"]`)) selectProject(key); };
    host.appendChild(el);
    // Danger stays until dismissed; the rest step aside on their own.
    if (level !== 'danger') setTimeout(() => el.remove(), level === 'warning' ? 15000 : 8000);
    while (host.children.length > 5) host.firstElementChild?.remove();
}

// A system notification, only when the app is not what the user is looking at.
function osNotify(title: string, body: string, key: string): void {
    if (!notifyPref('os') || document.hasFocus()) return;
    try {
        const n = new Notification(title, { body });
        n.onclick = () => { void ipcRenderer.invoke('focus-window'); if (key) selectProject(key); };
    } catch { /* notifications unavailable */ }
}

function notifyFromAgent(level: GuiLevel, title: string, message: string, key: string): void {
    agentToast(level, title, message, key);
    osNotify(title, message, key);
}

// --- Attention: a mark on a project row until it is looked at -----------------

const attention = new Map<string, 'turn' | 'input'>();

function attentionBadge(key: string): string {
    const kind = attention.get(key);
    if (!kind) return '';
    return `<span class="row-attention ${kind}" data-testid="row-attention-${escapeHtml(splitProjectKey(key).name)}"
                  title="${escapeHtml(kind === 'input' ? tr('flow.gui.needsInputBadge') : tr('flow.gui.turnDoneBadge'))}"></span>`;
}

function markAttention(key: string, kind: 'turn' | 'input'): void {
    // "Needs you" outranks "finished".
    if (attention.get(key) === 'input' && kind === 'turn') return;
    attention.set(key, kind);
    renderProjects();
}

function clearAttention(key: string): void {
    if (!attention.delete(key)) return;
    document.querySelector(`.project-row[data-key="${CSS.escape(key)}"] .row-attention`)?.remove();
}

// Is this session what the user is looking at right now?
function sessionOnScreen(session?: TerminalSession): boolean {
    return !!session && session.id === activeTerminalId && document.hasFocus();
}

function handleGuiEvent(src: { session?: TerminalSession | undefined; project: string; key: string }, event: string): void {
    // A finished turn has usually changed the app, so the preview shows it
    // without anyone pressing reload (Shawn, Oct 2026). On screen or not.
    if (event === 'turn-done' || event === 'build-done') refreshSessionPreview(src.session);
    // What a person would see in the preview, checked once the page has
    // reloaded; problems go to the agent (checkPreviewHealth).
    if ((event === 'turn-done' || event === 'build-done') && src.session) void checkPreviewHealth(src.session);
    // On Zeltro's key, what's left is asked after each turn.
    if ((event === 'turn-done' || event === 'build-done') && src.session?.profileId && isStarterProfileId(src.session.profileId)) {
        void checkStarterBalance(src.session.profileId);
    }
    if (sessionOnScreen(src.session)) return;
    if (event === 'turn-done') {
        if (notifyPref('turn')) markAttention(src.key, 'turn');
    } else if (event === 'needs-input') {
        if (src.session) { src.session.askEvent = true; checkTerminalQuestion(src.session); }
        if (!notifyPref('input')) return;
        markAttention(src.key, 'input');
        notifyFromAgent('warning', tr('flow.gui.needsInputTitle', { project: src.project }), '', src.key);
    } else if (event === 'build-done') {
        if (!notifyPref('build')) return;
        markAttention(src.key, 'turn');
        notifyFromAgent('info', tr('flow.gui.buildDoneTitle', { project: src.project }), '', src.key);
    }
}

// --- Requests ---------------------------------------------------------------

const SETTINGS_TABS: Record<string, 'general' | 'appearance' | 'services' | 'hosts' | 'ai' | 'github'> = {
    general: 'general', appearance: 'appearance', services: 'services', remotes: 'hosts', ai: 'ai', github: 'github'
};

async function handleGuiRequest(hostId: string, req: GuiRequest): Promise<void> {
    // Hook events are counted by nobody: they fire every turn.
    if (req.action !== 'event') track('gui_action', { action: req.action });
    const src = guiSource(hostId, req);
    const a = req.args || {};
    const refuse = (error: string) => guiReply(hostId, req.id, 'refused', { error });

    switch (req.action) {
        case 'settings': {
            const tab = SETTINGS_TABS[String(a.tab)];
            if (!tab) { await refuse(`Unknown settings tab: ${a.tab}. Use one of ${Object.keys(SETTINGS_TABS).join(', ')}.`); return; }
            await showSettings(tab);
            const banner = document.getElementById('settings-agent-request');
            if (banner) {
                banner.textContent = a.reason
                    ? tr('flow.gui.settingsBanner', { project: src.project, reason: String(a.reason) })
                    : tr('flow.gui.settingsBannerNoReason', { project: src.project });
                banner.style.display = '';
            }
            await guiReply(hostId, req.id, 'ok', { result: {} });
            return;
        }
        case 'ask': {
            // Retired (Shawn, Nov 2026): a pop-up question was clunky and only
            // some agents used it. Questions belong in the chat.
            await refuse('Ask the person in the chat instead.');
            return;
        }
        case 'secret': {
            const name = String(a.name || '');
            const file = String(a.file || '.env');
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name)) { await refuse('secret needs a variable name like OPENAI_API_KEY.'); return; }
            const answer = await guiDialog({
                project: src.project,
                text: tr('flow.gui.secretAsk', { name, file, project: src.project }),
                reason: a.reason ? String(a.reason) : '',
                input: { label: name },
                buttons: [{ label: tr('common.cancel'), value: '' }, { label: tr('common.save'), value: 'save', primary: true }]
            }, req.id);
            if (answer && 'withdrawn' in answer) return;
            await (answer && answer.value === 'save' && answer.input
                ? guiReply(hostId, req.id, 'ok', { result: { value: answer.input } })
                : guiReply(hostId, req.id, 'declined'));
            return;
        }
        case 'notify': {
            const level: GuiLevel = ['info', 'success', 'warning', 'danger'].includes(a.level) ? a.level : 'info';
            const title = String(a.title || '').slice(0, 200) || tr('flow.gui.fromAgent', { project: src.project });
            const message = String(a.message || '').slice(0, 2000);
            // Kept in the project's Notices list (logins especially), and shown.
            addProjectNotice(src.key, level, title, message);
            notifyFromAgent(level, `${src.project}: ${title}`, message, src.key);
            return;
        }
        case 'open': {
            const own = projectAddress(src.hostId, src.project);
            if (a.project) {
                if (!own) { await refuse('This project has no address to open. Is it running?'); return; }
                openUrl(own);
                await guiReply(hostId, req.id, 'ok', { result: { url: own } });
                return;
            }
            const url = String(a.url || '');
            if (!/^https?:\/\/[^\s]+$/i.test(url)) { await refuse('open takes an http:// or https:// URL, or --project.'); return; }
            const sameSite = !!own && (url === own || url.startsWith(own.replace(/\/$/, '') + '/'));
            if (!sameSite) {
                const ok = await guiDialog({
                    project: src.project, text: tr('flow.gui.openAsk', { url }),
                    buttons: [{ label: tr('common.cancel'), value: '' }, { label: tr('flow.gui.open'), value: 'open', primary: true }]
                }, req.id);
                if (ok && 'withdrawn' in ok) return;
                if (!ok || ok.value !== 'open') { await guiReply(hostId, req.id, 'declined'); return; }
            }
            openUrl(url);
            await guiReply(hostId, req.id, 'ok', { result: { url } });
            return;
        }
        case 'event':
            // A finished turn can carry the agent's last message (the CLI's
            // hook reads it), which is the summary until the next one.
            handleGuiEvent(src, String(a.event));
            return;
        case 'screenshot': {
            // `zeltro gui screenshot [--path /page]`: answers with the PNG's
            // path in the project, for the agent to open.
            const path = typeof a.path === 'string' && /^\/?[^\s]*$/.test(a.path) ? a.path : '';
            const shot = await screenshotForAgent(src.session, path);
            await (shot.file
                ? guiReply(hostId, req.id, 'ok', { result: { file: shot.file, url: shot.url } })
                : refuse(shot.error || 'No screenshot.'));
            return;
        }
        case 'report': {
            // `zeltro gui report "<what went wrong>" [--details "…"]`: an agent
            // that hits a problem with Zeltro itself files it in Bugsink, like
            // the app's own errors and through the same scrubbing (Shawn, Oct
            // 2026). The project's name is taken out too.
            const title = String(a.title || '').trim().slice(0, 200);
            if (!title) { await refuse('report needs a short description of what went wrong.'); return; }
            const caps = await aiCapsFor(src.hostId).catch(() => ({} as any));
            const hostKind = src.hostId === 'local' ? 'local' : src.hostId === WSL_HOST ? 'wsl' : 'ssh';
            const details = `Reported by the agent (${src.session?.agent || caps?.agent || 'unknown'}, ${hostKind} host).\n\n`
                + String(a.details || '').slice(0, 4000);
            try {
                ipcRenderer.send('telemetry-error', { type: 'AgentReport', message: title, handled: true, level: 'warning',
                    details, redact: [src.project] });
            } catch { /* app closing */ }
            await guiReply(hostId, req.id, 'ok', { result: { sent: true } });
            return;
        }
        case 'status': {
            // `zeltro gui status "<text>"`: it went to a panel beside the
            // message box, which Shawn dropped (Nov 2026). Still accepted, so
            // an agent that calls it gets no error; it shows nothing now.
            return;
        }
        case 'preview': {
            // `zeltro gui preview [--path /page]`: the agent changed the app and
            // wants the user to see it. Does not wait, like notify.
            const path = typeof a.path === 'string' && /^\/?[^\s]*$/.test(a.path) ? a.path : '';
            refreshSessionPreview(src.session, path);
            return;
        }
        default:
            await refuse(`This Zeltro app does not support "${req.action}". Update the app, or do it another way.`);
    }
}

ipcRenderer.on('gui-cancel', (_event: any, payload: { hostId: string; id: string }) => {
    const close = openDialogCancels.get(payload.id);
    if (close) close();
    else withdrawnRequests.add(payload.id);   // still queued: skipped when its turn comes
});

ipcRenderer.on('gui-request', (_event: any, payload: { hostId: string; request: GuiRequest }) => {
    void handleGuiRequest(payload.hostId, payload.request).catch((error) => {
        console.error('gui request failed:', error);
        void guiReply(payload.hostId, payload.request.id, 'error', { error: String((error as Error)?.message || error) });
    });
});

// --- When an agent's own hooks cannot say "turn done" -------------------------
//
// Claude Code, Codex and Aider report it themselves through `zeltro gui event`
// (the CLI wires their hooks; the host's probe says which). Gemini, Qwen,
// OpenCode and Hermes don't (yet), so for them the app watches: a turn starts when Enter goes in, and is
// over once the terminal has been quiet for a while. It costs no tokens either
// way.

const turnWatch = new Map<string, { working: boolean; lastOutput: number }>();
const TURN_QUIET_MS = 6000;

function noteTurnStarted(sessionId: string): void {
    turnWatch.set(sessionId, { working: true, lastOutput: Date.now() });
}

function noteOutput(sessionId: string): void {
    const w = turnWatch.get(sessionId);
    if (w) w.lastOutput = Date.now();
}

async function reportsOwnTurns(session: TerminalSession): Promise<boolean> {
    const caps = await aiCapsFor(session.hostId);
    const agent = session.agent || caps.agent || '';
    return !!caps.gui && (caps.guiEventAgents || []).includes(agent);
}

setInterval(() => {
    for (const [id, w] of turnWatch) {
        if (!w.working || Date.now() - w.lastOutput < TURN_QUIET_MS) continue;
        w.working = false;
        const session = terminalSessions.get(id);
        if (!session || session.exited) { turnWatch.delete(id); continue; }
        void reportsOwnTurns(session).then((own) => {
            if (!own) handleGuiEvent({ session, project: session.project, key: projectKey(session.hostId, session.project) }, 'turn-done');
        });
    }
}, 1000);


// ---------------------------------------------------------------------------
// Terms, license key, usage counts and error reports
//
// The terms are agreed to on first run (after the language), and again when
// they change. They include sending anonymous usage counts and scrubbed error
// reports, which is required, so the only other choice is Quit. The main
// process sends nothing until they are accepted.
// ---------------------------------------------------------------------------

function track(name: string, data: Record<string, unknown> = {}): void {
    try { ipcRenderer.send('telemetry-event', name, data); } catch { /* app closing */ }
}

window.addEventListener('error', (e: ErrorEvent) => {
    try {
        ipcRenderer.send('telemetry-error', { type: e.error?.name || 'Error', message: e.message, stack: e.error?.stack });
    } catch { /* app closing */ }
});
window.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
    const r: any = e.reason;
    try {
        ipcRenderer.send('telemetry-error', { type: r?.name || 'UnhandledRejection', message: r?.message || String(r), stack: r?.stack });
    } catch { /* app closing */ }
});

async function maybeAskTerms(): Promise<void> {
    const state = await ipcRenderer.invoke('terms-state');
    if (state.accepted) {
        afterTermsAccepted();
        return;
    }
    // Agreed to an earlier version: the same screen, saying the terms changed
    // and what changed, so an update can't quietly change what was agreed to.
    const updated = !!state.previous;
    const title = document.getElementById('terms-title');
    if (title) title.textContent = tr(updated ? 'terms.updatedTitle' : 'terms.title');
    const news = document.getElementById('terms-whats-new');
    if (news) news.style.display = updated ? '' : 'none';
    if (updated) track('terms_updated_shown', { from: state.previous, to: state.version });
    showModal('terms-modal');
}

async function acceptTerms(): Promise<void> {
    await ipcRenderer.invoke('terms-accept');
    document.getElementById('terms-modal')?.classList.remove('show');
    afterTermsAccepted();
}

function declineTerms(): void {
    void ipcRenderer.invoke('terms-decline');
}

let appStartReported = false;

// What waits for the terms: the launch count, and then anything that would
// otherwise pop up over them (Windows' WSL setup, the optional AI setup).
function afterTermsAccepted(): void {
    // What the Windows installer's WSL step did, once per install.
    ipcRenderer.send('report-windows-prepare');
    if (!appStartReported) {
        appStartReported = true;
        track('app_start', {
            language: i18nState.language, theme: currentTheme, licensed: licenseInfo?.kind === 'licensed',
            hosts_local: dashboardHosts.filter((h) => h.id === 'local').length,
            hosts_wsl: dashboardHosts.filter((h) => h.id === WSL_HOST).length,
            hosts_ssh: dashboardHosts.filter((h) => h.id !== 'local' && h.id !== WSL_HOST).length
        });
    }
    void maybeShowLicenseNag();
    // After the dashboard has its hosts; nothing on screen waits for it.
    setTimeout(() => { void autoUpdateHostClis(); }, 20000);
}

// --- The license --------------------------------------------------------------

interface LicenseInfo {
    kind: 'none' | 'licensed' | 'disabled' | 'invalid' | 'unverified';
    licensee?: string;
    hint?: string;
    installId: string;
    pending?: { order: string; business: string } | null;
}

let licenseInfo: LicenseInfo | null = null;

async function refreshLicense(): Promise<void> {
    licenseInfo = await ipcRenderer.invoke('license-state');
    renderLicense();
}

// The panel above the projects stays until a valid key is in. Shawn: no
// dismiss. It is the whole of what an unlicensed copy does differently.
function renderLicense(): void {
    const info = licenseInfo;
    const panel = document.getElementById('license-panel');
    if (panel) panel.style.display = info && info.kind !== 'licensed' ? '' : 'none';
    document.querySelectorAll<HTMLElement>('[data-license-nag]').forEach((el) => {
        el.style.display = info && info.kind !== 'licensed' ? '' : 'none';
    });

    const status = document.getElementById('license-status');
    if (status && info) {
        const text: Record<LicenseInfo['kind'], string> = {
            none: tr('license.status.none'),
            licensed: tr('license.status.licensed', { licensee: info.licensee || '' }),
            disabled: tr('license.status.disabled', { hint: info.hint || '' }),
            invalid: tr('license.status.invalid', { hint: info.hint || '' }),
            unverified: tr('license.status.unverified', { hint: info.hint || '' })
        };
        status.textContent = text[info.kind];
        status.className = `license-status ${info.kind}`;
    }
    const remove = document.getElementById('license-remove');
    if (remove) remove.style.display = info && info.kind !== 'none' ? '' : 'none';
    const id = document.getElementById('license-install-id');
    if (id && info) id.textContent = info.installId;
    const pending = document.getElementById('license-pending');
    const showPending = Boolean(info?.pending && info.kind !== 'licensed');
    if (pending) pending.style.display = showPending ? '' : 'none';
    const pendingText = document.getElementById('license-pending-text');
    if (pendingText && showPending && info?.pending) {
        pendingText.textContent = tr('license.pending.text', { order: info.pending.order, business: info.pending.business });
    }
}

async function activateLicense(): Promise<void> {
    const input = document.getElementById('license-key') as HTMLInputElement | null;
    const button = document.getElementById('license-activate') as HTMLButtonElement | null;
    if (!input) return;
    if (button) button.disabled = true;
    try {
        const result = await ipcRenderer.invoke('license-activate', input.value);
        if (result.ok) {
            input.value = '';
            showSuccess(tr('license.activated', { licensee: result.state?.licensee || '' }));
        } else {
            showError(result.error || tr('license.status.invalid', { hint: '' }));
        }
    } finally {
        if (button) button.disabled = false;
        await refreshLicense();
    }
}

async function removeLicense(): Promise<void> {
    if (!confirm(tr('license.removeConfirm'))) return;
    await ipcRenderer.invoke('license-remove');
    await refreshLicense();
}

// Once per launch, for a copy with no valid key; then whatever else startup had
// to show (Windows' WSL setup).
let licenseNagShown = false;

async function maybeShowLicenseNag(): Promise<void> {
    await refreshLicense();
    if (licenseNagShown || licenseInfo?.kind === 'licensed') {
        void afterLicenseStep();
        return;
    }
    licenseNagShown = true;
    showModal('license-nag-modal');
}

function closeLicenseNag(): void {
    document.getElementById('license-nag-modal')?.classList.remove('show');
    void afterLicenseStep();
}

// --- "The AI is asking you something" -------------------------------------------------
//
// Shawn, Nov 2026: no pop-up questions; when an agent asks in its terminal
// (y/n, a numbered or arrow-key menu, "Do you want to…"), a banner over the
// message box says to click the terminal and answer there. Read from the
// bottom of the terminal's screen, so it works for every agent, and also
// raised by the agent's own needs-input event.
// A question waits on the last line (the cursor's): y/n, "Do you want to…?".
// A menu is redrawn by the agent's screen and cleared once answered, so it
// counts anywhere near the bottom.
const LINE_QUESTION = new RegExp([
    '\\((y\\/n|Y\\/n|y\\/N|yes\\/no)\\)', '\\[(y\\/n|Y\\/n|y\\/N)\\]',
    '\\bDo you want to\\b.*\\?', '\\bWould you like to\\b.*\\?', '\\b(Continue|Proceed)\\?\\s*$'
].join('|'), 'i');
const MENU_QUESTION = new RegExp([
    '\\b(Enter to (confirm|select|continue|submit)|Press Enter to|Use arrow keys|esc to cancel)\\b',
    '^\\s*[❯›>▶●]\\s*\\d+[.)]\\s', '\\bAllow (once|always|this)\\b', '\\b(Trust|trust) (this|the) folder',
    '\\b(Select|Choose) an? (option|action)\\b'
].join('|'), 'i');
const questionChecks = new Map<string, ReturnType<typeof setTimeout>>();

function terminalAsking(session: TerminalSession): boolean {
    const buf = session.term.buffer.active;
    for (let i = buf.length - 1, seen = 0; i >= 0 && seen < 14; i--) {
        const line = buf.getLine(i)?.translateToString(true) || '';
        if (!line.trim()) continue;
        if (seen === 0 && LINE_QUESTION.test(line)) return true;
        seen++;
        if (MENU_QUESTION.test(line)) return true;
    }
    return false;
}

function checkTerminalQuestion(session: TerminalSession): void {
    clearTimeout(questionChecks.get(session.id));
    questionChecks.set(session.id, setTimeout(() => {
        const asking = !session.exited && notifyPref('ask') && (!!session.askEvent || terminalAsking(session));
        const was = session.view.classList.contains('asking');
        session.view.classList.toggle('asking', asking);
        dockOfView(session.view)?.classList.toggle('asking', asking);
        if (asking && !was) {
            track('terminal_question_shown', {});
            // Not looking at it: the project's tab says it needs them.
            if (activeTabKey !== projectKey(session.hostId, session.project)) markAttention(projectKey(session.hostId, session.project), 'input');
        }
    }, 350));
}

function answerInTerminal(project: string): void {
    const session = sessionForProject(hostOf(project), project);
    if (!session) return;
    setDockPane(dockOfView(session.view), 'terminal');
    session.term.focus();
}

// --- Checking the preview after the agent's turn ---------------------------------------
//
// Shawn, Nov 2026: a first project opened on Django's admin login, unstyled,
// with no account. The agent had checked only that the site answered, and a
// redirect to a login page answers. So once the agent ends a turn, Zeltro
// looks at the preview as a person would: requests that failed (styles,
// scripts, images), the page answering with an error, a login page, a blank
// page, broken images. Anything found goes to the agent as a message in its
// session, to fix before the person has to notice. The same findings are
// never sent twice, and at most three times a session, so it can't loop.
const previewNudges = new Map<string, { sent: number; last: string }>();

async function checkPreviewHealth(session: TerminalSession): Promise<void> {
    if (session.exited || previewUrlFor(session.hostId, session.project) === null) return;
    const tab = tabFor(session.hostId, session.project);
    const page = tab?.view.querySelector('webview') as any;
    if (!tab || !page) return;
    // The turn's own reload (refreshSessionPreview) first: wait for it to settle.
    await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; page.removeEventListener('did-stop-loading', settle); resolve(); };
        const settle = () => setTimeout(finish, 1500);
        page.addEventListener('did-stop-loading', settle);
        setTimeout(finish, 12000);
    });
    let health: any = null;
    try { health = await ipcRenderer.invoke('preview-health', page.getWebContentsId()); } catch { return; }
    if (!health?.page) return;
    const problems = previewProblems(health);
    const state = previewNudges.get(session.id) || { sent: 0, last: '' };
    const signature = problems.join('\n');
    if (!problems.length) { state.last = ''; previewNudges.set(session.id, state); return; }
    if (signature === state.last || state.sent >= 3 || session.exited) return;
    state.sent += 1;
    state.last = signature;
    previewNudges.set(session.id, state);
    track('preview_check_nudge', { count: problems.length });
    typeIntoSession(session, `Zeltro checked this project's preview after your last turn and found problems a person would see:\n${
        problems.map((p) => `- ${p}`).join('\n')}\nPlease fix them, then check the preview again (zeltro gui screenshot).`);
}

function previewProblems(h: any): string[] {
    const out: string[] = [];
    const page = h.page || {};
    const short = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
    if (h.mainStatus >= 500) out.push(`The page answers with an error (HTTP ${h.mainStatus}) at ${short(page.url || h.mainUrl)}.`);
    else if (h.mainStatus >= 400) out.push(`The page isn't found (HTTP ${h.mainStatus}) at ${short(page.url || h.mainUrl)}.`);
    const failed = (h.failed || []) as Array<{ url: string; status: number; type: string; error?: string }>;
    if (failed.length) {
        const list = failed.slice(0, 6).map((f) => `${f.status || f.error || 'failed'} ${short(f.url)}`).join(', ');
        out.push(`${failed.length} of its files didn't load (${list}${failed.length > 6 ? ', …' : ''}), so the page can look broken or unstyled.`);
    }
    if (page.brokenImages?.length && !failed.some((f) => f.type === 'image')) {
        out.push(`${page.brokenImages.length} image(s) don't show (${page.brokenImages.map(short).join(', ')}).`);
    }
    if (page.password && /log-?in|sign-?in|auth|admin/i.test(String(page.path || ''))) {
        out.push(`It opens on a login page (${short(page.url)}). If this app shouldn't need an account, make it open without one; if it should, create the first account and tell me the login.`);
    }
    if (!h.mainStatus || h.mainStatus < 400) {
        if ((page.textLength || 0) < 15 && !(page.media > 0)) out.push(`The page at ${short(page.url)} is blank.`);
    }
    return out;
}

// --- Zeltro's key used up -----------------------------------------------------------
//
// Someone on Zeltro's key alone, once it runs out (Shawn, Nov 2026): a
// window says so, once per computer, and Connect my AI goes on to the AI
// setup screens. Noticed from the proxy's own refusal in a session's output,
// from what's left after each turn on that key, and once at launch when the
// default AI is that key. The AI they connect becomes the default, the used
// up one is removed, and sessions that ran on it start again on the new one.

function isStarterProfileId(id: string): boolean {
    const p = aiProfiles.find((x) => x.id === id);
    return !!p && /\/api\/v1\/starter\//.test(p.apiBase || '');
}

async function checkStarterBalance(profileId: string): Promise<void> {
    const r = await ipcRenderer.invoke('starter-balance', profileId).catch(() => null);
    if (r?.gone) await starterGone();
}

let starterGoneShowing = false;
async function starterGone(): Promise<void> {
    if (starterGoneShowing) return;
    starterGoneShowing = true;
    try {
        if (await ipcRenderer.invoke('starter-out-notified').catch(() => true)) return;
        await ipcRenderer.invoke('starter-out-notified', true);
        // After whatever window is up now (a first run, a sign-in).
        while (document.querySelector('.modal.show')) await new Promise((r) => setTimeout(r, 500));
        track('starter_used_up_shown', {});
        showModal('starter-out-modal');
    } finally {
        starterGoneShowing = false;
    }
}

async function connectAfterStarter(): Promise<void> {
    closeModal();
    track('starter_used_up_connect', {});
    await openAiSetup(false, true);
}

// The AI connected after Zeltro's key ran out takes its place: the default,
// the used-up profile removed, and its sessions started again on the new AI
// once the setup screens (and any sign-in) are done.
async function replaceStarterProfiles(newId: string): Promise<void> {
    await loadAiProfiles();
    const starters = aiProfiles.filter((p) => p.id !== newId && /\/api\/v1\/starter\//.test(p.apiBase || ''));
    if (!starters.length) return;
    const ids = new Set(starters.map((p) => p.id));
    const sessions = [...terminalSessions.values()].filter((s) => s.profileId && ids.has(s.profileId) && !s.exited);
    for (const p of starters) await ipcRenderer.invoke('delete-ai-profile', p.id).catch(() => null);
    await ipcRenderer.invoke('set-default-ai-profile', newId).catch(() => null);
    await loadAiProfiles();
    void renderAiProfileList();
    if (!sessions.length) return;
    while (document.querySelector('.modal.show')) await new Promise((r) => setTimeout(r, 500));
    for (const session of sessions) {
        const { project, hostId } = session;
        killTerminal(session.id);
        await startResumeSession(project, hostId, newId);
    }
}

// At launch: the default AI on Zeltro's key, and nothing left on it.
async function checkStarterAtLaunch(): Promise<void> {
    await loadAiProfiles().catch(() => null);
    if (defaultAiProfileId && isStarterProfileId(defaultAiProfileId)) await checkStarterBalance(defaultAiProfileId);
}

// --- Report a problem ------------------------------------------------------------

function showReportProblem(): void {
    for (const id of ['report-title', 'report-details']) {
        const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
        if (el) el.value = '';
    }
    clearFieldErrors();
    showModal('report-modal');
    track('report_shown', {});
    setTimeout(() => (document.getElementById('report-title') as HTMLInputElement | null)?.focus(), 50);
}

async function sendReportProblem(): Promise<void> {
    const val = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null)?.value.trim() || '';
    const title = val('report-title');
    if (!title) { showFieldError('report-title', tr('report.needTitle')); return; }
    const send = document.getElementById('report-send') as HTMLButtonElement | null;
    send?.classList.add('busy');
    const r = await ipcRenderer.invoke('user-report', { title, details: val('report-details'), email: val('report-email') })
        .catch(() => ({ ok: false, reason: 'network' }));
    send?.classList.remove('busy');
    track('report_sent', { result: r.ok ? 'ok' : 'failed', reason: r.ok ? '' : String(r.reason || '') });
    if (!r.ok) {
        showError(tr(r.reason === 'off' ? 'report.off' : r.reason === 'terms' ? 'report.terms' : 'report.failed'));
        return;
    }
    closeModal();
    showSuccess(tr('report.thanks'));
}

function copyInstallId(): void {
    if (licenseInfo?.installId) void navigator.clipboard.writeText(licenseInfo.installId);
}

void refreshLicense();
