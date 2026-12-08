#!/usr/bin/env bash
# Vendor TagPilot into apps/TagPilot as one unchanged file.
# Usage: scripts/vendor-tagpilot.sh <full-commit-sha> [repo-url-or-path]
# The repo defaults to $TAGPILOT_REPO_URL, then the upstream repository vavo/TagPilot.
# The commit must be on a branch, a tag or an open pull request head (refs/pull/<n>/head) of that repo.
set -euo pipefail

DEFAULT_REPO="https://github.com/vavo/TagPilot.git"
COMMIT="${1:-}"
REPO="${2:-${TAGPILOT_REPO_URL:-${DEFAULT_REPO}}}"

if [[ ! "${COMMIT}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: $0 <full 40-character commit sha> [repo]" >&2
  echo "A branch name, a tag or a short sha is not accepted." >&2
  exit 2
fi

# A relative local path must work from the temporary repo too.
if [[ -d "${REPO}" ]]; then REPO="$(cd "${REPO}" && pwd)"; fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${ROOT}/apps/TagPilot"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

echo "Fetching ${REPO} at ${COMMIT}..."
git init --quiet "${TMP_DIR}/src"
git -C "${TMP_DIR}/src" remote add origin "${REPO}"
# Fetch named refs only, not the sha itself: GitHub can serve a sha from another repo of the fork network.
git -C "${TMP_DIR}/src" fetch --quiet origin \
  '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*' '+refs/pull/*/head:refs/remotes/pull/*'
if [[ -z "$(git -C "${TMP_DIR}/src" for-each-ref --contains "${COMMIT}" 2>/dev/null)" ]]; then
  echo "Commit ${COMMIT} does not exist in ${REPO}." >&2
  exit 1
fi
git -C "${TMP_DIR}/src" checkout --quiet --detach "${COMMIT}"

SOURCE="${TMP_DIR}/src/tagpilot.html"
if [[ ! -f "${SOURCE}" ]]; then
  echo "Commit ${COMMIT} has no tagpilot.html." >&2
  exit 1
fi

# The recorded repo is the public one unless the caller names another.
RECORD_REPO="${TAGPILOT_RECORD_URL:-${REPO}}"
SHA256="$(sha256sum "${SOURCE}" | cut -d' ' -f1)"

# Build the new folder next to the old one, then swap, so a stop half way never leaves apps/TagPilot empty.
STAGE="$(mktemp -d "${TARGET_DIR}.new.XXXXXX")"
cp "${SOURCE}" "${STAGE}/index.html"
printf '{"host":"lora-pilot","version":1}\n' > "${STAGE}/lora-pilot.json"
printf 'repo=%s\ncommit=%s\nsha256=%s\n' "${RECORD_REPO}" "${COMMIT}" "${SHA256}" > "${STAGE}/UPSTREAM"
chmod 755 "${STAGE}"
if [[ -d "${TARGET_DIR}" ]]; then mv "${TARGET_DIR}" "${STAGE}.old"; fi
mv "${STAGE}" "${TARGET_DIR}"
rm -rf "${STAGE}.old"

echo "TagPilot ${COMMIT} vendored to ${TARGET_DIR}"
