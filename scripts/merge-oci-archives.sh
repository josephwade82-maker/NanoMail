#!/bin/sh
# Merge single-platform OCI archives into one multi-architecture OCI archive.
# Usage: merge-oci-archives.sh <output-archive> <input-archive> [input-archive...]
#
# The input blobs are copied unchanged, so each platform manifest digest stays
# the same as in the input archive. The merged archive must contain exactly one
# linux/amd64 and one linux/arm64 image manifest.
set -eu

if [ "$#" -lt 3 ]; then
  echo "usage: $0 <output-archive> <input-archive> [input-archive...]" >&2
  exit 2
fi

output=$1
shift

work=$(mktemp -d)
temp_output=
cleanup() {
  rm -rf -- "$work"
  if [ -n "$temp_output" ]; then
    rm -f -- "$temp_output"
  fi
}
trap cleanup EXIT

layout="$work/layout"
blobs="$layout/blobs/sha256"
descriptors="$work/descriptors"
mkdir -p "$blobs" "$descriptors"

descriptor_count=0
layout_set=false
archive_number=0

for archive in "$@"; do
  archive_number=$((archive_number + 1))
  input_dir="$work/input-$archive_number"
  mkdir -p "$input_dir"
  if ! tar -xf "$archive" -C "$input_dir" 2>/dev/null; then
    echo "error: cannot extract OCI archive $archive" >&2
    exit 1
  fi
  # Buildx archives can contain read-only files and directories.
  chmod -R u+w "$input_dir"
  if [ ! -f "$input_dir/oci-layout" ] || [ ! -f "$input_dir/index.json" ] || [ ! -d "$input_dir/blobs/sha256" ]; then
    echo "error: $archive is not an OCI image archive" >&2
    exit 1
  fi
  if ! jq -e '.imageLayoutVersion == "1.0.0"' "$input_dir/oci-layout" >/dev/null 2>&1; then
    echo "error: $archive has an invalid oci-layout file" >&2
    exit 1
  fi
  if [ "$layout_set" = false ]; then
    cp "$input_dir/oci-layout" "$layout/oci-layout"
    layout_set=true
  fi
  for blob_file in "$input_dir"/blobs/sha256/*; do
    if [ -e "$blob_file" ]; then
      cp -f -- "$blob_file" "$blobs/"
    fi
  done

  index_list="$work/indexes-$archive_number.txt"
  cp "$input_dir/index.json" "$work/index-$archive_number-0.json"
  echo "$work/index-$archive_number-0.json" > "$index_list"
  index_number=0
  index_total=1
  while [ "$index_number" -lt "$index_total" ]; do
    index_file=$(sed -n "$((index_number + 1))p" "$index_list")
    if ! jq -e '.manifests | type == "array"' "$index_file" >/dev/null 2>&1; then
      echo "error: $archive has an invalid OCI index" >&2
      exit 1
    fi
    entry_count=$(jq '.manifests | length' "$index_file")
    entry_i=0
    while [ "$entry_i" -lt "$entry_count" ]; do
      descriptor=$(jq -c --argjson i "$entry_i" '.manifests[$i]' "$index_file")
      media_type=$(printf '%s' "$descriptor" | jq -r '.mediaType // empty')
      digest=$(printf '%s' "$descriptor" | jq -r '.digest // empty')
      case "$digest" in
        sha256:*) ;;
        *)
          echo "error: $archive has an OCI index entry without a sha256 digest" >&2
          exit 1
          ;;
      esac
      blob="$blobs/${digest#sha256:}"
      if [ ! -f "$blob" ]; then
        echo "error: $archive is missing OCI blob $digest" >&2
        exit 1
      fi
      case "$media_type" in
        application/vnd.oci.image.index.v1+json|application/vnd.docker.distribution.manifest.list.v2+json)
          if [ "$index_total" -ge 16 ]; then
            echo "error: $archive has too many nested OCI indexes" >&2
            exit 1
          fi
          index_total=$((index_total + 1))
          cp "$blob" "$work/index-$archive_number-$((index_total - 1)).json"
          echo "$work/index-$archive_number-$((index_total - 1)).json" >> "$index_list"
          ;;
        *)
          os=$(printf '%s' "$descriptor" | jq -r '.platform.os // empty')
          arch=$(printf '%s' "$descriptor" | jq -r '.platform.architecture // empty')
          if [ -z "$os" ] || [ -z "$arch" ]; then
            echo "error: $archive has an OCI image manifest without platform metadata" >&2
            exit 1
          fi
          descriptor_count=$((descriptor_count + 1))
          printf '%s\n' "$descriptor" > "$descriptors/$(printf '%04d' "$descriptor_count").json"
          ;;
      esac
      entry_i=$((entry_i + 1))
    done
    index_number=$((index_number + 1))
  done
done

if [ "$layout_set" != true ] || [ "$descriptor_count" -eq 0 ]; then
  echo "error: no OCI image manifests found" >&2
  exit 1
fi

merged_index="$work/merged-index.json"
jq -s '{
  schemaVersion: 2,
  mediaType: "application/vnd.oci.image.index.v1+json",
  manifests: sort_by([.platform.os, .platform.architecture])
}' "$descriptors"/*.json > "$merged_index"

manifest_count=$(jq '.manifests | length' "$merged_index")
amd64_count=$(jq '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == "amd64")] | length' "$merged_index")
arm64_count=$(jq '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == "arm64")] | length' "$merged_index")
if [ "$manifest_count" -ne 2 ] || [ "$amd64_count" -ne 1 ] || [ "$arm64_count" -ne 1 ]; then
  echo "error: expected exactly one linux/amd64 and one linux/arm64 image manifest, found: $(jq -c '[.manifests[].platform | "\(.os)/\(.architecture)"]' "$merged_index")" >&2
  exit 1
fi
for digest in $(jq -r '.manifests[].digest' "$merged_index"); do
  if [ ! -f "$blobs/${digest#sha256:}" ]; then
    echo "error: merged OCI archive is missing blob $digest" >&2
    exit 1
  fi
done

# Store the multi-platform index as a nested image so skopeo can load one
# platform with --override-arch and copy all platforms with --all.
merged_index_hex=$(sha256sum "$merged_index" | awk '{ print $1 }')
merged_index_size=$(wc -c < "$merged_index" | tr -d ' ')
cp "$merged_index" "$blobs/$merged_index_hex"
printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"sha256:%s","size":%s}]}\n' \
  "$merged_index_hex" "$merged_index_size" > "$layout/index.json"

mkdir -p -- "$(dirname -- "$output")"
temp_output="$output.tmp.$$"
tar -cf "$temp_output" -C "$layout" oci-layout index.json blobs
mv -- "$temp_output" "$output"
temp_output=
echo "Merged linux/amd64 and linux/arm64 OCI archive: $output"
