#!/usr/bin/env bash
# Usage: release-prepare.sh <dry|push> <force_rebuild: true|false>
# Run from a full-history checkout with all tags (fetch-depth: 0), used by .github/workflows/release.yml.
# Works out the next release version (v0.0.N), bumps the root package.json in a commit and a tag, and decides
# which images changed since the previous release. `dry` leaves everything local; `push` also pushes the commit
# to main and the tag in one atomic push, which fails if main has moved. Outputs go to $GITHUB_OUTPUT.
set -euo pipefail

mode="${1:?usage: release-prepare.sh <dry|push> <force_rebuild>}"
force="${2:?usage: release-prepare.sh <dry|push> <force_rebuild>}"
case "$mode" in dry | push) ;; *) echo "mode must be dry or push, got '$mode'" >&2; exit 1 ;; esac
case "$force" in true | false) ;; *) echo "force_rebuild must be true or false, got '$force'" >&2; exit 1 ;; esac

# Refuse a second release of the same commit: it would be an empty, retag-only release.
released="$(git tag --points-at HEAD 'v*' | head -n 1)"
if [ -n "$released" ]; then
  echo "::error::main is already released as $released; merge something first" >&2
  exit 1
fi

# The highest v* tag is the previous release.
prev="$(git tag --list 'v*' --sort=-v:refname | head -n 1)"
if [ -n "$prev" ]; then
  [[ "$prev" =~ ^v0\.0\.([0-9]+)$ ]] || { echo "::error::the highest v* tag is '$prev', expected v0.0.N" >&2; exit 1; }
  n=$((BASH_REMATCH[1] + 1))
else
  # The first release is the version the root package.json already holds.
  cur="$(jq -r .version package.json)"
  [[ "$cur" =~ ^0\.0\.([0-9]+)$ ]] || { echo "::error::root package.json version is '$cur', expected 0.0.N" >&2; exit 1; }
  n="${BASH_REMATCH[1]}"
fi
version="0.0.$n"
tag="v$version"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  echo "::error::tag $tag already exists" >&2
  exit 1
fi

# Bump, commit as github-actions[bot], tag. (The first release finds package.json already at its version: an empty commit.)
sed -i -E "0,/^  \"version\": \"[^\"]*\",\$/s//  \"version\": \"$version\",/" package.json
[ "$(jq -r .version package.json)" = "$version" ] || { echo "::error::could not set the root package.json version" >&2; exit 1; }
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit -q --allow-empty -m "release $tag"
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  tag -a "$tag" -m "release $tag"

# Which images changed since the previous release. With no previous release, or a forced rebuild, all three did.
base_changed=true
browser_changed=true
relay_changed=true
reason="no previous release"
if [ "$force" = true ]; then
  reason="force_rebuild"
elif [ -n "$prev" ]; then
  reason="diff against $prev"
  base_changed=false
  browser_changed=false
  relay_changed=false
  if ! git diff --quiet "$prev" "$tag" -- images/base apps/cli packages/shared pnpm-lock.yaml '.github/workflows/base-image*.yml'; then
    base_changed=true
  fi
  # The root package.json counts without its version field, which changes on every release.
  if ! diff -q <(git show "$prev:package.json" | jq -S 'del(.version)') <(git show "$tag:package.json" | jq -S 'del(.version)') >/dev/null; then
    base_changed=true
  fi
  if ! git diff --quiet "$prev" "$tag" -- images/browser '.github/workflows/browser-image*.yml'; then
    browser_changed=true
  fi
  if ! git diff --quiet "$prev" "$tag" -- images/relay '.github/workflows/relay-image*.yml'; then
    relay_changed=true
  fi
fi

{
  echo "version=$version"
  echo "tag=$tag"
  echo "prev=${prev#v}"
  echo "base_changed=$base_changed"
  echo "browser_changed=$browser_changed"
  echo "relay_changed=$relay_changed"
} >> "${GITHUB_OUTPUT:-/dev/null}"
{
  echo "### Release plan ($mode)"
  echo "- version: \`$version\` (previous: \`${prev:-none}\`)"
  echo "- base image changed: \`$base_changed\`, browser image changed: \`$browser_changed\`, relay image changed: \`$relay_changed\` ($reason)"
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
echo "release $tag, previous '${prev:-none}', base_changed=$base_changed, browser_changed=$browser_changed, relay_changed=$relay_changed ($reason)"

if [ "$mode" = push ]; then
  # One atomic push: if main moved since this run started, it is rejected and nothing is published.
  git push --atomic origin HEAD:refs/heads/main "refs/tags/$tag"
fi
