#!/bin/sh
# Builds t3-wine-fit.exe into native/wine-fit/target/ (or the folder given). Without MinGW the
# build is skipped and T3 Code runs Wine programs without it, as before.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/target}
compiler=${T3CODE_MINGW_CC:-x86_64-w64-mingw32-gcc}
if ! command -v "$compiler" >/dev/null 2>&1; then
  echo "wine-fit: $compiler not found, skipping t3-wine-fit.exe" >&2
  exit 0
fi
mkdir -p "$out"
"$compiler" -std=c11 -O2 -s -static -municode -mwindows -Wall -Wextra -Werror \
  -o "$out/t3-wine-fit.exe" "$here/wine-fit.c"
