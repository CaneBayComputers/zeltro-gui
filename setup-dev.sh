#!/bin/bash

# Zeltro developer setup — Ubuntu / Debian / Linux Mint
#
# Sets a machine up to run and develop Zeltro the way the main workstation is:
#
#   ~/repos/zeltro/zeltro-cli   the CLI checkout, linked in as the system's
#                               `zeltro` by the CLI's own installer
#   ~/repos/zeltro/zeltro-gui   the GUI checkout (branch dev), run from source
#   "Zeltro" in the app menu    scripts/zeltro-gui-dev.sh: builds the
#                               TypeScript, then starts Electron on it
#
# plus everything needed to build, test and package both: Node 20 through nvm,
# Docker (from the CLI installer), Xvfb for the GUI's test suite, and the
# packaging tools scripts/release.sh uses.
#
# This is not how people install Zeltro. They download the app (deb, rpm,
# pacman, dmg, Windows installer), and the app installs the CLI itself. The
# old per-platform GUI installers (install-ubuntu.sh and friends), which built
# the app from source for end users, were removed in Nov 2026 for that reason;
# this replaced install-ubuntu.sh.
#
# Clone the GUI, then run this from the checkout:
#   git clone -b dev git@github.com:CaneBayComputers/zeltro-gui.git ~/repos/zeltro/zeltro-gui
#   (or https://github.com/CaneBayComputers/zeltro-gui.git without a GitHub SSH key)
#   ~/repos/zeltro/zeltro-gui/setup-dev.sh
# The CLI is cloned beside it (~/repos/zeltro/zeltro-cli) if it isn't there.
# Every step is safe to re-run.

set -euo pipefail

for arg in "$@"; do
    case $arg in
        --help)
            echo "Zeltro developer setup (Ubuntu / Debian / Linux Mint)"
            echo ""
            echo "Run from a zeltro-gui checkout: <checkout>/setup-dev.sh"
            echo "The zeltro-cli checkout goes beside it."
            exit 0
            ;;
        *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
    esac
done

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; CYAN='\033[0;36m'; NC='\033[0m'
step() { echo; echo -e "${CYAN}== $1${NC}"; }
ok()   { echo -e "${GREEN}✓ $1${NC}"; }
warn() { echo -e "${YELLOW}⚠ $1${NC}"; }
die()  { echo -e "${RED}✗ $1${NC}" >&2; exit 1; }

NODE_MAJOR=20
CLI_REPO_URL="https://github.com/CaneBayComputers/zeltro-cli.git"

echo -e "${BLUE}Zeltro developer setup${NC}"
echo "======================"

[[ $EUID -ne 0 ]] || die "Run this as your normal user, not root. It asks for sudo when it needs it."
command -v apt-get >/dev/null 2>&1 || die "This is for Ubuntu, Debian and Linux Mint (apt-get not found)."

# The GUI checkout is the one this script is in, found from its own path so
# `./zeltro-gui/setup-dev.sh` from the parent works too. The CLI goes beside it.
SELF_DIR=""
[[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]] && SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)"
[[ -n "$SELF_DIR" && -f "$SELF_DIR/package.json" && -f "$SELF_DIR/scripts/zeltro-gui-dev.sh" ]] \
    || die "Run this from a zeltro-gui checkout: git clone it first, then <checkout>/setup-dev.sh"
GUI_DIR="$SELF_DIR"
BASE_DIR="$(dirname "$GUI_DIR")"
CLI_DIR="$BASE_DIR/zeltro-cli"
echo "Checkouts: $CLI_DIR"
echo "           $GUI_DIR"

# sudo once, up front, kept alive for the run. `sudo -n` first: cloud images
# grant NOPASSWD alongside a password-requiring rule, and plain `sudo -v`
# prompts anyway.
if sudo -n true 2>/dev/null; then
    ok "Passwordless sudo available"
else
    echo -e "${YELLOW}Setup needs sudo for system packages and Docker. You'll be asked once.${NC}"
    sudo -v || die "sudo access is required."
fi
# `|| true`: set -e reaches into the subshell, and `sudo -n -v` can fail where
# a password rule coexists with NOPASSWD, which would end the keepalive at once.
( while true; do sudo -n -v 2>/dev/null || true; sleep 50; done ) &
SUDO_KEEPALIVE_PID=$!
# Keep the real exit status: a bare `exit` here would report kill's.
trap 'rc=$?; kill "$SUDO_KEEPALIVE_PID" 2>/dev/null || true; exit $rc' EXIT

###############################
step "System packages"
###############################
# Ubuntu 24.04 renamed some libraries with a t64 suffix; take whichever exists.
pick() { local p; for p in "$@"; do apt-cache show "$p" >/dev/null 2>&1 && { echo "$p"; return; }; done; }
sudo apt-get update -y -q
PACKAGES=(
    # basics, and what node-gyp needs to build node-pty for Electron
    git curl ca-certificates jq build-essential python3
    libx11-dev libxkbfile-dev libsecret-1-dev
    # Electron's own runtime libraries
    "$(pick libgtk-3-0t64 libgtk-3-0)" libnss3 libgbm1 "$(pick libasound2t64 libasound2)"
    libxss1 libxtst6 libnotify4 "$(pick libatspi2.0-0t64 libatspi2.0-0)"
    # the launcher (notify-send on failure, wmctrl to raise a running window)
    libnotify-bin wmctrl xdotool
    # the GUI test suite runs the app on a virtual display
    xvfb
    # scripts/release.sh: Linux packages, the pacman repack, GitHub releases
    dpkg-dev fakeroot rpm libarchive-tools zstd imagemagick
    # the CLI's tests and tools
    trash-cli bsdutils sshpass
)
sudo apt-get install -y "${PACKAGES[@]}"
ok "System packages installed"

###############################
step "Node.js $NODE_MAJOR (nvm)"
###############################
# Through nvm, as on the workstation: no sudo for npm, and the launcher knows
# where to find it. Installed before the CLI installer, which then sees Node
# and leaves it alone (it would otherwise make the latest LTS the default).
export NVM_DIR="$HOME/.nvm"
if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    NVM_VERSION="$(curl -fsSL https://api.github.com/repos/nvm-sh/nvm/releases/latest 2>/dev/null \
        | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)"
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION:-v0.40.1}/install.sh" | bash
fi
set +u   # nvm.sh is not written for set -u
# shellcheck disable=SC1091
. "$NVM_DIR/nvm.sh"
nvm install "$NODE_MAJOR" >/dev/null
nvm alias default "$NODE_MAJOR" >/dev/null
nvm use default >/dev/null
set -u
ok "Node $(node -v), npm $(npm -v)"

###############################
step "CLI checkout"
###############################
if [[ -d "$CLI_DIR/.git" ]]; then
    ok "CLI checkout already there"
else
    # Cloned the same way as the GUI: over SSH when the GUI came over SSH, so
    # pushing works the same in both.
    [[ "$(git -C "$GUI_DIR" remote get-url origin 2>/dev/null)" == git@* ]] \
        && CLI_REPO_URL="git@github.com:CaneBayComputers/zeltro-cli.git"
    git clone "$CLI_REPO_URL" "$CLI_DIR"
fi
ok "GUI checkout: $GUI_DIR (branch $(git -C "$GUI_DIR" branch --show-current))"

###############################
step "Zeltro CLI (its own installer, from the checkout)"
###############################
# The CLI's installer sees it is run from a checkout and links that checkout in
# as /usr/local/share/zeltro-cli and /usr/local/bin/zeltro, then installs Docker
# and the GitHub CLI. Edits in the checkout are live at once.
bash "$CLI_DIR/install-ubuntu.sh"

###############################
step "Zeltro GUI: dependencies and build"
###############################
cd "$GUI_DIR"
# The test harness drives Electron itself, so Playwright's browsers are skipped.
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund
npm run build-ts
# node-pty is native and has to match Electron's ABI, not Node's; without it
# the app's terminals don't open.
npx --yes @electron/rebuild -f -w node-pty || warn "node-pty was not rebuilt for Electron: the app's terminals won't open until it is."
ok "GUI built"

# Ubuntu 23.10+ blocks unprivileged user namespaces through AppArmor, and
# Electron's sandbox needs them, so a source-run Electron exits at start. Linux
# Mint turns the restriction off; on Ubuntu, a profile for this checkout's
# Electron lets it through without loosening anything else. Its path survives
# npm reinstalls, unlike a setuid chrome-sandbox.
if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == 1 && -d /etc/apparmor.d ]]; then
    ELECTRON_BIN="$GUI_DIR/node_modules/electron/dist/electron"
    sudo tee /etc/apparmor.d/zeltro-gui-dev-electron >/dev/null << PROFILE
abi <abi/4.0>,
include <tunables/global>

profile zeltro-gui-dev-electron "$ELECTRON_BIN" flags=(unconfined) {
  userns,
  include if exists <local/zeltro-gui-dev-electron>
}
PROFILE
    sudo apparmor_parser -r /etc/apparmor.d/zeltro-gui-dev-electron
    ok "AppArmor allows this checkout's Electron its sandbox"
fi

###############################
step "Launcher"
###############################
# The menu entry runs the checkout's launcher script directly, as on the
# workstation: no `zeltro-gui` command, which reads like the packaged app's.
# One left by the old source installer, or an earlier run of this, goes.
LAUNCHER="$GUI_DIR/scripts/zeltro-gui-dev.sh"
chmod +x "$LAUNCHER"
[[ -L /usr/local/bin/zeltro-gui ]] && sudo rm -f /usr/local/bin/zeltro-gui
# A menu entry left by the old source installer would show a second "Zeltro".
# One that belongs to an installed package is left alone.
if [[ -f /usr/share/applications/zeltro-gui.desktop ]] && ! dpkg -S /usr/share/applications/zeltro-gui.desktop >/dev/null 2>&1; then
    sudo rm -f /usr/share/applications/zeltro-gui.desktop
fi
[[ -L /usr/local/share/zeltro-gui ]] && sudo rm -f /usr/local/share/zeltro-gui
mkdir -p "$HOME/.local/share/applications"
cat > "$HOME/.local/share/applications/zeltro-gui-dev.desktop" << DESKTOP
[Desktop Entry]
Type=Application
Name=Zeltro
GenericName=PHP Development Platform
Comment=Run Zeltro from the source checkout, rebuilding TypeScript first
Exec=$LAUNCHER
Icon=$GUI_DIR/packaging/debian-package/usr/share/icons/hicolor/256x256/apps/zeltro-gui.png
Terminal=false
Categories=Development;IDE;
StartupNotify=true
StartupWMClass=zeltro-gui
Keywords=zeltro;php;docker;development;
DESKTOP
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
ok "\"Zeltro\" is in the app menu, running $LAUNCHER"

echo
echo -e "${GREEN}Done.${NC}"
echo -e "${CYAN}Next:${NC}"
echo -e "  1. Log out and back in (or reboot) so the docker group applies."
echo -e "  2. ${BLUE}zeltro configure${NC} if this machine hasn't been configured yet."
echo -e "  3. Start ${BLUE}Zeltro${NC} from the app menu. Every start rebuilds the TypeScript, so edits show up on the next launch."
echo -e "  Tests: ${BLUE}cd $GUI_DIR && DISPLAY=:97 npm run test:e2e${NC} (start ${BLUE}Xvfb :97 &${NC} first)."
