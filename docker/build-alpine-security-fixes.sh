#!/bin/sh
# Build security-fixed Alpine packages for this image architecture.
# Alpine 3.22 publishes some fixes on x86_64 before aarch64. Build the same
# fixed versions from Alpine's aports recipes and install them into the runtime
# image. Remove this script and its Dockerfile stages once Alpine publishes
# busybox 1.37.0-r24 and sqlite-libs 3.49.2-r2 for all supported architectures.
set -eu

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

# The pinned BusyBox APKBUILD enables its test suite. Skip the tests so the
# aarch64 build does not run them under QEMU, and fail if this edit does not
# apply to the pinned file.
sed -i 's/^options="suid net"/options="!check suid net"/' main/busybox/APKBUILD
grep -q '^options="!check ' main/busybox/APKBUILD || {
  echo "error: could not disable the busybox check suite" >&2
  exit 1
}

export PACKAGER="NanoMail build <build@nanomail.invalid>"
(
  cd main/busybox
  abuild
)
(
  cd main/sqlite
  abuild
)

for pkg in \
  busybox-1.37.0-r24.apk \
  busybox-binsh-1.37.0-r24.apk \
  ssl_client-1.37.0-r24.apk \
  sqlite-libs-3.49.2-r2.apk
do
  src=$(find /home/builder/packages/main -type f -name "$pkg" -print -quit)
  if [ -z "$src" ]; then
    echo "error: built package $pkg was not found" >&2
    exit 1
  fi
  cp "$src" "$out_dir/"
done
