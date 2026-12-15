#!/usr/bin/env bash
# Fork-only (nonspaced releases). Builds one arch's Linux release assets on an Ubuntu 24.04 runner:
# runtime tar.gz, AppImage with its feed, deb, rpm, pacman. Leave it out of any upstream PR.
# Usage: build-linux.sh <version> <out dir>
set -euo pipefail
V=${1:?version} O=${2:?out dir}
: "${T3CODE_DESKTOP_UPDATE_REPOSITORY:?}"
case $(uname -m) in
  x86_64) ARCH=x64 RT=x86_64-unknown-linux-gnu FEED=nightly-linux.yml APP=T3-Code-Nightly-x86_64.AppImage ;;
  aarch64) ARCH=arm64 RT=aarch64-unknown-linux-gnu FEED=nightly-linux-arm64.yml APP=T3-Code-Nightly-arm64.AppImage ;;
  *) echo "unsupported arch $(uname -m)"; exit 1 ;;
esac
mkdir -p "$O"
T=${RUNNER_TEMP:-$PWD/.tmp}/nonspaced-build && rm -rf "$T" && mkdir -p "$T"
node scripts/update-release-package-versions.ts "$V" >/dev/null

echo "::group::server + web"; vp run --filter t3 build; echo "::endgroup::"
echo "::group::executable"; (cd apps/server && node scripts/cli.ts build-exe); echo "::endgroup::"
echo "::group::native helpers"
cargo build --locked --release --target "$RT" --manifest-path native/resource-monitor/Cargo.toml
cargo build --locked --release --target "$RT" --manifest-path native/hidden-display/Cargo.toml
{ "native/hidden-display/target/$RT/release/t3-hidden-display" --usage 2>&1 || true; } | grep -q -- "--display KIND" ||
  { echo "hidden display helper does not know --display"; exit 1; }
mkdir -p "$T/rm/linux-$ARCH"
cp "native/resource-monitor/target/$RT/release/t3-resource-monitor" "$T/rm/linux-$ARCH/"
if [ "$ARCH" = x64 ]; then
  sh native/wine-fit/build.sh
  [ -f native/wine-fit/target/t3-wine-fit.exe ] || { echo "t3-wine-fit.exe was not built"; exit 1; }
fi
echo "::endgroup::"

echo "::group::runtime archive"
mkdir -p "$T/shims"
if [ "$ARCH" = arm64 ]; then
  # The archive script bundles libatomic and asks ldd for it; Node's own build may not list it.
  printf '#!/bin/sh\n/usr/bin/ldd "$@"\necho "\tlibatomic.so.1 => /usr/lib/aarch64-linux-gnu/libatomic.so.1 (0x0000000000000000)"\n' >"$T/shims/ldd"
  chmod +x "$T/shims/ldd"
fi
PATH=$T/shims:$PATH node scripts/build-cli-archive.ts --platform linux --arch "$ARCH" --version "$V" \
  --resource-monitor-dir "$T/rm" --output-dir "$T/archive"
X=$T/archive-x && mkdir -p "$X"
tar -xzf "$T/archive/t3-$V-linux-$ARCH.tar.gz" -C "$X"
TOP=$(ls "$X")
head -2 "$X/$TOP/lib/libatomic.so.1.LICENSE"
# Neutral owners: the archive is a public release asset.
tar -C "$X" --owner=0 --group=0 --numeric-owner -czf "$O/t3-$V-linux-$ARCH.tar.gz" "$TOP"
[ "$("$X/$TOP/t3" --version | tail -1)" = "t3 v$V" ] || { echo "runtime reports the wrong version"; exit 1; }
grep -aq "$T3CODE_DESKTOP_UPDATE_REPOSITORY" "$X/$TOP/t3" || { echo "runtime does not carry $T3CODE_DESKTOP_UPDATE_REPOSITORY"; exit 1; }
grep -rlq relay.t3.codes "$X/$TOP" || { echo "T3 Connect is missing from the runtime"; exit 1; }
echo "::endgroup::"

echo "::group::desktop AppImage, deb, rpm, pacman"
node scripts/build-desktop-artifact.ts --platform linux --target AppImage,deb,rpm,pacman --arch "$ARCH" \
  --build-version "$V" --output-dir "$T/desktop"
for f in "$T"/desktop/*; do case $f in *.AppImage|*.deb|*.rpm|*.pacman|*/nightly-linux*.yml) mv "$f" "$O/";; esac; done
echo "::endgroup::"

# The feed must name this version, the AppImage beside it and the fork's nightly prerelease feed.
grep -q "^version: $V\$" "$O/$FEED" || { echo "$FEED names another version"; exit 1; }
grep -q "^ *- url: $APP\$" "$O/$FEED" || { echo "$FEED does not point at $APP"; exit 1; }
(cd "$T" && "$O/$APP" --appimage-extract resources/app-update.yml >/dev/null)
for want in 'provider: github' "owner: ${T3CODE_DESKTOP_UPDATE_REPOSITORY%/*}" "repo: ${T3CODE_DESKTOP_UPDATE_REPOSITORY#*/}" \
  'releaseType: prerelease' 'channel: nightly'; do
  grep -qx "$want" "$T/squashfs-root/resources/app-update.yml" ||
    { echo "app-update.yml lacks '$want'"; cat "$T/squashfs-root/resources/app-update.yml"; exit 1; }
done
git checkout -q -- .
ls -la "$O"
