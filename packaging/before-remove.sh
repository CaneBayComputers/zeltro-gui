#!/bin/bash
# Runs before the .deb / .rpm package is removed: a deb's prerm, an rpm's %preun.
#
# fpm reads this file itself (package.json "fpm": --before-remove), so unlike
# after-install.sh and after-remove.sh it is not run through electron-builder's
# macros; the names are written out.
#
# The /usr/bin command goes here, while the app it points at is still there.
# electron-builder's default did it after removal and named the link instead of
# the app, so update-alternatives warned that the alternative didn't exist and
# left /etc/alternatives/zeltro-gui dangling.
#
# Only on removal. A deb's prerm gets "remove" ("upgrade" on an upgrade); an
# rpm's %preun gets 0 (1 on an upgrade).
case "$1" in
    remove|0) ;;
    *) exit 0 ;;
esac

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove zeltro-gui /opt/Zeltro/zeltro-gui >/dev/null 2>&1 || true
fi
# Without update-alternatives, or a plain link left by an older package.
if [ -L /usr/bin/zeltro-gui ] && [ ! -e /usr/bin/zeltro-gui ] || [ "$(readlink /usr/bin/zeltro-gui 2>/dev/null)" = /opt/Zeltro/zeltro-gui ]; then
    rm -f /usr/bin/zeltro-gui
fi
exit 0
