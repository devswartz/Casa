#!/usr/bin/env bash
#
# Deploy casa by PULLING, not by pushing files at the box.
#
# Why this exists: deploys used to be `tar cf - src | ssh root@box tar xf -`.
# That silently overwrites anything the box has and the repo does not — which
# is exactly what happened to the Money page on 2026-11-28. A week of work
# (liquid net worth, spending categories, category pages, re-categorisation)
# had been written straight onto the box and never committed, and the next
# deploy put a two-day-old file back over it. Nothing reported an error.
#
# Pulling cannot do that. Git refuses to overwrite local modifications, and
# the guard below turns that refusal into a loud, early message instead of a
# merge conflict halfway through a deploy.
#
# Usage:  ssh root@192.168.12.151 'bash /opt/casa/scripts/deploy.sh [--demo]'
set -euo pipefail

cd /opt/casa
git config --global --add safe.directory /opt/casa 2>/dev/null || true

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

# --------------------------------------------------------------- the guard ---
say "Checking the box has nothing the repo does not"

if ! git diff --quiet || ! git diff --cached --quiet; then
  cat >&2 <<'MSG'
REFUSING TO DEPLOY — /opt/casa has uncommitted changes to tracked files.

Deploying would destroy them, which is how the Money page was lost once
already. Get them into the repo first:

    cd /opt/casa && git diff > /tmp/box-changes.patch
    # then apply and commit that patch where the work belongs

MSG
  git --no-pager diff --stat >&2
  exit 1
fi

untracked=$(git ls-files --others --exclude-standard)
if [ -n "$untracked" ]; then
  echo "REFUSING TO DEPLOY — untracked files here are not in the repo:" >&2
  echo "$untracked" | sed 's/^/    /' >&2
  echo >&2
  echo "Either commit them or add them to .gitignore. A new source file that" >&2
  echo "exists only on the box is the same failure in a different shape." >&2
  exit 1
fi

# ------------------------------------------------------------------- pull ---
say "Pulling"
before=$(git rev-parse --short HEAD)
git fetch --quiet origin main
git merge --ff-only origin/main
after=$(git rev-parse --short HEAD)

if [ "$before" = "$after" ]; then
  echo "  already at $after — nothing new to deploy"
else
  echo "  $before → $after"
  git --no-pager log --oneline "$before..$after" | sed 's/^/    /'
fi

# A pull that changed this very script is still running the OLD copy (bash
# keeps reading the file it opened). Run the new one; its own pull is a no-op.
if [ "$before" != "$after" ] && [ -z "${CASA_DEPLOY_REEXEC:-}" ] && ! git diff --quiet "$before" "$after" -- scripts/deploy.sh; then
  say "deploy.sh itself changed; running the new copy"
  CASA_DEPLOY_REEXEC=1 exec bash "$0" "$@"
fi

# ------------------------------------------------------------------ build ---
# The image build runs tsc and the policy self-tests against the REAL policy,
# so a bad build fails here rather than reaching the family.
say "Building"
# The commit being built, and the 500 before it, so the Machines section can
# say how far behind each runner is without git in the image (src/build-info.ts).
commit=$(git rev-parse HEAD)
history=$(git log -n 500 --format='%H:%ct' HEAD | tr '\n' ' ')
docker compose build --build-arg CASA_COMMIT="$commit" --build-arg CASA_HISTORY="$history" api

say "Restarting"
docker compose up -d api
[ "${1:-}" = "--demo" ] && docker compose --profile demo up -d demo

# ----------------------------------------------------------------- verify ---
say "Verifying"
for i in $(seq 1 20); do
  if curl -fsS localhost:3200/healthz >/dev/null 2>&1; then break; fi
  sleep 1
done
echo "  healthz: $(curl -fsS localhost:3200/healthz)"
echo "  assets:  $(curl -fsS localhost:3200/ | grep -o 'app.js?v=[0-9a-f]*' | head -1)"
echo "  build:   $(docker exec casa-api node -e "const b=require('/app/build-info.json');console.log(b.commit?b.commit.slice(0,7):'UNKNOWN (built without CASA_COMMIT)')" 2>/dev/null || echo 'build-info.json missing')"
# ----------------------------------------------------------------- tidy up ---
# Every build leaves cache behind on a small disk. Only after a healthy deploy,
# and never fatal: the new version is already running by now.
if curl -fsS localhost:3200/healthz >/dev/null 2>&1; then
  say "Pruning the Docker build cache"
  docker builder prune -f | tail -n 1 || echo "  WARNING: docker builder prune failed (the deploy itself is fine)" >&2
else
  echo "  WARNING: healthz is not answering, so the build cache was NOT pruned" >&2
fi
free_kb=$(df -Pk / | awk 'NR==2 {print $4}') || free_kb=""
if [ -z "$free_kb" ]; then
  echo "  WARNING: could not read the free disk space" >&2
else
  echo "  free disk: $(awk -v k="$free_kb" 'BEGIN {printf "%.1f", k/1048576}') GB"
  if [ "$free_kb" -lt $((6 * 1048576)) ]; then
    printf '\n\033[1;31mWARNING: LOW DISK: less than 6 GB free on this box.\033[0m\n' >&2
  fi
fi

echo
echo "Deployed $(git rev-parse --short HEAD). Run scripts/verify_full.sh (needs the Pocket ID admin API key) for the full 104."
