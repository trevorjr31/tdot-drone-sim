#!/usr/bin/env bash
# Runs on the server (CI calls it over SSH): puts a new release live.
#
#   ./remote-deploy.sh IMAGE_TAG          from /srv/tdot (or wherever this file is)
#   FORCE=1 ./remote-deploy.sh IMAGE_TAG  even with a drone flying or a schedule due
#   IMAGE_PREFIX=ghcr.io/owner ./remote-deploy.sh IMAGE_TAG   (CI passes it; kept in .env)
#
# Before it, CI has copied the built app to incoming/ and this file, the compose file and
# tdot-web's Caddyfile next to it. Restarting the bridge restarts the drones' PX4s too (they share its
# network), which would drop a drone in the air, so it first asks the bridge (GET /healthz)
# and stops if any drone is flying or a schedule is due within SCHEDULE_MARGIN_S.
set -euo pipefail
cd "$(dirname "$0")"

tag="${1:?usage: remote-deploy.sh IMAGE_TAG}"
[[ "$tag" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Bad image tag: $tag" >&2; exit 2; }
margin="${SCHEDULE_MARGIN_S:-600}"
health_url="http://127.0.0.1:8765/healthz"

# 1. Safe to restart? (No bridge yet, e.g. the first deploy: nothing to interrupt.)
if health="$(curl -fsS -m 5 "$health_url" 2>/dev/null)"; then
  verdict="$(HEALTH="$health" MARGIN="$margin" python3 - <<'EOF'
import json, os
h = json.loads(os.environ["HEALTH"])
margin = int(os.environ["MARGIN"])
if h.get("busy"):
    print("flying: " + ", ".join(h.get("flying") or ["a drone"]))
elif h.get("nextScheduleS") is not None and h["nextScheduleS"] < margin:
    print(f"a scheduled mission is due in {max(0, h['nextScheduleS'])} s")
EOF
)"
  if [[ -n "$verdict" ]]; then
    if [[ "${FORCE:-0}" == "1" ]]; then
      echo "FORCE=1: deploying anyway ($verdict)"
    else
      echo "Not deploying: $verdict. Try again later, or run with FORCE=1." >&2
      exit 75
    fi
  fi
else
  echo "Bridge not answering on $health_url: deploying (first deploy, or it's down)"
fi

# 2. The images to run (IMAGE_PREFIX from CI, e.g. ghcr.io/owner; else the one in .env).
set_env() {
  touch .env
  if grep -q "^$1=" .env; then
    sed -i.bak "s|^$1=.*|$1=$2|" .env && rm -f .env.bak
  else
    echo "$1=$2" >> .env
  fi
}
set_env IMAGE_TAG "$tag"
if [[ -n "${IMAGE_PREFIX:-}" ]]; then
  [[ "$IMAGE_PREFIX" =~ ^[a-z0-9./_-]+$ ]] || { echo "Bad image prefix: $IMAGE_PREFIX" >&2; exit 2; }
  set_env IMAGE_PREFIX "$IMAGE_PREFIX"
fi

# 3. The app's files: from incoming/ (CI's upload) into www/, all at once at the end.
if [[ -d incoming ]]; then
  mkdir -p www
  rsync -a --delete --delay-updates incoming/ www/
fi

# 4. Containers. A new bridge means new PX4s too (they live in its network). tdot-web joins
# the edge proxy's "web" network, so that has to exist.
docker network inspect web >/dev/null 2>&1 ||
  { echo "No \"web\" Docker network: start the edge proxy first (/srv/proxy)" >&2; exit 1; }
before="$(docker inspect -f '{{.Id}}' tdot-bridge 2>/dev/null || true)"
docker compose pull --quiet
docker compose up -d --remove-orphans
after="$(docker inspect -f '{{.Id}}' tdot-bridge 2>/dev/null || true)"
if [[ -n "$before" && "$before" != "$after" ]]; then
  echo "Bridge replaced: restarting the PX4s in its network"
  docker compose up -d --force-recreate --no-deps px4-1 px4-2 px4-3
fi
docker compose exec -T web caddy reload --config /etc/caddy/Caddyfile

# 5. Up again, with every drone that's on connected to its PX4?
for _ in $(seq 1 45); do
  if health="$(curl -fsS -m 3 "$health_url" 2>/dev/null)" &&
    HEALTH="$health" python3 -c 'import json,os,sys; h=json.loads(os.environ["HEALTH"]); sys.exit(0 if h["ok"] and all(h["px4"].values()) else 1)'; then
    echo "Deployed ${tag}: $health"
    # Old images, keeping a week's worth for rolling back.
    docker image prune -af --filter "until=168h" >/dev/null || true
    exit 0
  fi
  sleep 2
done
echo "Deployed ${tag}, but the bridge isn't healthy yet: docker compose logs bridge" >&2
docker compose ps >&2
exit 1
