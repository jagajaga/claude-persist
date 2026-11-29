#!/usr/bin/env bash
# Build the macOS packages of a release on hq-mac and add them to the release.
#
#   scripts/release-mac.sh v1.2.3            build and check only
#   scripts/release-mac.sh v1.2.3 --publish  and add them to the release
#
# Run it once Auto Release has published the tag, from a machine that can
# `ssh hq-mac` and has `gh` signed in.
#
# Mac builds run on hq-mac, never on GitHub's machines. But hq-mac must not be
# a GitHub runner for this repository either: it is public, so a pull request
# from a stranger could then run code on a machine inside a company network.
# So nothing on GitHub can reach it. This reaches it instead, over ssh, and
# only with code that is already tagged and on main.
set -euo pipefail

TAG="${1:-}"
MODE="${2:-}"
HOST="${MAC_HOST:-hq-mac}"
REPO=jagajaga/claude-persist
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: $0 vX.Y.Z [--publish]" >&2; exit 2; }
[[ -z "$MODE" || "$MODE" == --publish ]] || { echo "unknown option: $MODE" >&2; exit 2; }
V="${TAG#v}"
cd "$(dirname "$0")/.."

git fetch -q origin main "refs/tags/$TAG:refs/tags/$TAG"
git merge-base --is-ancestor "$TAG^{commit}" origin/main || { echo "$TAG is not on main" >&2; exit 1; }
if [ "$MODE" = --publish ]; then
  gh release view "$TAG" -R "$REPO" >/dev/null || { echo "$TAG has no release yet" >&2; exit 1; }
fi

out=$(mktemp -d)
remote=""
cleanup() {
  git worktree remove --force "$out/src" 2>/dev/null || true
  # Only ever the folder made below, by the name mktemp gave it.
  if [[ "$remote" =~ ^/tmp/claude-persist-mac\.[A-Za-z0-9]+$ ]]; then
    ssh -o BatchMode=yes "$HOST" "rm -rf '$remote'" || echo "could not remove $HOST:$remote" >&2
  fi
}
trap cleanup EXIT

# The changelog needs the history, which hq-mac has no use for.
git worktree add -q --detach "$out/src" "$TAG"
(cd "$out/src" && bash scripts/changelog.sh 3)

remote=$(ssh -o BatchMode=yes "$HOST" 'mktemp -d /tmp/claude-persist-mac.XXXXXXXX')
tar -C "$out/src" --exclude=.git -czf - . | ssh -o BatchMode=yes "$HOST" "mkdir '$remote/src' && tar -C '$remote/src' -xzf -"

ssh -o BatchMode=yes "$HOST" "nice -n 10 /bin/bash -s -- '$remote' '$V'" <<'REMOTE'
set -euo pipefail
work="$1"; version="$2"
cd "$work"
# Everything stays in this folder, caches included, and goes with it.
export HOME="$work/home" npm_config_cache="$work/npm" TMPDIR="$work/tmp"
mkdir -p "$HOME" "$TMPDIR"
# This account can use sudo without a password: no package may run code of its
# own while it is installed.
export npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false

base=https://nodejs.org/dist/latest-v22.x
curl -fsSL "$base/SHASUMS256.txt" -o sums
node_tar=$(awk '/darwin-arm64\.tar\.gz$/ {print $2}' sums)
curl -fsSL "$base/$node_tar" -o "$node_tar"
grep " $node_tar\$" sums | shasum -a 256 -c - >/dev/null
mkdir node && tar -xzf "$node_tar" -C node --strip-components=1
export PATH="$work/node/bin:/usr/bin:/bin:/usr/sbin:/sbin"

cd src
npm ci >/dev/null
sdk=$(node -p "require('./node_modules/@anthropic-ai/claude-agent-sdk/package.json').version")
# npm installs the runtime of the machine it is on. The Intel one is asked for
# by name, and then run below, under Rosetta, like the other.
npm install --force --no-save "@anthropic-ai/claude-agent-sdk-darwin-arm64@$sdk" "@anthropic-ai/claude-agent-sdk-darwin-x64@$sdk" >/dev/null 2>&1

for arch in arm64 x64; do
  CP_TARGET="darwin-$arch" /bin/bash scripts/package.sh > "$work/package-$arch.log" 2>&1 || { tail -30 "$work/package-$arch.log"; exit 1; }
  # What is checked is the file people will install, not what went into it.
  vsix="claude-persist-$version-darwin-$arch.vsix"
  check="$work/check-$arch"
  mkdir "$check" && unzip -q "$vsix" -d "$check"
  bin="$check/extension/daemon/node_modules/@anthropic-ai/claude-agent-sdk-darwin-$arch/claude"
  [ "$arch" = x64 ] && cpu=x86_64 || cpu=arm64
  [ "$(lipo -archs "$bin")" = "$cpu" ] || { echo "$vsix holds a runtime for $(lipo -archs "$bin")" >&2; exit 1; }
  echo "$vsix: $(arch "-$cpu" "$bin" --version) on $cpu"
  other=$(ls "$check/extension/daemon/node_modules/@anthropic-ai" | grep '^claude-agent-sdk-' | grep -vx "claude-agent-sdk-darwin-$arch" || true)
  [ -z "$other" ] || { echo "$vsix also holds $other" >&2; exit 1; }
  (cd "$check/extension/daemon" && node -e "import('./dist/boardTool.js').then(() => console.log('  its server code loads'))")
  rm -rf "$check"
done
REMOTE

mkdir "$out/vsix"
for arch in arm64 x64; do
  scp -q -o BatchMode=yes "$HOST:$remote/src/claude-persist-$V-darwin-$arch.vsix" "$out/vsix/"
done
ls -l "$out/vsix"

if [ "$MODE" = --publish ]; then
  # Never replaces a file: one already there may already be installed.
  have=$(gh release view "$TAG" -R "$REPO" --json assets -q '.assets[].name')
  for f in "$out"/vsix/*.vsix; do
    if grep -qx "$(basename "$f")" <<<"$have"; then
      echo "already in $TAG: $(basename "$f")"
    else
      gh release upload "$TAG" "$f" -R "$REPO"
    fi
  done
  # The marketplaces' tokens are GitHub secrets, so they publish from there.
  gh workflow run publish-mac.yml -R "$REPO" --ref main -f "version=$V"
  echo "added to $TAG; the marketplaces follow: gh run list -R $REPO -w publish-mac.yml"
else
  echo "built and checked only, nothing published: $out/vsix"
fi
