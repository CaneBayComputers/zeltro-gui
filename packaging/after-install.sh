#!/bin/bash
# Runs after the .deb / .rpm / .pacman package is installed or upgraded.
#
# electron-builder REPLACES its own after-install with this file, and expands
# every dollar-brace-word in it as one of its macros (failing on any it does not
# know), so plain shell variables here are written $NAME, never with braces.
#
# 1. What electron-builder's own script does. Up to 1.0.0-beta.5 this file
#    left it out, so chrome-sandbox was never setuid (Electron refuses to start
#    on current Ubuntu without it) and /usr/bin had no command.
# 2. The Zeltro package repository (deb and rpm), so the app is updated with
#    the system's own updates. Added only when missing, never overwritten.
# 3. Zeltro CLI, if it is missing.

# --- 1. electron-builder's defaults --------------------------------------------
if type update-alternatives >/dev/null 2>&1; then
    if [ -L '/usr/bin/${executable}' ] && [ -e '/usr/bin/${executable}' ] \
       && [ "$(readlink '/usr/bin/${executable}')" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 \
        || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi
# Everything under the app folder belongs to root. Arch packages up to
# 1.0.0-beta.7 were built with the CI user's uid (1001), and pacman keeps an
# existing directory's owner on upgrade, so this repairs those machines.
chown -R root:root '/opt/${sanitizedProductName}' 2>/dev/null || true
chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
if hash update-mime-database 2>/dev/null; then update-mime-database /usr/share/mime || true; fi
if hash update-desktop-database 2>/dev/null; then update-desktop-database /usr/share/applications || true; fi

# --- 2. The package repository ---------------------------------------------------
# Which package this is, from how the package manager called us: a deb's
# postinst gets "configure", an rpm's %post gets 1 (install) or 2 (upgrade).
# pacman's is left alone: editing pacman.conf from a package is not done; the
# installer at zeltro.ai sets the Arch repo up instead.
# The repositories moved from packages.zeltro.build to packages.zeltro.ai. The
# old name still works, but existing repo lines are moved to the new one.
for f in /etc/apt/sources.list.d/zeltro.list /etc/yum.repos.d/zeltro.repo; do
    [ -f "$f" ] && sed -i 's|packages\.zeltro\.build|packages.zeltro.ai|g' "$f"
done
ZELTRO_KEY='-----BEGIN PGP PUBLIC KEY BLOCK-----

mQINBGq7MdkBEADCzWp3nxiq1isFntODLbmAfW05mpILlqYw5awZ/lt2seRl2PIY
Yl5zbQadQgGGgRECAgWYmwShwKHOGzaZGnsHnkTmNcoeZyoQFwu1f/dSaBTjmFlk
SEpLcCJcdi7yImEMz0oEPsNdgzuMYeMLQOcTP6vHvhTiIjutQrEQXkf5pH+mZoHf
PqYiG1F+5lhIdCpPPIPmynALIfXKQmt4RrhXoTMQ+aZEHACawVXgoXn5f50Juccj
UqmqHpV369VIneVTcI3EJJBeyqVxj5+72wMYCrLlBhvit8v7xXNGTd0DEUHpOQKH
KOqfWSIIXvELfa/6yNA4L3jG84/Gf+i9aJ4c78qH9dkl79yQIhiwAtpMTdo/H1ca
0/mlZJyLmG1ZCjNHvrTg5r6DpxdtAmoJMtkr1advzNEdbPMqWYuomBdQVuSRw2NR
/QeOPl4SwMZ6qdliMhv5zogF6oj4KzfkVVqJeU5pq44SAImSbvHX7WATZxKTqyMC
/RboG05P8RF+yPeLRL4f1qv2Ypqufs3sU7mqS4uHMpB7oRa2WANVrQQzS1jGKhZW
C358GkRSdUriY2MuKNfHMoLivG7jIKLj7Um/ofErvrw1/GI4m1gu5EaJxiCJFQ8Y
YckUlsl2tPPiGtrHUvx3rGR5XFAeakMVkuH729HSkO9nVDEYbi2mepiDowARAQAB
tCxaZWx0cm8gUGFja2FnZXMgPGNhbmViYXljb21wdXRlcnNAZ21haWwuY29tPokC
UQQTAQoAOxYhBB3qMWS+nwZ52ZEzFQlwtB/6Xp97BQJquzHZAhsDBQsJCAcCAiIC
BhUKCQgLAgQWAgMBAh4HAheAAAoJEAlwtB/6Xp97ZxAQAJ3dWsdyp8QBOZE6rkJ8
BaLi4zIogYtokhxMAmnH4rxUBUXUte/0iH9CBdIKrvXgmj9YLVb9g9PYtPsWkP03
ejgoPiw+2P2xQFSOxPmMHy6Yj9kevTwxY5VOxjSTxxFifiQoIdJN1D/zGDaVNzMi
xIMA4E450e/lfuG1WaysWoQjpITiatfqs/B39rD5tq+edwCOWx0L/MEuVAgCs0fk
WjlN3/Gn+DHOD8WKqmrDxDew0jZZkS/aV3lGZoTv77yvDmyu9/JtQRphwObYUxWq
7JPIduxCPz/rk2xPUYlHJ2Yexxh+L5L8nBXolRl4/YB062kfHZcBFxMF1xih4zF4
shaKipxK0DloUH/UfNvScsy6z76xyEY3hi1UGKhPzmEOVSY+Hu/ZRfxiIEZamuug
pZdyzx7rdSmtkejjwM0ZgvpdoUAiU6CNpgHWaYFC58OFkJ0VfxQpgW/DGcuOSsqg
ZA+wN9tIjE++p2+6BR392jeMV8ppp/QDPT4QvRgrXls9GDzflpLc5Webg4KmJfSu
hUGBNvPo3PDn4VC655osBxcHgkzwY1WaoQg7M3smxBgdtK1HjFfcAVBCRS6HBTrG
1EVX9Hc8LZ1Mt2czydpDqz+2LJGuHXESg+hge4ySDxZOXHap6k/TxsU/oSQsYCl+
08SXh7yjOR15QBm0RN0UyNpE
=gRIH
-----END PGP PUBLIC KEY BLOCK-----'
if [ "$1" = "configure" ] && [ -d /etc/apt/sources.list.d ]; then
    if [ ! -e /etc/apt/sources.list.d/zeltro.list ]; then
        mkdir -p /etc/apt/keyrings
        printf '%s\n' "$ZELTRO_KEY" > /etc/apt/keyrings/zeltro.asc
        echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/zeltro.asc] https://packages.zeltro.ai/apt stable main" \
            > /etc/apt/sources.list.d/zeltro.list
    fi
elif { [ "$1" = "1" ] || [ "$1" = "2" ]; } && [ -d /etc/yum.repos.d ]; then
    if [ ! -e /etc/yum.repos.d/zeltro.repo ]; then
        mkdir -p /etc/pki/rpm-gpg
        printf '%s\n' "$ZELTRO_KEY" > /etc/pki/rpm-gpg/RPM-GPG-KEY-zeltro
        cat > /etc/yum.repos.d/zeltro.repo <<'REPO'
[zeltro]
name=Zeltro
baseurl=https://packages.zeltro.ai/rpm
enabled=1
gpgcheck=1
repo_gpgcheck=1
metadata_expire=6h
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-zeltro
REPO
    fi
fi

# --- 3. Zeltro CLI -----------------------------------------------------------------
# The GUI is a front end for Zeltro CLI and is useless without it, so a package
# install has to do what the shell installers do: put the CLI in place first if
# it is missing.
install_cli() {
CLI_INSTALLERS="https://raw.githubusercontent.com/CaneBayComputers/zeltro-cli/master"

# Do NOT rely on `command -v` alone. Debian policy runs maintainer scripts with
# a PATH that excludes /usr/local/bin — which is exactly where the CLI installs —
# so the probe reports "missing" on a machine that has it, and the package then
# tells the user to install something they already have.
if command -v zeltro >/dev/null 2>&1 \
   || [ -x /usr/local/bin/zeltro ] \
   || [ -x /usr/bin/zeltro ] \
   || [ -x /opt/zeltro-cli/src/zeltro ]; then
    return 0
fi

echo "Zeltro CLI not found — installing it (the GUI requires it)."

# Pick the installer matching this machine rather than guessing from the package
# format: a .deb can be installed on a machine whose package manager is not apt.
if   command -v apt-get >/dev/null 2>&1; then SCRIPT=install-ubuntu.sh
elif command -v dnf     >/dev/null 2>&1; then SCRIPT=install-fedora.sh
elif command -v pacman  >/dev/null 2>&1; then SCRIPT=install-arch.sh
else
    echo "Could not identify the package manager. Install Zeltro CLI manually:"
    echo "  https://github.com/CaneBayComputers/zeltro-cli"
    return 0   # Do not fail the package install over this; the GUI will say so too.
fi

# The CLI installer needs a real user for sudo and $HOME, not root mid-install.
# When the package manager runs us as root, defer instead of installing wrong.
if [ "$(id -u)" = "0" ] && [ -z "${SUDO_USER:-}" ]; then
    echo "Run this once as your normal user to finish setup:"
    echo "  curl -fsSL $CLI_INSTALLERS/$SCRIPT | bash"
    return 0
fi

RUN_AS="${SUDO_USER:-$(id -un)}"
sudo -u "$RUN_AS" bash -c "curl -fsSL '$CLI_INSTALLERS/$SCRIPT' | bash" || {
    echo "Zeltro CLI install did not complete. Run it manually:"
    echo "  curl -fsSL $CLI_INSTALLERS/$SCRIPT | bash"
}
return 0
}
install_cli || true
exit 0
