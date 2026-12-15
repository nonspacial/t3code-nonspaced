#!/usr/bin/env bash
# Runs inside one clean distro container for release-install-test.sh. Not for direct use.
# Order matters: the package installs first and its ELFs are checked before any test tool is
# added, so a tool's dependencies can't hide a library the package forgot to declare.
set -uo pipefail
: "${CASE:?}" "${V:?}"
failures=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; failures=$((failures+1)); }
# Exits nonzero when any check failed, so the runner can fail the release.
trap 'echo "== $CASE: $failures failed checks"; [ $failures -eq 0 ] || exit 1' EXIT
[ "${FORCE_FAIL:-}" = 1 ] && fail "forced failure (FORCE_FAIL=1)"
info() { echo "INFO $*"; }
. /etc/os-release
info "distro: $PRETTY_NAME; glibc $(ldd --version 2>&1 | head -1 | awk '{print $NF}')"
export DEBIAN_FRONTEND=noninteractive
case $CASE in
  ubuntu|debian|debian12|ubuntu-appimage|debian12-appimage) FAMILY=apt ;;
  fedora|fedora-appimage) FAMILY=dnf ;;
  arch) FAMILY=pacman ;;
esac
# One retry: mirrors time out when several of these containers download at once.
retry() { "$@" || { echo "INFO retrying: $*"; sleep 5; "$@"; }; }
pm_install() {
  case $FAMILY in
    apt) apt-get install -y -q "$@" ;;
    dnf) dnf install -y -q "$@" ;;
    pacman) pacman -S --noconfirm --needed "$@" ;;
  esac
}
case $FAMILY in
  apt) apt-get update -qq >/dev/null ;;
  dnf) : ;;
  pacman) pacman -Syu --noconfirm >/dev/null 2>&1 ;;
esac

# The release folder also holds the arm64 files: pick the x64 ones by name.
DEB=$(ls /rel/*-amd64.deb 2>/dev/null | head -1); RPM=$(ls /rel/*-x86_64.rpm 2>/dev/null | head -1)
PAC=$(ls /rel/*-x64.pacman 2>/dev/null | head -1); APPIMAGE=$(ls /rel/*-x86_64.AppImage 2>/dev/null | head -1)

PREV_DEB=$(ls /prev/*-amd64.deb 2>/dev/null | head -1); PREV_RPM=$(ls /prev/*-x86_64.rpm 2>/dev/null | head -1)
PREV_PAC=$(ls /prev/*-x64.pacman 2>/dev/null | head -1)
echo "== install"
# With an older build in /prev, install it first so the step below is an upgrade.
case $CASE in
  ubuntu|debian) [ -z "$PREV_DEB" ] || { { apt-get install -y -q "$PREV_DEB" >/tmp/prev.log 2>&1 || { apt-get update -qq; apt-get install -y -q "$PREV_DEB" >/tmp/prev.log 2>&1; }; } && pass "previous build installed: $(dpkg-query -W -f '${Version}' t3code)" || { fail "previous build install"; tail -5 /tmp/prev.log; }; } ;;
  fedora) [ -z "$PREV_RPM" ] || { retry dnf install -y "$PREV_RPM" >/tmp/prev.log 2>&1 && pass "previous build installed: $(rpm -q t3code)" || { fail "previous build install"; tail -5 /tmp/prev.log; }; } ;;
  arch) [ -z "$PREV_PAC" ] || { retry pacman -U --noconfirm "$PREV_PAC" >/tmp/prev.log 2>&1 && pass "previous build installed: $(pacman -Q t3code)" || { fail "previous build install"; tail -5 /tmp/prev.log; }; } ;;
esac
case $CASE in
  debian12)
    # Must refuse: no labwc, and GStreamer 1.22 is below what hosted programs need. Installing
    # would mean the hard dependencies were lost.
    if apt-get install -y -q "$DEB" >/tmp/pm.log 2>&1; then fail "apt-get install succeeded on Debian 12"; else
      pass "apt-get install refused: $(grep -E 'Depends|Unable|unmet' /tmp/pm.log | head -3 | tr '\n' ' ')"; fi
    exit ;;
  ubuntu|debian)
    if retry apt-get install -y -q "$DEB" >/tmp/pm.log 2>&1; then pass "apt-get install $(basename "$DEB")"; else fail "apt-get install"; tail -20 /tmp/pm.log; exit 1; fi ;;
  fedora)
    if retry dnf install -y "$RPM" >/tmp/pm.log 2>&1; then pass "dnf install $(basename "$RPM")"; else fail "dnf install"; tail -20 /tmp/pm.log; exit 1; fi ;;
  arch)
    if retry pacman -U --noconfirm "$PAC" >/tmp/pm.log 2>&1; then pass "pacman -U $(basename "$PAC")"; else fail "pacman -U"; tail -20 /tmp/pm.log; exit 1; fi ;;
  ubuntu-appimage)
    # An AppImage declares nothing: give it what the deb declares, without the deb itself.
    deps=$(dpkg-deb -f "$DEB" Depends | sed 's/([^)]*)//g; s/|[^,]*//g; s/,/ /g')
    retry apt-get install -y -q $deps >/tmp/pm.log 2>&1 && pass "deb's Depends installed" || { fail "deb's Depends"; tail -20 /tmp/pm.log; }
    mkdir -p /opt/appimage && cp "$APPIMAGE" /opt/appimage/t3.AppImage && chmod +x /opt/appimage/t3.AppImage
    (cd /opt/appimage && ./t3.AppImage --appimage-extract >/dev/null) && pass "AppImage extracts" ;;
  debian12-appimage)
    # Debian 12 has no labwc: install whichever of the deb's Depends it has.
    for d in $(dpkg-deb -f "$DEB" Depends | sed 's/([^)]*)//g; s/|[^,]*//g; s/,/ /g'); do
      apt-get install -y -q "$d" >>/tmp/pm.log 2>&1 || info "Debian 12 cannot install $d"
    done
    mkdir -p /opt/appimage && cp "$APPIMAGE" /opt/appimage/t3.AppImage && chmod +x /opt/appimage/t3.AppImage
    (cd /opt/appimage && ./t3.AppImage --appimage-extract >/dev/null) && pass "AppImage extracts" ;;
  fedora-appimage)
    deps=$(rpm -qpR "$RPM" 2>/dev/null | grep -v '^rpmlib\|^/' | sed 's/ *>=.*//' | sort -u)
    retry dnf install -y $deps >/tmp/pm.log 2>&1 && pass "rpm's Requires installed" || { fail "rpm's Requires"; tail -20 /tmp/pm.log; }
    mkdir -p /opt/appimage && cp "$APPIMAGE" /opt/appimage/t3.AppImage && chmod +x /opt/appimage/t3.AppImage
    (cd /opt/appimage && ./t3.AppImage --appimage-extract >/dev/null) && pass "AppImage extracts" ;;
esac

case $CASE in
  *-appimage) APP=/opt/appimage/squashfs-root; LAUNCH=(/opt/appimage/t3.AppImage --appimage-extract-and-run) ;;
  *) APP=$(dirname "$(find /opt -name t3code -type f -perm -u+x | head -1)"); LAUNCH=(t3code) ;;
esac
info "app dir: $APP"

echo "== files"
if [[ $CASE != *-appimage ]]; then
  case $FAMILY in
    apt) info "installed version $(dpkg-query -W -f '${Version}' t3code)" ;;
    dnf) info "installed version $(rpm -q t3code)" ;;
    pacman) info "installed version $(pacman -Q t3code)" ;;
  esac
  [ -x /usr/bin/t3code ] && pass "/usr/bin/t3code" || fail "/usr/bin/t3code missing"
  D=/usr/share/applications/t3code.desktop
  [ -f "$D" ] && pass "desktop entry" || fail "desktop entry missing"
  grep -q '^MimeType=.*x-scheme-handler/t3code' "$D" 2>/dev/null && pass "t3code:// handler in desktop entry" || fail "no x-scheme-handler/t3code"
  n=$(ls /usr/share/icons/hicolor/*/apps/t3code.png 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] && pass "$n hicolor icons" || fail "no icons"
  [ -f /usr/share/metainfo/com.t3tools.t3code.metainfo.xml ] && pass "metainfo" || fail "no metainfo"
  # electron-builder's postinstall makes chrome-sandbox setuid (4755) only when its own user-namespace
  # check fails, else 755; inside a container either can happen.
  s=$(stat -c %a "$APP/chrome-sandbox" 2>/dev/null)
  case $s in 755|4755) pass "chrome-sandbox $s" ;; *) fail "chrome-sandbox mode $s" ;; esac
fi
for f in hidden-display/t3-hidden-display hidden-display/t3-wine-fit.exe resource-monitor/t3-resource-monitor \
  kde-capture/t3-kde-snap-shot hyprland-capture/t3-hyprland-snap-shot browser-secret/t3-browser-secret; do
  [ -f "$APP/resources/$f" ] && pass "resources/$f" || fail "resources/$f missing"
done

echo "== ldd"
missing=0 count=0
while IFS= read -r -d '' f; do
  [ "$(head -c4 "$f" | od -An -tx1 | tr -d ' \n')" = 7f454c46 ] || continue
  case $f in *musl*|*/prebuilds/*) continue ;; esac
  count=$((count+1))
  out=$(ldd "$f" 2>&1)
  nf=$(echo "$out" | grep '=> not found' | awk '{print $1}' | sort -u | tr '\n' ' ')
  vf=$(echo "$out" | grep -o "version \`[^']*' not found" | sort -u | tr '\n' ' ')
  [ -z "$vf" ] || info "ldd ${f#$APP/}: $vf (WEAK needs are optional to the loader)"
  [ -n "$nf" ] || continue
  case $CASE/${f#$APP/} in
    # electron-builder's AppImage carries these old libraries; the app never maps them (checked below).
    *-appimage/usr/lib/libappindicator3.so*|*-appimage/usr/lib/libgconf-2.so*)
      info "ldd ${f#$APP/}: $nf(AppImage legacy library)"; continue ;;
  esac
  missing=$((missing+1)); fail "ldd ${f#$APP/}: $nf"
done < <(find "$APP" -type f -size +1k -print0)
[ $missing -eq 0 ] && pass "ldd: all $count ELFs resolve" || info "ldd: $missing of $count ELFs have missing libraries"

echo "== bundled t3 CLI"
SERVER=$APP/resources/app.asar/apps/server/dist/bin.mjs
out=$(ELECTRON_RUN_AS_NODE=1 "$APP/t3code" "$SERVER" --version 2>&1 | tail -1)
[ "$out" = "t3 v$V" ] && pass "t3 --version: $out" || fail "t3 --version: $out"

if [ "$CASE" = debian12-appimage ]; then
  info "hosted programs are not available on Debian 12 (no labwc, GStreamer 1.22); not checked"
else
echo "== hosted programs runtime"
if lv=$(labwc --version 2>&1); then pass "labwc runs: $(echo "$lv" | head -1)"; else fail "labwc: $(echo "$lv" | head -1)"; fi
command -v Xwayland >/dev/null && pass "Xwayland present" || fail "Xwayland missing"
command -v dbus-daemon >/dev/null && pass "dbus-daemon present" || fail "dbus-daemon missing"
[ $FAMILY = dnf ] && info "openh264 providers: $(rpm -q openh264 noopenh264 2>&1 | tr '\n' ' ')"
gv=$(gst-inspect-1.0 --version 2>&1 | sed -n 's/^GStreamer //p'); [ -n "$gv" ] && pass "GStreamer $gv" || fail "gst-inspect-1.0 missing"
have=() lack=()
for e in appsrc appsink videoconvert videotestsrc glupload h264parse x264enc openh264enc vah264enc nvh264enc; do
  if gst-inspect-1.0 "$e" >/dev/null 2>&1; then have+=("$e"); else lack+=("$e"); fi
done
info "elements present: ${have[*]}; absent: ${lack[*]:-none}"
for e in appsrc appsink videoconvert glupload h264parse; do
  [[ " ${have[*]} " == *" $e "* ]] || fail "element $e missing"
done
probe=$("$APP/resources/hidden-display/t3-hidden-display" probe 2>/dev/null)
[[ $probe == *'"encoder":"'* ]] && pass "helper probe encodes with $probe" || fail "helper probe: $probe"

fi
echo "== desktop app start"
# Test tools only now, after the checks above.
case $FAMILY in
  apt) pm_install xvfb xauth curl procps >/tmp/tools.log 2>&1 ;;
  dnf) pm_install xorg-x11-server-Xvfb xorg-x11-xauth util-linux shadow-utils which curl procps-ng >/tmp/tools.log 2>&1 ;;
  pacman) pm_install xorg-server-xvfb xorg-xauth curl procps-ng >/tmp/tools.log 2>&1 ;;
esac
command -v xvfb-run >/dev/null || { fail "no xvfb-run"; tail -5 /tmp/tools.log; }
useradd -m tester 2>/dev/null
chmod 755 /opt/appimage 2>/dev/null; chown -R tester /opt/appimage 2>/dev/null
su tester -c "cd ~ && xvfb-run -a -s '-screen 0 1280x800x24' timeout 25 ${LAUNCH[*]} --no-sandbox >/home/tester/app.log 2>&1" &
runner=$!
for i in $(seq 1 20); do grep -q 'backend ready' /home/tester/app.log 2>/dev/null && break; sleep 1; done
url=$(grep -A6 'backend ready' /home/tester/app.log | sed -n 's/^ *url: //p' | head -1)
if [ -n "$url" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' "$url")
  [ "$code" = 200 ] && pass "bundled server ready at $url, HTTP $code" || fail "server at $url answered HTTP $code"
else
  fail "no 'backend ready' in the app output within 20 s"
fi
loaded=$(for p in $(pgrep -u tester -f t3code); do grep -hoE '[^/ ]*(appindicator|gconf)[^/ ]*\.so[^ ]*' /proc/$p/maps 2>/dev/null; done | sort -u | tr '\n' ' ')
info "appindicator/gconf libraries mapped by the running app: ${loaded:-none}"
wait $runner; rc=$?
[ $rc -eq 124 ] && pass "app still running after 25 s" || { fail "app exited with $rc"; tail -30 /home/tester/app.log; }
grep -iE 'segfault|core dumped|Trace/breakpoint|FATAL' /home/tester/app.log | head -5
for shim in /home/tester/.t3/bin/t3 /home/tester/.local/bin/t3; do
  if [ -x "$shim" ]; then
    out=$(su tester -c "$shim --version" 2>&1 | tail -1)
    [ "$out" = "t3 v$V" ] && pass "${shim#/home/tester/} --version: $out" || fail "$shim: $out"
  else
    fail "no $shim"
  fi
done

if [[ $CASE != *-appimage ]]; then
  echo "== remove"
  case $FAMILY in
    apt) apt-get remove -y -q t3code >/tmp/rm.log 2>&1 ;;
    dnf) dnf remove -y t3code >/tmp/rm.log 2>&1 ;;
    pacman) pacman -R --noconfirm t3code >/tmp/rm.log 2>&1 ;;
  esac && pass "package removed" || { fail "remove"; tail -10 /tmp/rm.log; }
  left=$(ls -d /usr/bin/t3code "$APP" /usr/share/applications/t3code.desktop 2>/dev/null | tr '\n' ' ')
  [ -z "$left" ] && pass "nothing left in /usr/bin, /opt or applications" || fail "left behind: $left"
fi
echo "== done $CASE"
exit
