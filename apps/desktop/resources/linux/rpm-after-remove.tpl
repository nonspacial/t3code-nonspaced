#!/bin/bash
# electron-builder's after-remove, for rpm. An upgrade runs the old package's %postun after the new
# one's %post, with $1 counting the versions left, so only a full erase may drop the link. rpm also
# keeps directories no package owns, which fpm does not list.
[ "$1" = 0 ] || exit 0

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  if apparmor_status --enabled > /dev/null 2>&1 && hash apparmor_parser 2>/dev/null; then
    apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi

if [ -d '/opt/${sanitizedProductName}' ]; then
  find '/opt/${sanitizedProductName}' -depth -type d -empty -delete
fi
