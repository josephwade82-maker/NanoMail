#!/bin/sh
# Build security-fixed Alpine packages for this image architecture.
# Alpine 3.22 publishes some fixes on x86_64 before aarch64. Build the
# requested fixed package groups from Alpine's aports recipes and install them
# into the runtime image. Remove this script and its Dockerfile stages once
# Alpine publishes busybox 1.37.0-r24 and sqlite-libs 3.49.2-r2 for all
# supported architectures.
# Usage: build-alpine-security-fixes.sh [busybox] [sqlite]
set -eu

need_busybox=0
need_sqlite=0
if [ "$#" -eq 0 ]; then
  echo "error: pass at least one package group: busybox or sqlite" >&2
  exit 1
fi
for group in "$@"; do
  case "$group" in
    busybox) need_busybox=1 ;;
    sqlite) need_sqlite=1 ;;
    *)
      echo "error: unknown package group: $group" >&2
      exit 1
      ;;
  esac
done

aports_dir=${APORTS_DIR:-/home/builder/aports}
aports_commit=${APORTS_COMMIT:?set APORTS_COMMIT to the pinned aports commit}
out_dir=${OUT_DIR:-/out}

git init -q "$aports_dir"
cd "$aports_dir"
git remote add origin https://github.com/alpinelinux/aports.git
git sparse-checkout init --cone
git sparse-checkout set main/busybox main/sqlite
git fetch -q --depth=1 --filter=blob:none origin "$aports_commit"
git checkout -q --detach FETCH_HEAD

export PACKAGER="NanoMail build <build@nanomail.invalid>"

if [ "$need_busybox" -eq 1 ]; then
  # The pinned BusyBox APKBUILD enables its test suite. Skip the tests so the
  # aarch64 build does not run them under QEMU, and fail if this edit does not
  # apply to the pinned file.
  sed -i 's/^options="suid net"/options="!check suid net"/' main/busybox/APKBUILD
  grep -q '^options="!check ' main/busybox/APKBUILD || {
    echo "error: could not disable the busybox check suite" >&2
    exit 1
  }
  (
    cd main/busybox
    abuild
  )
fi

if [ "$need_sqlite" -eq 1 ]; then
  (
    cd main/sqlite
    abuild
  )
fi

copy_pkg() {
  pkg=$1
  src=$(find /home/builder/packages/main -type f -name "$pkg" -print -quit)
  if [ -z "$src" ]; then
    echo "error: built package $pkg was not found" >&2
    exit 1
  fi
  cp "$src" "$out_dir/"
}

if [ "$need_busybox" -eq 1 ]; then
  copy_pkg busybox-1.37.0-r24.apk
  copy_pkg busybox-binsh-1.37.0-r24.apk
  copy_pkg ssl_client-1.37.0-r24.apk
fi
if [ "$need_sqlite" -eq 1 ]; then
  copy_pkg sqlite-libs-3.49.2-r2.apk
fi
