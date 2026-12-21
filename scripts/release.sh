#!/usr/bin/env bash
# CalVer release helpers for .github/workflows/release.yml; see docs/releasing.md.
set -euo pipefail

cd "$(dirname "$0")/.."

changelog=CHANGELOG.md
tag_re='^v[0-9]{4}\.(1[0-2]|[1-9])\.(0|[1-9][0-9]*)$'

usage() {
  cat >&2 <<'EOF'
usage: scripts/release.sh <command>
  next-version        print the next vYYYY.M.N tag for the current UTC month
  notes <version>     print unreleased notes as they would appear under <version>
  changelog <version> prepend <version> to CHANGELOG.md; prints "updated" or "empty"
  pending             print the newest CHANGELOG.md version if it has no tag yet
  released-notes      print the body of the newest CHANGELOG.md section
EOF
  exit 2
}

next_version() {
  local prefix last
  prefix="v$(date -u +%Y).$(date -u +%-m)."
  last=$(git tag --list "${prefix}*" | grep -E "$tag_re" | sed "s/^${prefix//./\\.}//" | sort -n | tail -n 1 || true)
  echo "${prefix}$((${last:--1} + 1))"
}

check_version() {
  [[ $1 =~ $tag_re ]] || { echo "not a vYYYY.M.N version: $1" >&2; exit 2; }
}

notes() {
  check_version "$1"
  git-cliff --config cliff.toml --unreleased --tag "$1" --strip all
}

newest_version() {
  [ -f "$changelog" ] || return 0
  sed -n 's/^## \(v[0-9.]*\)[[:space:]]*$/\1/p' "$changelog" | head -n 1
}

case "${1:-}" in
  next-version)
    next_version
    ;;
  notes)
    [ $# -eq 2 ] || usage
    notes "$2"
    ;;
  changelog)
    [ $# -eq 2 ] || usage
    section=$(notes "$2")
    if ! grep -q '^- ' <<<"$section"; then
      echo empty
      exit 0
    fi
    previous=""
    [ -f "$changelog" ] && previous=$(sed -n '/^## v/,$p' "$changelog")
    {
      cat <<'EOF'
# Changelog

Schematic uses calendar versions (`vYYYY.M.N`). See [releasing](docs/releasing.md).

EOF
      printf '%s\n' "$section"
      [ -n "$previous" ] && printf '\n%s\n' "$previous"
    } >"$changelog.tmp"
    mv "$changelog.tmp" "$changelog"
    echo updated
    ;;
  pending)
    version=$(newest_version)
    if [ -n "$version" ]; then
      check_version "$version"
      git rev-parse -q --verify "refs/tags/$version" >/dev/null || echo "$version"
    fi
    ;;
  released-notes)
    awk '/^## v/ { if (seen) exit; seen = 1; next } seen' "$changelog" | sed '/./,$!d'
    ;;
  *)
    usage
    ;;
esac
