#!/usr/bin/env bash
# Release Helmsman from a Linux shell (for example the Jellyfin VM), the way
# the Windows publisher does: tag the version that is on main, let GitHub
# build and publish the image, and check the release before anything pulls it.
#
#   release-helmsman            check, ask for PUBLISH, tag, wait, verify
#   release-helmsman --dry-run  every check, but tag nothing
#
# Signing in uses a one-time code in a browser (github.com/login/device); no
# token is typed or stored past the run: a sign-in made here is signed out at
# the end. Needs git and gh (apt-get install -y git gh).
set -euo pipefail

REPO="nunesg130-boop/helmsman"
LOGIN="nunesg130-boop"
WORKFLOW="container.yml"
HELMSMAN_DIR="${HELMSMAN_DIR:-/opt/helmsman}"
DRY_RUN=false
[ "${1:-}" = "--dry-run" ] && DRY_RUN=true

say() { printf '\n\033[36m=> %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { printf '\n\033[31mStopped: %s\033[0m\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "git is missing. Install it: apt-get install -y git"
command -v gh >/dev/null 2>&1 || die "GitHub CLI is missing. Install it: apt-get install -y gh"

work="$(mktemp -d /tmp/helmsman-release.XXXXXX)"
signed_in_here=false
cleanup() {
  rm -rf -- "$work"
  if [ "$signed_in_here" = true ]; then
    gh auth logout --hostname github.com >/dev/null 2>&1 || true
    note "Signed this machine out of GitHub again."
  fi
}
trap cleanup EXIT

# ------------------------------------------------------------------ sign in --
say "Signing in to GitHub"
if [ -z "${GH_TOKEN:-}" ] && ! gh auth status --hostname github.com >/dev/null 2>&1; then
  note "A code appears below. Press Enter, then open github.com/login/device"
  note "in Safari, type the code and approve. Come back here afterwards."
  BROWSER=true gh auth login --hostname github.com --git-protocol https --web \
    || die "GitHub sign-in didn't finish. Nothing was changed."
  signed_in_here=true
fi
who="$(gh api user --jq .login)"
[ "$who" = "$LOGIN" ] || die "Signed in as $who, not $LOGIN. Nothing was changed."
gh auth setup-git --hostname github.com >/dev/null 2>&1 || true
note "Signed in as $who."

# ------------------------------------------------------------- what's on main --
say "Reading main"
main_sha="$(gh api "repos/$REPO/commits/main" --jq .sha)"
title="$(gh api "repos/$REPO/commits/$main_sha" --jq '.commit.message | split("\n")[0]')"
version="$(gh api -H 'Accept: application/vnd.github.raw' "repos/$REPO/contents/package.json?ref=$main_sha" \
  | grep -m1 '"version"' | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "main's package.json version isn't readable ($version)."
tag="v$version"
note "Version: $version"
note "Commit:  ${main_sha:0:7}  $title"

# ------------------------------------------------------------------ checks --
say "Checking that $tag can be released"
if gh api "repos/$REPO/releases/tags/$tag" >/dev/null 2>&1; then
  die "$tag is already released. Bump the version in a pull request first."
fi

existing_tag_sha=""
if gh api "repos/$REPO/git/ref/tags/$tag" >/dev/null 2>&1; then
  object_type="$(gh api "repos/$REPO/git/ref/tags/$tag" --jq .object.type)"
  object_sha="$(gh api "repos/$REPO/git/ref/tags/$tag" --jq .object.sha)"
  if [ "$object_type" = "tag" ]; then
    existing_tag_sha="$(gh api "repos/$REPO/git/tags/$object_sha" --jq .object.sha)"
  else
    existing_tag_sha="$object_sha"
  fi
fi
stale_tag=false
if [ -n "$existing_tag_sha" ] && [ "$existing_tag_sha" != "$main_sha" ]; then
  stale_tag=true
  note "A $tag tag already exists, but on ${existing_tag_sha:0:7}, not main's ${main_sha:0:7}."
  note "No release was published from it, so it's safe to replace."
elif [ -n "$existing_tag_sha" ]; then
  note "$tag is already tagged on main; the build will be followed, not started again."
fi

# Main's own build must have passed before a tag is put on it.
for attempt in $(seq 1 60); do
  run="$(gh api "repos/$REPO/actions/workflows/$WORKFLOW/runs?head_sha=$main_sha&branch=main&per_page=1" \
    --jq '.workflow_runs[0] | "\(.status) \(.conclusion // "none")"' 2>/dev/null || true)"
  case "$run" in
    "completed success") note "main's build passed."; break ;;
    completed*) die "main's build didn't pass ($run). Fix main before releasing." ;;
    "") die "main's build for ${main_sha:0:7} wasn't found." ;;
    *) [ "$attempt" = 1 ] && note "main's build is still running; waiting for it..."; sleep 20 ;;
  esac
  [ "$attempt" = 60 ] && die "main's build is taking longer than 20 minutes. Try again later."
done

if [ "$DRY_RUN" = true ]; then
  say "Dry run: every check passed. Nothing was tagged."
  exit 0
fi

# --------------------------------------------------------------- confirm --
printf '\n   Release \033[1m%s\033[0m from %s (%s)?\n' "$tag" "${main_sha:0:7}" "$title"
[ "$stale_tag" = true ] && printf '   This also deletes the wrong %s tag on %s.\n' "$tag" "${existing_tag_sha:0:7}"
read -r -p "   Type PUBLISH to go on: " answer
[ "$answer" = "PUBLISH" ] || die "Not confirmed. Nothing was changed."

# ------------------------------------------------------------------- tag --
if [ "$existing_tag_sha" != "$main_sha" ]; then
  say "Tagging $tag"
  git clone --quiet --depth 1 --branch main "https://github.com/$REPO.git" "$work/repo"
  head_sha="$(git -C "$work/repo" rev-parse HEAD)"
  [ "$head_sha" = "$main_sha" ] || die "main moved while checking (now ${head_sha:0:7}). Run again."
  if [ "$stale_tag" = true ]; then
    git -C "$work/repo" push --quiet origin --delete "refs/tags/$tag"
    note "Deleted the wrong $tag tag."
  fi
  git -C "$work/repo" -c user.name="$LOGIN" -c user.email="$LOGIN@users.noreply.github.com" \
    tag -a "$tag" -m "Helmsman $tag" "$main_sha"
  git -C "$work/repo" push --quiet origin "refs/tags/$tag"
  note "Pushed $tag. GitHub is building the image now."
fi

# ----------------------------------------------------------- wait for build --
say "Waiting for GitHub to build and publish $tag (usually 3 to 5 minutes)"
result=""
for attempt in $(seq 1 120); do
  run="$(gh api "repos/$REPO/actions/workflows/$WORKFLOW/runs?branch=$tag&per_page=5" \
    --jq "[.workflow_runs[] | select(.head_sha == \"$main_sha\")][0] | \"\(.status) \(.conclusion // \"none\") \(.html_url)\"" 2>/dev/null || true)"
  case "$run" in
    "completed success"*) result=ok; break ;;
    completed*) die "The $tag build failed: ${run##* }" ;;
  esac
  [ $((attempt % 3)) = 0 ] && note "still building... (${attempt}0 s)"
  sleep 10
done
[ "$result" = ok ] || die "The build is taking longer than 20 minutes. Check GitHub Actions."

# ---------------------------------------------------------- verify release --
say "Checking the published release"
mkdir -p "$work/release"
for name in compose.yaml container.env.example SHA256SUMS; do
  id="$(gh api "repos/$REPO/releases/tags/$tag" --jq ".assets[] | select(.name == \"$name\") | .id")"
  [ -n "$id" ] || die "The release is missing $name."
  gh api -H 'Accept: application/octet-stream' "repos/$REPO/releases/assets/$id" > "$work/release/$name"
done
( cd "$work/release" && sha256sum --strict --check --quiet SHA256SUMS ) || die "The release files don't match their checksums."
image="$(sed -n 's/^HELMSMAN_IMAGE=//p' "$work/release/container.env.example" | tail -1)"
[[ "$image" =~ ^ghcr\.io/nunesg130-boop/helmsman@sha256:[0-9a-f]{64}$ ]] || die "The release doesn't name a pinned image."
previous="$(gh api "repos/$REPO/releases?per_page=5" --jq "[.[] | select(.tag_name != \"$tag\")][0].tag_name" 2>/dev/null || true)"
note "Files match their checksums."
note "Image: $image"

say "$tag is released"
note "Update Helmsman:  cd $HELMSMAN_DIR && docker compose pull && docker compose up -d"
[ -n "$previous" ] && note "Roll back:        set the image to ghcr.io/nunesg130-boop/helmsman:${previous#v}, then pull and up -d"

if [ -f "$HELMSMAN_DIR/compose.yaml" ]; then
  read -r -p "   Pull and restart Helmsman here now? [y/N] " update
  if [ "$update" = "y" ] || [ "$update" = "Y" ]; then
    ( cd "$HELMSMAN_DIR" && docker compose pull && docker compose up -d && docker compose ps )
  fi
fi
