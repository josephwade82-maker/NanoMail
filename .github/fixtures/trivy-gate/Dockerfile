# Negative-control image for the strict Trivy scan gate test. It reports old
# BusyBox package versions so the strict ARM64 scan must fail.
FROM scratch
COPY os-release /etc/os-release
COPY alpine-release /etc/alpine-release
COPY installed /lib/apk/db/installed
