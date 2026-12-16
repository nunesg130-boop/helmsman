#!/usr/bin/env bash
# Tags and publishes a Helmsman release whose code is already merged on main.
#
# The Linux twin of Release-Helmsman.ps1, for running on the Docker host (for
# example the Jellyfin VM) when no Windows PC is at hand. It:
#
#   1. checks Git, GitHub CLI and the nunesg130-boop login;
#   2. reads the version from main's package.json and checks that the tag
#      and release don't exist yet;
#   3. waits for the Container workflow on that exact main commit to pass;
#   4. asks you to type PUBLISH <version>;
#   5. creates and pushes the annotated v<version> tag on that commit;
#   6. waits for the tag workflow that builds the AMD64/ARM64 images and
#      creates the GitHub Release;
#   7. downloads compose.yaml, container.env.example and SHA256SUMS,
#      verifies the checksums and the digest-pinned image, and prints the
#      server commands.
#
# Nothing is tagged or pushed before the typed confirmation, and nothing is
# tagged if the main workflow did not pass. It changes nothing on this
# server; updating Helmsman stays your own pull and up -d.
#
#   release-helmsman.sh
#   release-helmsman.sh --version 1.25.3 --output-path /root/helmsman-releases
#
# Options: --version X, --repository-path DIR, --output-path DIR,
#          --workflow-timeout-minutes N
set -euo pipefail

REPOSITORY="nunesg130-boop/helmsman"
EXPECTED_LOGIN="nunesg130-boop"
CLONE_URL="https://github.com/nunesg130-boop/helmsman.git"
WORKFLOW="container.yml"

VERSION=""
REPOSITORY_PATH="$HOME/helmsman-release-tags"
OUTPUT_PATH="$HOME/helmsman-releases"
WORKFLOW_TIMEOUT_MINUTES=60

write_step() { printf '\n\033[36m=> %s\033[0m\n' "$1"; }
stop_release() { printf '\n\033[31mRelease stopped: %s\033[0m\n' "$1" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 ;;
    --repository-path) REPOSITORY_PATH="${2:-}"; shift 2 ;;
    --output-path) OUTPUT_PATH="${2:-}"; shift 2 ;;
    --workflow-timeout-minutes) WORKFLOW_TIMEOUT_MINUTES="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) stop_release "unknown option '$1'. Run with --help to see the options." ;;
  esac
done
[[ "$WORKFLOW_TIMEOUT_MINUTES" =~ ^[1-9][0-9]*$ ]] || stop_release "--workflow-timeout-minutes must be a whole number of minutes."

# Runs a command; stops the release with its output if it fails.
run() {
  local output
  if ! output="$("$@" 2>&1)"; then
    stop_release "'$*' failed:
$output"
  fi
  printf '%s' "$output"
}

wait_workflow() {
  local branch="$1" commit="$2" label="$3"
  local deadline=$(( $(date +%s) + WORKFLOW_TIMEOUT_MINUTES * 60 ))
  local last_status="" line status conclusion url shown
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if line="$(gh run list --repo "$REPOSITORY" --workflow "$WORKFLOW" --event push \
        --branch "$branch" --commit "$commit" --limit 5 \
        --json databaseId,status,conclusion,url \
        --jq 'if length > 0 then .[0] | "\(.status)\t\(.conclusion)\t\(.url)" else "" end' 2>/dev/null)"; then
      if [ -n "$line" ]; then
        IFS=$'\t' read -r status conclusion url <<< "$line"
        shown="$(printf '%s %s' "$status" "$conclusion" | sed 's/[[:space:]]*$//')"
        if [ "$shown" != "$last_status" ]; then
          printf '   %s: %s  %s\n' "$label" "$shown" "$url"
          last_status="$shown"
        fi
        if [ "$status" = "completed" ]; then
          [ "$conclusion" = "success" ] && return 0
          stop_release "the $label workflow finished with '$conclusion'. Open $url to see why."
        fi
      elif [ "$last_status" != "waiting" ]; then
        printf '   %s: waiting for the workflow to start...\n' "$label"
        last_status="waiting"
      fi
    fi
    sleep 20
  done
  stop_release "the $label workflow did not finish within $WORKFLOW_TIMEOUT_MINUTES minutes. Check GitHub Actions, then run this script again."
}

# ---------------------------------------------------------------- tools --

write_step "Checking Git and GitHub CLI"
for tool in git gh sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    case "$tool" in
      gh) stop_release "GitHub CLI (gh) is not installed. Install it with: apt-get install -y gh" ;;
      *) stop_release "$tool is not installed. Install it with: apt-get install -y $tool" ;;
    esac
  fi
done
for name in GH_TOKEN GITHUB_TOKEN GH_HOST GH_CONFIG_DIR; do
  if [ -n "${!name+x}" ]; then
    stop_release "remove the $name environment variable first (unset $name); this script only uses your normal gh login."
  fi
done
if ! login="$(gh api user --jq .login 2>/dev/null)"; then
  echo "   Not signed in to GitHub CLI. Starting sign-in..."
  echo "   Copy the one-time code shown below, press Enter, then open"
  echo "   https://github.com/login/device in a browser (Safari works) and enter it."
  BROWSER=true gh auth login --hostname github.com --git-protocol https --web --scopes repo,workflow \
    || stop_release "GitHub sign-in did not finish. Nothing was tagged or pushed."
  login="$(run gh api user --jq .login)"
fi
[ "$login" = "$EXPECTED_LOGIN" ] || stop_release "GitHub CLI is signed in as '$login', not $EXPECTED_LOGIN."
run gh auth setup-git --hostname github.com >/dev/null
echo "   Signed in as $EXPECTED_LOGIN."

# ---------------------------------------------------------------- clone --

write_step "Fetching main"
if [ ! -d "$REPOSITORY_PATH/.git" ]; then
  [ -e "$REPOSITORY_PATH" ] && stop_release "$REPOSITORY_PATH exists but is not a Git clone. Choose another --repository-path."
  run git clone --filter=blob:none --no-checkout "$CLONE_URL" "$REPOSITORY_PATH" >/dev/null
fi
origin="$(run git -C "$REPOSITORY_PATH" remote get-url origin)"
if [ "$origin" != "$CLONE_URL" ] && [ "$origin" != "https://github.com/nunesg130-boop/helmsman" ]; then
  stop_release "$REPOSITORY_PATH points at $origin, not $CLONE_URL."
fi
run git -C "$REPOSITORY_PATH" fetch --quiet --tags origin '+refs/heads/main:refs/remotes/origin/main' >/dev/null
commit="$(run git -C "$REPOSITORY_PATH" rev-parse refs/remotes/origin/main)"
subject="$(run git -C "$REPOSITORY_PATH" log -1 --format=%s "$commit")"

package="$(run git -C "$REPOSITORY_PATH" show "${commit}:package.json")"
main_version="$(printf '%s\n' "$package" | sed -n -E 's/^  "version"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' | head -1)"
if ! [[ "$main_version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$ ]]; then
  stop_release "main's package.json version '$main_version' is not valid SemVer."
fi
if [ -n "$VERSION" ] && [ "$VERSION" != "$main_version" ]; then
  stop_release "main's package.json says $main_version, not $VERSION. Merge the version bump first."
fi
VERSION="$main_version"
TAG="v$VERSION"
echo "   main is at ${commit:0:12} ($subject), version $VERSION."

expected_image="ghcr.io/OWNER/REPOSITORY:$VERSION"
compose="$(run git -C "$REPOSITORY_PATH" show "${commit}:compose.yaml")"
env_example="$(run git -C "$REPOSITORY_PATH" show "${commit}:container.env.example")"
[[ "$compose" == *'${HELMSMAN_IMAGE:-'"$expected_image"'}'* ]] || stop_release "compose.yaml on main does not use $expected_image."
[[ "$env_example" == *"HELMSMAN_IMAGE=$expected_image"* ]] || stop_release "container.env.example on main does not use $expected_image."

write_step "Checking that $TAG is new"
remote_tag="$(run git -C "$REPOSITORY_PATH" ls-remote --tags origin "refs/tags/$TAG")"
release_exists=false
gh release view "$TAG" --repo "$REPOSITORY" --json tagName >/dev/null 2>&1 && release_exists=true
resume=false
if [ -n "$remote_tag" ]; then
  tagged_commit="$(run git -C "$REPOSITORY_PATH" rev-parse "refs/tags/$TAG^{commit}")"
  [ "$tagged_commit" = "$commit" ] || stop_release "$TAG already exists on a different commit. Bump the version for a new release."
  if [ "$release_exists" = true ]; then echo "   $TAG is already released; downloading its assets."
  else echo "   $TAG was already pushed for this commit; resuming at the tag workflow."; fi
  resume=true
elif [ "$release_exists" = true ]; then
  stop_release "a GitHub Release named $TAG exists without its tag. Repair it on GitHub first."
else
  echo "   $TAG does not exist yet."
fi

if [ "$resume" = false ]; then
  write_step "Waiting for the main workflow on this commit"
  wait_workflow main "$commit" main

  echo ""
  printf '\033[33mReady to publish Helmsman %s from main at %s:\033[0m\n' "$VERSION" "${commit:0:12}"
  echo "   $subject"
  echo "   This builds and publishes the container images and the GitHub Release."
  echo "   Published version tags and images are permanent."
  read -r -p "Type PUBLISH $VERSION to continue: " answer
  [ "$answer" = "PUBLISH $VERSION" ] || stop_release "not confirmed. Nothing was tagged or pushed."

  write_step "Tagging $TAG"
  if git -C "$REPOSITORY_PATH" rev-parse --verify --quiet "refs/tags/$TAG" >/dev/null 2>&1; then
    local_commit="$(run git -C "$REPOSITORY_PATH" rev-parse "refs/tags/$TAG^{commit}")"
    [ "$local_commit" = "$commit" ] || stop_release "a local tag $TAG points at another commit in $REPOSITORY_PATH. Delete it there (git -C $REPOSITORY_PATH tag -d $TAG) and run again."
  else
    if [ -z "$(git -C "$REPOSITORY_PATH" config user.name || true)" ]; then
      run git -C "$REPOSITORY_PATH" config user.name "$EXPECTED_LOGIN" >/dev/null
    fi
    if [ -z "$(git -C "$REPOSITORY_PATH" config user.email || true)" ]; then
      id="$(run gh api user --jq .id)"
      run git -C "$REPOSITORY_PATH" config user.email "$id+$EXPECTED_LOGIN@users.noreply.github.com" >/dev/null
    fi
    run git -C "$REPOSITORY_PATH" tag -a "$TAG" "$commit" -m "Helmsman $TAG" >/dev/null
  fi
  run git -C "$REPOSITORY_PATH" push origin "refs/tags/$TAG" >/dev/null
  echo "   Pushed $TAG."
fi

if [ "$release_exists" = false ]; then
  write_step "Waiting for the release workflow (builds AMD64 and ARM64 images; usually 10-20 minutes)"
  wait_workflow "$TAG" "$commit" "$TAG"
fi

# --------------------------------------------------------------- assets --

write_step "Downloading and verifying the release assets"
assets="$OUTPUT_PATH/helmsman-$VERSION-deployment-assets"
[ -e "$assets" ] && assets="$assets-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$assets"
run gh release download "$TAG" --repo "$REPOSITORY" --dir "$assets" \
  --pattern compose.yaml --pattern container.env.example --pattern SHA256SUMS >/dev/null

for file in compose.yaml container.env.example; do
  line="$(grep -E "^[a-f0-9]{64}[[:space:]]+\*?${file//./\\.}\$" "$assets/SHA256SUMS" | head -1 || true)"
  [ -n "$line" ] || stop_release "SHA256SUMS has no entry for $file."
  expected="${line%%[[:space:]]*}"
  actual="$(sha256sum "$assets/$file" | cut -d' ' -f1)"
  [ "$actual" = "$expected" ] || stop_release "$file does not match SHA256SUMS."
done
image="$(grep -E '^HELMSMAN_IMAGE=ghcr\.io/nunesg130-boop/helmsman(:[0-9A-Za-z.+-]+)?@sha256:[a-f0-9]{64}[[:space:]]*$' "$assets/container.env.example" \
  | head -1 | sed -E 's/^HELMSMAN_IMAGE=//; s/[[:space:]]+$//' || true)"
[ -n "$image" ] || stop_release "container.env.example does not contain a digest-pinned Helmsman image."
grep -qF "$image" "$assets/compose.yaml" || stop_release "compose.yaml and container.env.example name different images."
echo "   Checksums verified."

echo ""
printf '\033[32mHelmsman %s is published.\033[0m\n' "$VERSION"
echo "Assets: $assets"
echo ""
printf '\033[33mOn the server, in the folder with Helmsman'"'"'s compose.yaml:\033[0m\n'
echo "  1. Back up /data (stop Helmsman, tar the volume)."
echo "  2. Set this line in .env:"
echo "       HELMSMAN_IMAGE=$image"
echo "  3. Run:"
echo "       docker compose pull"
echo "       docker compose up -d"
echo "       docker compose logs --tail=50 helmsman"
echo ""
echo "Rollback: restore the /data backup and set HELMSMAN_IMAGE back to the previous version."
