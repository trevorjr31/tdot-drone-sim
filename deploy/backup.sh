#!/usr/bin/env bash
# Backs up the bridge's data on the server: the SQLite database (users, sessions, saved and
# scheduled missions, history), the sim config and drone homes, as one .tar.gz in backups/.
# Keeps KEEP_DAYS (14) of them; with RCLONE_REMOTE set (e.g. "ovh:tdot-backups", an rclone
# remote for OVH Object Storage), copies each one off the server too.
#
#   ./backup.sh                            by hand
#   15 3 * * * /srv/tdot/backup.sh >> /srv/tdot/backups/backup.log 2>&1    (crontab -e)
#
# The database is in WAL mode, so copying the file while the bridge runs can give a broken
# copy: SQLite's own backup makes a consistent one, checked before it's kept.
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck disable=SC1091  # the server's own settings
[[ -f .env ]] && set -a && . ./.env && set +a

keep="${KEEP_DAYS:-14}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="backups/tdot-${stamp}.tar.gz"
mkdir -p backups

# Inside the bridge's container (it has Python and the data); the archive comes out on stdout,
# so nothing is left behind there and the file here is the deploy user's.
docker exec -i tdot-bridge python - > "${out}.part" <<'EOF'
import glob, io, os, sqlite3, sys, tarfile, tempfile

with tempfile.TemporaryDirectory() as tmp:
    copy = os.path.join(tmp, "tdot.db")
    src = sqlite3.connect("file:/config/tdot.db?mode=ro", uri=True)
    dst = sqlite3.connect(copy)
    src.backup(dst)
    src.close()
    ok = dst.execute("PRAGMA integrity_check").fetchone()[0]
    dst.close()
    if ok != "ok":
        sys.exit(f"Backup failed the integrity check: {ok}")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        tar.add(copy, arcname="tdot.db")
        for f in ["/config/sim-config.json", *sorted(glob.glob("/config/px4-home-*.txt"))]:
            if os.path.exists(f):
                tar.add(f, arcname=os.path.basename(f))
    sys.stdout.buffer.write(buf.getvalue())
EOF
mv "${out}.part" "$out"
echo "$(date -u +%FT%TZ) backed up to $out ($(du -h "$out" | cut -f1))"

find backups -name 'tdot-*.tar.gz' -mtime "+${keep}" -delete

if [[ -n "${RCLONE_REMOTE:-}" ]]; then
  rclone copy "$out" "$RCLONE_REMOTE"
  rclone delete --min-age "${keep}d" "$RCLONE_REMOTE"
  echo "Copied to $RCLONE_REMOTE"
fi
