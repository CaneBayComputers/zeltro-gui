#!/bin/bash
# Runs after the .deb / .rpm package is removed: a deb's postrm, an rpm's %postun.
#
# electron-builder REPLACES its own after-remove with this file and expands every
# dollar-brace-word in it as one of its macros, so plain shell variables here are
# written $NAME, never with braces. Its default (removing the /usr/bin command)
# moved to before-remove.sh, which runs while the app is still there.
#
# The Zeltro package repository that after-install.sh added goes on a purge (a
# deb's postrm gets "purge") or an erase (an rpm's %postun gets 0), never on an
# upgrade or a plain remove. A repository file goes only while it still points
# at Zeltro's packages, so one the person repointed is left alone.
case "$1" in
    purge)
        if grep -qs 'packages\.zeltro\.' /etc/apt/sources.list.d/zeltro.list; then
            rm -f /etc/apt/sources.list.d/zeltro.list
        fi
        rm -f /etc/apt/keyrings/zeltro.asc
        ;;
    0)
        if grep -qs 'packages\.zeltro\.' /etc/yum.repos.d/zeltro.repo; then
            rm -f /etc/yum.repos.d/zeltro.repo
        fi
        rm -f /etc/pki/rpm-gpg/RPM-GPG-KEY-zeltro
        ;;
esac
exit 0
