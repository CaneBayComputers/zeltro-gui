#!/usr/bin/env bash
# Stands in for wsl.exe in the suite (ZELTRO_WSL_EXE), so the WSL host is driven
# end to end without Windows: the "distro" is this machine, and the command runs
# as whoever runs the suite. Only what the app actually passes is understood.
#
# `-l` answers in UTF-16LE, as the real wsl.exe does, so decoding is exercised
# rather than assumed.
while [ $# -gt 0 ]; do
  case "$1" in
    -d|--distribution|-u|--user|--cd) shift 2 ;;
    -e|--exec) shift; break ;;
    -l|--list) printf 'Ubuntu-24.04\r\nTestDistro\r\n' | iconv -f UTF-8 -t UTF-16LE; exit 0 ;;
    --terminate|--version|--set-default-version) exit 0 ;;
    *) echo "fake-wsl: unexpected argument: $1" >&2; exit 2 ;;
  esac
done
cd ~ && exec "$@"
