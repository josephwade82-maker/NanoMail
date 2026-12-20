#!/usr/bin/env bash
# Remove old GHCR package versions that have only CI commit tags.
# Keep release tags, latest, and the newest package versions.
set -euo pipefail

if [ -z "${GH_TOKEN:-}" ]; then
  echo "::error::GH_TOKEN is required." >&2
  exit 1
fi

repo="${GITHUB_REPOSITORY:-}"
if [ -z "$repo" ]; then
  echo "::error::GITHUB_REPOSITORY is required." >&2
  exit 1
fi

owner="${GHCR_OWNER:-${repo%%/*}}"
package="${GHCR_PACKAGE:-${repo#*/}}"
package="${package,,}"
keep_newest="${GHCR_KEEP_NEWEST:-10}"
dry_run="${GHCR_DRY_RUN:-false}"

case "$keep_newest" in
  ''|*[!0-9]*)
    echo "::error::GHCR_KEEP_NEWEST must be a positive integer." >&2
    exit 1
    ;;
esac
if [ "$keep_newest" -lt 1 ]; then
  echo "::error::GHCR_KEEP_NEWEST must be a positive integer." >&2
  exit 1
fi

owner_type=$(gh api "users/$owner" --jq .type)
case "$owner_type" in
  Organization) api_root="orgs/$owner" ;;
  User) api_root="users/$owner" ;;
  *)
    echo "::error::Could not find package owner $owner (type: ${owner_type:-unknown})." >&2
    exit 1
    ;;
esac

versions='[]'
page=1
while :; do
  batch=$(gh api "$api_root/packages/container/$package/versions?per_page=100&page=$page")
  count=$(printf '%s' "$batch" | jq 'length')
  if [ "$count" -eq 0 ]; then
    break
  fi
  versions=$(jq -n --argjson all "$versions" --argjson page "$batch" '$all + $page')
  if [ "$count" -lt 100 ]; then
    break
  fi
  page=$((page + 1))
done

total_count=$(printf '%s' "$versions" | jq 'length')
if [ "$total_count" -eq 0 ]; then
  echo "No package versions found for $owner/$package."
  exit 0
fi

versions_sorted=$(printf '%s' "$versions" | jq 'sort_by([(.created_at // ""), .id]) | reverse')
keep_ids=$(printf '%s' "$versions_sorted" | jq --argjson count "$keep_newest" '[.[:$count][].id]')
candidates=$(printf '%s' "$versions_sorted" | jq -c --argjson keep_ids "$keep_ids" '
  def tags: ((.metadata.container.tags // []) + (.metadata.docker.tag // [])) | unique;
  [
    .[]
    | select(.id as $id | ($keep_ids | index($id)) == null)
    | select((tags | map(select(test("^[0-9a-f]{40}$") | not))) | length == 0)
  ]
')
delete_count=$(printf '%s' "$candidates" | jq 'length')

echo "Found $total_count package version(s) for $owner/$package."
echo "Keeping the newest $keep_newest version(s) and all versions with release or latest tags."
echo "$delete_count old commit-only version(s) selected for cleanup."
if [ "$dry_run" = "true" ]; then
  echo "Dry run enabled. No package versions will be deleted."
fi

while IFS= read -r version; do
  [ -n "$version" ] || continue
  id=$(printf '%s' "$version" | jq -r '.id')
  version_tags=$(printf '%s' "$version" | jq -r '((.metadata.container.tags // []) + (.metadata.docker.tag // [])) | unique | join(", ")')
  if [ "$dry_run" = "true" ]; then
    echo "Would delete package version $id (tags: ${version_tags:-none})."
  else
    gh api --method DELETE "$api_root/packages/container/$package/versions/$id"
    echo "Deleted package version $id (tags: ${version_tags:-none})."
  fi
done < <(printf '%s' "$candidates" | jq -c '.[]')
