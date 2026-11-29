#!/usr/bin/env bash
set -euo pipefail

ROOT=$(mktemp -d)
cleanup() { rm -rf "$ROOT"; }
trap cleanup EXIT
SCRIPT="$(cd "$(dirname "$0")" && pwd)/polli-container-deploy.sh"
BIN="$ROOT/bin"
mkdir -p "$ROOT/repo/apps/discord-bots/polli" "$ROOT/repo/apps/discord-bots/polli-beta/secrets" "$BIN"
cp "$(dirname "$SCRIPT")/../../../apps/discord-bots/polli/compose.yaml" "$ROOT/repo/apps/discord-bots/polli/compose.yaml"
cp "$(dirname "$SCRIPT")/../../../apps/discord-bots/polli-beta/compose.yaml" "$ROOT/repo/apps/discord-bots/polli-beta/compose.yaml"
touch "$ROOT/repo/apps/discord-bots/polli/Dockerfile" "$ROOT/repo/apps/discord-bots/polli/Dockerfile.visual-studio" "$ROOT/repo/apps/discord-bots/polli/seccomp_profile.json" \
  "$ROOT/repo/apps/discord-bots/polli-beta/Dockerfile" "$ROOT/repo/apps/discord-bots/polli-beta/secrets/env.json"
git -C "$ROOT/repo" init -q
git -C "$ROOT/repo" config user.email test@example.invalid
git -C "$ROOT/repo" config user.name test
git -C "$ROOT/repo" add apps && git -C "$ROOT/repo" commit -qm test
SHA=$(git -C "$ROOT/repo" rev-parse HEAD)
OLD=0123456789abcdef0123456789abcdef01234567

cat >"$BIN/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$MOCK_LOG"
if [[ "$1" == compose ]]; then
  [[ "$*" == *"releases/$SHA "* && "$*" == *" up "* && "${FAIL_NEW:-}" == 1 ]] && exit 1
  [[ "$*" == *"releases/$SHA/beta "* && "$*" == *" up "* && "${FAIL_BETA:-}" == 1 ]] && exit 1
fi
[[ "$1" == images ]] && printf '%s\n' "${MOCK_IMAGES:-}"
[[ "$1 ${2:-}" == "image rm" && "$3" == "${FAIL_RM:-}" ]] && exit 1
exit 0
MOCK
cat >"$BIN/sudo" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$MOCK_LOG"
[[ "$1" == -n ]] && shift
if [[ "$1" == env ]]; then shift; while [[ "$1" == *=* ]]; do shift; done; fi
exec "$@"
MOCK
cat >"$BIN/systemctl" <<'MOCK'
#!/usr/bin/env bash
exit 3
MOCK
cat >"$BIN/sops" <<'MOCK'
#!/usr/bin/env bash
[[ "${FAIL_SOPS:-}" == 1 ]] && exit 1
printf 'DISCORD_TOKEN=test\nPOLLINATIONS_API_KEY=test\nPOLLI_BETA_CHANNEL_IDS=1\n'
MOCK
cat >"$BIN/flock" <<'MOCK'
#!/usr/bin/env bash
exit 0
MOCK
cat >"$BIN/ssh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf 'ssh %s\n' "$*" >>"$MOCK_LOG"
last="${!#}"
if [[ "$last" == *"bash -s" ]]; then bash -c "$last"; exit $?; fi
bash -c "$last"
MOCK
chmod +x "$BIN"/*

run_deploy() {
  local runtime=$1
  PATH="$BIN:$PATH" MOCK_LOG="$ROOT/commands" SHA="$SHA" FAIL_NEW="${FAIL_NEW-1}" HOME="$ROOT/host-home" \
    POLLI_REPO_ROOT="$ROOT/repo" POLLI_AZURE_HOST=host POLLI_AZURE_USER=user POLLI_AZURE_SSH_KEY=test \
    POLLI_CONTAINER_ROOT="$runtime" bash "$SCRIPT" "$SHA"
}

# Local preflight rejects a SHA that is not the exact checked-out revision.
if POLLI_REPO_ROOT="$ROOT/repo" bash "$SCRIPT" 0123456789abcdef0123456789abcdef01234567 --validate >/dev/null 2>&1; then
  echo "expected mismatched checkout SHA to fail" >&2; exit 1
fi
POLLI_REPO_ROOT="$ROOT/repo" bash "$SCRIPT" "$SHA" --validate | grep -qx "Validated Polli container release $SHA"

# Upgrade failure runs the prior release from its own directory/tag and leaves
# current unchanged. No real SSH, Docker daemon, or remote host is used.
runtime="$ROOT/runtime-upgrade"
mkdir -p "$runtime/runtime" "$runtime/releases/$OLD"
touch "$runtime/runtime/.env" "$runtime/releases/$OLD/compose.yaml"
printf 'polli-container-v1\n' >"$runtime/runtime/.container-ready"
ln -s "$runtime/releases/$OLD" "$runtime/current"
: >"$ROOT/commands"
set +e
run_deploy "$runtime"
status=$?
set -e
[[ "$status" -ne 0 ]] || { echo "expected upgrade failure" >&2; exit 1; }
grep -q -- "--project-directory $runtime/releases/$OLD" "$ROOT/commands" || { cat "$ROOT/commands" >&2; echo "rollback did not use prior project directory" >&2; exit 1; }
grep -q "POLLI_IMAGE=polli:$OLD" "$ROOT/commands" || { cat "$ROOT/commands" >&2; echo "rollback did not restore prior image tag" >&2; exit 1; }
[[ "$(readlink "$runtime/current")" == "$runtime/releases/$OLD" ]] || { echo "rollback changed current" >&2; exit 1; }

# The shipped mount remains read-only; both activation and rollback receive the
# host key path instead of resolving it inside either release directory.
key_source="$ROOT/host-home/polli/polli.pem"
[[ "$key_source" == /* ]]
for tag in "$SHA" "$OLD"; do
  grep -F "POLLI_GITHUB_KEY_FILE=$key_source" "$ROOT/commands" | grep -Fq -- "--project-directory $runtime/releases/$tag "
done
python3 - "$runtime/releases/$SHA/compose.yaml" <<'PY'
import pathlib
import sys
import yaml

services = yaml.safe_load(pathlib.Path(sys.argv[1]).read_text())["services"]
mounts = [mount for mount in services["polli"]["volumes"] if isinstance(mount, dict)]
key_mount, = [mount for mount in mounts if mount.get("target") == "/app/polli.pem"]
assert key_mount["type"] == "bind"
assert key_mount["source"] == "${POLLI_GITHUB_KEY_FILE:-./polli.pem}"
assert key_mount["read_only"] is True
assert key_mount["bind"]["create_host_path"] is False
assert all(not isinstance(mount, dict) or mount.get("target") != "/app/polli.pem"
           for mount in services["visual-studio"]["volumes"])
PY

# First-deploy failure removes only failed project containers and does not create
# current or delete the release/data directory.
runtime="$ROOT/runtime-first"
mkdir -p "$runtime/runtime"
touch "$runtime/runtime/.env"
printf 'polli-container-v1\n' >"$runtime/runtime/.container-ready"
: >"$ROOT/commands"
set +e
run_deploy "$runtime"
status=$?
set -e
[[ "$status" -ne 0 ]] || { echo "expected first deployment failure" >&2; exit 1; }
grep -q ' down --remove-orphans' "$ROOT/commands"
[[ ! -e "$runtime/current" ]]
[[ -d "$runtime/releases/$SHA" ]]

# A rerun of the active SHA is rejected by remote preflight, before local image
# builds or image transfer can overwrite the active release identity.
same_root="$ROOT/runtime-same-sha"
mkdir -p "$same_root/runtime" "$same_root/releases/$SHA"
touch "$same_root/runtime/.env" "$same_root/releases/$SHA/compose.yaml"
printf 'polli-container-v1\n' >"$same_root/runtime/.container-ready"
ln -s "$same_root/releases/$SHA" "$same_root/current"
: >"$ROOT/commands"
set +e
run_deploy "$same_root"
status=$?
set -e
[[ "$status" -ne 0 ]] || { echo "expected same-SHA deployment refusal" >&2; exit 1; }
! grep -q '^build ' "$ROOT/commands"
! grep -q '^save ' "$ROOT/commands"

[[ ! -e "$same_root/.deploy.lock" ]] || { echo "same-SHA refusal leaked deployment lock" >&2; exit 1; }

# A preexisting lock belongs to another deployment and must remain untouched.
foreign_root="$ROOT/runtime-foreign-lock"
mkdir -p "$foreign_root/.deploy.lock"
: >"$ROOT/commands"
set +e
run_deploy "$foreign_root"
status=$?
set -e
[[ "$status" -ne 0 ]] || { echo "expected foreign lock refusal" >&2; exit 1; }
[[ -d "$foreign_root/.deploy.lock" ]] || { echo "foreign deployment lock was removed" >&2; exit 1; }
! grep -q '^build ' "$ROOT/commands"

# A successful deploy keeps the new and rollback releases, removes older Polli
# releases and images, and a failed image removal does not fail the deploy.
OLDER=89abcdef0123456789abcdef0123456789abcdef
runtime="$ROOT/runtime-cleanup"
mkdir -p "$runtime/runtime" "$runtime/releases/$OLD" "$runtime/releases/$OLDER" "$runtime/releases/app-overlay"
touch "$runtime/runtime/.env" "$runtime/releases/$OLD/compose.yaml"
printf 'polli-container-v1\n' >"$runtime/runtime/.container-ready"
ln -s "$runtime/releases/$OLD" "$runtime/current"
: >"$ROOT/commands"
FAIL_NEW=0 FAIL_RM="polli:$OLDER" MOCK_IMAGES="$(printf '%s\n' "polli:$SHA" "polli:$OLD" "polli:$OLDER" \
  "polli-visual-studio:$OLDER" "polli:<none>" "polli:local" "redis:$OLDER")" run_deploy "$runtime" 2>"$ROOT/stderr" ||
  { cat "$ROOT/stderr" >&2; echo "cleanup failure failed the deployment" >&2; exit 1; }
[[ "$(readlink "$runtime/current")" == "$runtime/releases/$SHA" ]]
[[ -d "$runtime/releases/$OLD" && ! -e "$runtime/releases/$OLDER" ]]
[[ -d "$runtime/releases/app-overlay" ]] || { echo "cleanup removed a folder that is not a release" >&2; exit 1; }
grep -q "warning: could not remove image polli:$OLDER" "$ROOT/stderr"
removed=$(grep -c '^image rm ' "$ROOT/commands")
[[ "$removed" == 2 ]] || { cat "$ROOT/commands" >&2; echo "expected 2 image removals, got $removed" >&2; exit 1; }
grep -qx "image rm polli-visual-studio:$OLDER" "$ROOT/commands"
! grep -q 'image prune' "$ROOT/commands"

# The healthy deploy above moved Beta's pointer to the new release, with its
# own private env.
[[ "$(readlink "$runtime/beta-current")" == "$runtime/releases/$SHA" ]] || { echo "healthy Beta did not move beta-current" >&2; exit 1; }
[[ "$(stat -c %a "$runtime/releases/$SHA/beta/beta.env" 2>/dev/null || stat -f %Lp "$runtime/releases/$SHA/beta/beta.env")" == 600 ]]
grep -qx 'POLLI_BETA_CHANNEL_IDS=1' "$runtime/releases/$SHA/beta/beta.env"

# A second Beta failure in a row: Polli runs FAILED (whose Beta failed) and
# Beta still runs HEALTHY, an older release. The new Beta fails too. Polli stays
# live on the new release and is never rolled back; Beta goes back to HEALTHY,
# whose release survives cleanup; beta-current does not move; the run fails.
FAILED=1111111111111111111111111111111111111111
HEALTHY=2222222222222222222222222222222222222222
runtime="$ROOT/runtime-beta-failure"
mkdir -p "$runtime/runtime" "$runtime/releases/$FAILED/beta" "$runtime/releases/$HEALTHY/beta"
touch "$runtime/runtime/.env" "$runtime/releases/$FAILED/compose.yaml" "$runtime/releases/$FAILED/beta/beta.env" \
  "$runtime/releases/$HEALTHY/compose.yaml" "$runtime/releases/$HEALTHY/beta/compose.yaml" "$runtime/releases/$HEALTHY/beta/beta.env"
printf 'polli-container-v1\n' >"$runtime/runtime/.container-ready"
ln -s "$runtime/releases/$FAILED" "$runtime/current"
ln -s "$runtime/releases/$HEALTHY" "$runtime/beta-current"
: >"$ROOT/commands"
set +e
FAIL_NEW=0 FAIL_BETA=1 run_deploy "$runtime" 2>"$ROOT/stderr"
status=$?
set -e
[[ "$status" -ne 0 ]] || { echo "expected Beta failure to fail the run" >&2; exit 1; }
grep -q "Polli Beta failed to start" "$ROOT/stderr"
[[ "$(readlink "$runtime/current")" == "$runtime/releases/$SHA" ]] || { echo "Beta failure moved Polli off the new release" >&2; exit 1; }
! grep -q -- "--project-directory $runtime/releases/$FAILED " "$ROOT/commands" || { echo "Beta failure rolled back Polli" >&2; exit 1; }
grep "POLLI_BETA_IMAGE=polli-beta:$HEALTHY" "$ROOT/commands" | grep -Fq -- "--project-directory $runtime/releases/$HEALTHY/beta " ||
  { cat "$ROOT/commands" >&2; echo "Beta was not rolled back to its last healthy release" >&2; exit 1; }
! grep -q -- "--project-directory $runtime/releases/$FAILED/beta " "$ROOT/commands" || { echo "Beta rolled back to a failed release" >&2; exit 1; }
[[ -d "$runtime/releases/$HEALTHY" ]] || { echo "cleanup deleted Beta's last healthy release" >&2; exit 1; }
[[ "$(readlink "$runtime/beta-current")" == "$runtime/releases/$HEALTHY" ]] || { echo "failed Beta moved beta-current" >&2; exit 1; }

# A Beta preparation failure (here SOPS decryption) happens after Polli is live:
# Polli stays on the new release, Beta is never started, and the run fails.
runtime="$ROOT/runtime-beta-prep"
mkdir -p "$runtime/runtime" "$runtime/releases/$OLD"
touch "$runtime/runtime/.env" "$runtime/releases/$OLD/compose.yaml"
printf 'polli-container-v1\n' >"$runtime/runtime/.container-ready"
ln -s "$runtime/releases/$OLD" "$runtime/current"
: >"$ROOT/commands"
set +e
FAIL_NEW=0 FAIL_SOPS=1 run_deploy "$runtime" 2>"$ROOT/stderr"
status=$?
set -e
[[ "$status" -ne 0 ]] || { echo "expected Beta preparation failure to fail the run" >&2; exit 1; }
grep -q "Polli is live on $SHA; Polli Beta's env did not decrypt" "$ROOT/stderr"
[[ "$(readlink "$runtime/current")" == "$runtime/releases/$SHA" ]] || { echo "Beta preparation failure blocked Polli" >&2; exit 1; }
! grep -q "polli-beta" "$ROOT/commands" || { echo "Beta started after its preparation failed" >&2; exit 1; }

echo "polli container deployment tests passed"
