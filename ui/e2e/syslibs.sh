#!/bin/sh
# Chromium needs NSS (libnss3, libnspr4). Without root (no `playwright install-deps`), fetch the
# distro's packages and unpack them under node_modules/.syslibs; `npm run e2e` puts them on
# LD_LIBRARY_PATH. Debian/Ubuntu only; does nothing when the system already has them.
set -eu
ldconfig -p | grep -q libnss3.so && ldconfig -p | grep -q libnspr4.so && exit 0
d=node_modules/.syslibs
mkdir -p "$d/deb"
(cd "$d/deb" && apt-get download libnss3 libnspr4)
for f in "$d"/deb/*.deb; do dpkg-deb -x "$f" "$d/root"; done
