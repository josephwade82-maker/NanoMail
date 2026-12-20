#!/usr/bin/env bash
# Push a tested multi-architecture OCI archive and verify digest preservation.
set -euo pipefail

usage() {
  echo "Usage: $0 <oci-archive> <target-image> <tag> [tag...]" >&2
}

if [ "$#" -lt 3 ]; then
  usage
  exit 2
fi

archive=$1
image=$2
shift 2
tags=("$@")

authfile="${PUBLISH_AUTHFILE:-${DOCKER_CONFIG:-$HOME/.docker}/config.json}"
auth_args=()
if [ -f "$authfile" ]; then
  auth_args=(--authfile "$authfile")
fi

copy_tls=(--dest-tls-verify=true)
inspect_tls=(--tls-verify=true)
if [ "${PUBLISH_TLS_VERIFY:-true}" = "false" ]; then
  copy_tls=(--dest-tls-verify=false)
  inspect_tls=(--tls-verify=false)
fi

oci_platform_digest() {
  local arch=$1
  local manifest_json digest next
  manifest_json=$(tar -xOf "$archive" index.json)
  for _ in 1 2 3; do
    digest=$(printf '%s' "$manifest_json" | jq -r --arg arch "$arch" \
      '[.manifests[]? | select(.platform.os == "linux" and .platform.architecture == $arch) | .digest] | if length == 1 then .[0] else empty end')
    if [ -n "$digest" ]; then
      printf '%s\n' "$digest"
      return 0
    fi
    next=$(printf '%s' "$manifest_json" | jq -r '.manifests[0].digest // empty')
    if [ -z "$next" ]; then
      break
    fi
    manifest_json=$(tar -xOf "$archive" "blobs/sha256/${next#sha256:}")
  done
  echo "::error::Could not find the linux/$arch manifest digest in $archive." >&2
  return 1
}

built_amd64=$(oci_platform_digest amd64)
built_arm64=$(oci_platform_digest arm64)

digest=""
for tag_name in "${tags[@]}"; do
  tag="$image:$tag_name"
  digestfile=$(mktemp)
  skopeo copy --all --preserve-digests "${copy_tls[@]}" "${auth_args[@]}" --digestfile "$digestfile" \
    "oci-archive:$archive" "docker://$tag"
  push_digest=$(cat "$digestfile")
  rm -f -- "$digestfile"
  if [ -z "$push_digest" ]; then
    echo "::error::Could not read the registry digest for $tag." >&2
    exit 1
  fi
  index_json=$(skopeo inspect --raw "${inspect_tls[@]}" "${auth_args[@]}" "docker://$tag")
  published_amd64=$(printf '%s' "$index_json" | jq -r '[.manifests[]? | select(.platform.os == "linux" and .platform.architecture == "amd64") | .digest] | if length == 1 then .[0] else empty end')
  published_arm64=$(printf '%s' "$index_json" | jq -r '[.manifests[]? | select(.platform.os == "linux" and .platform.architecture == "arm64") | .digest] | if length == 1 then .[0] else empty end')
  if [ "$published_amd64" != "$built_amd64" ] || [ "$published_arm64" != "$built_arm64" ]; then
    echo "::error::Published platform digests for $tag do not match the tested build." >&2
    exit 1
  fi
  if [ -z "$digest" ]; then
    digest="$push_digest"
  elif [ "$digest" != "$push_digest" ]; then
    echo "::error::The registry digest for $tag differs from the first pushed tag." >&2
    exit 1
  fi
  echo "Published $tag as $digest with linux/amd64 and linux/arm64"
done

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### ${PUBLISH_SUMMARY_TITLE:-Published image}"
    echo
    echo "- Image: \`$image\`"
    echo "- Digest: \`$image@$digest\`"
    echo "- Platforms: \`linux/amd64\` (\`$built_amd64\`), \`linux/arm64\` (\`$built_arm64\`)"
    if [ -n "${GITHUB_SHA:-}" ]; then
      echo "- Commit: \`$GITHUB_SHA\`"
    fi
  } >> "$GITHUB_STEP_SUMMARY"
fi
