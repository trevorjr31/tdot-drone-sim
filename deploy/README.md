# Production on a VPS

How the app runs on a single server (an OVH VPS at drone.trevorharvey.com here), how it
gets there from GitHub, and how to keep it safe and backed up.

```
Internet ──443──▶ edge proxy: Caddy in /srv/proxy (HTTPS for every site on the server)
                   ├─ trevorharvey.com        → portfolio
                   └─ drone.trevorharvey.com  → tdot-web:80   (over the shared "web" network)
                        tdot-web (Caddy): /    → www/: the built app and the City data
                                          /ws  → bridge:8765 (WebSocket)
                        bridge + px4-1..3 (PX4's MAVLink never leaves the bridge's network)
                        data/: the SQLite database, sim config, drone homes  →  backup.sh
```

Files here, and where they go on the server (`/srv/tdot`):

| Here | On the server | What |
| --- | --- | --- |
| `compose.prod.yml` | `docker-compose.yml` | tdot-web, the bridge, three simulated drones, from CI's images |
| `Caddyfile` | `Caddyfile` | tdot-web: the app's files, `/ws`, security headers |
| `remote-deploy.sh` | `remote-deploy.sh` | puts a release live, unless a drone is flying |
| `backup.sh` | `backup.sh` | nightly backup of `data/` |
| `env.example` | `.env` (you write it once) | domain, Anthropic and map keys, backup settings |

CI copies the first four on every deploy; `.env` and `data/` stay on the server.

## 1. The server (once)

Ubuntu 24.04 on an OVH VPS; 2 vCPU and 4 GB of RAM is plenty for three simulated drones.

**DNS**: an `A` record (and `AAAA` for IPv6) for `drone.trevorharvey.com` pointing at the VPS.

**A deploy user, SSH by key only.** As root (or the `ubuntu` user OVH creates):

```bash
adduser --disabled-password --gecos "" deploy
mkdir -p /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
# Your own key, to log in yourself:
cat >> /home/deploy/.ssh/authorized_keys     # paste your public key, then Ctrl-D
chown -R deploy:deploy /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys
```

In `/etc/ssh/sshd_config`: `PasswordAuthentication no`, `PermitRootLogin no`,
`KbdInteractiveAuthentication no`; then `systemctl restart ssh` (check you can still log in as
deploy from a second terminal first).

**Firewall and updates**:

```bash
apt update && apt install -y ufw fail2ban unattended-upgrades rsync curl python3
ufw default deny incoming && ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
ufw enable
dpkg-reconfigure -plow unattended-upgrades
```

Docker's published ports go round ufw, which is why the bridge is published on 127.0.0.1
only (compose.prod.yml); nothing else of the app's is published. 80/443 belong to the edge
proxy.

**The edge proxy** (already on this server, in `/srv/proxy`): Caddy on 80/443 with the shared
`web` Docker network, doing HTTPS for each site. Add the app to `/srv/proxy/Caddyfile`:

```
drone.trevorharvey.com {
	reverse_proxy tdot-web:80
}
```

then check and reload it (the other sites stay up):

```bash
cd /srv/proxy && docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile \
  && docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```

Until the first deploy starts tdot-web, that site answers 502.

**Docker** (from Docker's own repository: https://docs.docker.com/engine/install/ubuntu/),
then let the deploy user run it:

```bash
usermod -aG docker deploy
```

Being in the `docker` group is as good as root, so the deploy key (below) is the one thing to
guard; it's only in GitHub's `production` environment.

**The folder and its settings**, as deploy:

```bash
sudo mkdir -p /srv/tdot && sudo chown deploy:deploy /srv/tdot
cd /srv/tdot
# Copy deploy/env.example from the repo to .env and fill it in (DOMAIN, the Anthropic and map keys…):
nano .env && chmod 600 .env
```

**Pulling the images**: CI pushes them to GitHub's container registry, private by default.
Either make the two packages (`tdot-bridge`, `tdot-px4-sitl`) public in GitHub (they hold no
secrets), or log the server in once with a token that can only read packages (a classic
personal access token with just `read:packages`):

```bash
docker login ghcr.io -u <your-github-user>     # paste the token as the password
```

## 2. GitHub (once)

Create a deploy key pair just for CI (on your machine, not the server):

```bash
ssh-keygen -t ed25519 -N "" -C "tdot deploy" -f tdot-deploy
```

Add `tdot-deploy.pub` to `/home/deploy/.ssh/authorized_keys` on the server. Then in the repo's
**Settings → Environments**, create `production` (add yourself as a required reviewer to
approve each deploy, if you like) with:

| Secrets | |
| --- | --- |
| `VPS_HOST` | the server's address |
| `VPS_SSH_KEY` | the contents of `tdot-deploy` (the private key; then delete the file) |
| `VPS_KNOWN_HOSTS` | the output of `ssh-keyscan -t ed25519 <server>` (check its fingerprint against the server's own `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) |

| Variables | |
| --- | --- |
| `DOMAIN` | `drone.trevorharvey.com` |
| `VPS_USER` | `deploy` (the default) |
| `VPS_PORT` | `22` (the default) |
| `DEPLOY_DIR` | `/srv/tdot` (the default) |

## 3. Deploying

Every push to `main` (except docs) runs `.github/workflows/deploy.yml`:

1. the frontend checks (lint, types, tests, build) and the bridge's unit tests;
2. builds the bridge and PX4 images for x86-64 and pushes them, tagged with the commit
   (the PX4 build is cached; the first one takes ~20 min);
3. builds the app with the City data (cached until the data script changes) and the
   production keys, `wss://DOMAIN/ws` as the bridge;
4. copies it to `incoming/` on the server with the deploy files, and runs
   `remote-deploy.sh <commit>` there.

`remote-deploy.sh` asks the bridge first (`curl 127.0.0.1:8765/healthz`) and **won't deploy
while a drone is flying, waiting to fly, or a schedule is due within 10 minutes**: replacing
the bridge restarts the PX4s too (they share its network), which drops a drone in the air.
The job then fails with "Not deploying: flying: Drone 1"; run it again later from
**Actions → Deploy → Run workflow**, or tick **force** there to go ahead anyway. Otherwise it
switches the images and the app's files, restarts what changed, reloads tdot-web and waits
until every drone that's on is connected to its PX4 again.

The flight tests (`sim.yml`, PX4 flying through the bridge) run on their own when the sim
changes; they take long enough that the deploy doesn't wait for them.

**First deploy**: run the workflow by hand once the server and secrets are set up, then add
the first pilot (below).

**Users**: on the server (`ssh ovh`), from `/srv/tdot`. Run them as `deploy`: `.env` is only
readable by deploy, and compose needs it. Each asks for anything secret itself, so passwords
never end up in your shell history.

```bash
cd /srv/tdot
sudo -u deploy docker compose exec bridge python users.py add NAME --role pilot   # or --role viewer; asks for the password twice
sudo -u deploy docker compose exec bridge python users.py list
sudo -u deploy docker compose exec bridge python users.py passwd NAME             # new password; signs them out
sudo -u deploy docker compose exec bridge python users.py role NAME viewer        # pilot or viewer
sudo -u deploy docker compose exec bridge python users.py logout NAME             # ends their sessions
sudo -u deploy docker compose exec bridge python users.py remove NAME
```

Pilots fly and change settings; viewers watch. Changes reach open apps within 5 seconds.

**Rolling back**: images are kept for a week, so on the server
`./remote-deploy.sh <an earlier commit>` puts that one back (its app files stay as they are;
re-run that commit's workflow to get both).

**Looking at it**: `docker compose ps`, `docker compose logs -f bridge` (or `web`; HTTPS and access logs are the edge proxy's), and
`curl -s 127.0.0.1:8765/healthz`. Logs are capped at 50 MB per container. For a check from
outside, point an uptime monitor at `https://drone.trevorharvey.com/`.

## 4. Keys and security

**What's secret where**

- `ANTHROPIC_API_KEY`: only in `/srv/tdot/.env` (chmod 600), passed to the bridge. Never in
  the app or the repo. Make a key for production and set a monthly spend limit in the
  Anthropic console. Each pilot may ask for `COMPOSE_PER_HOUR` missions in words an hour.
- The deploy key and the server's address: only in GitHub's `production` environment.
- `CESIUM_ION_TOKEN` and `GOOGLE_MAPS_API_KEY`: in `/srv/tdot/.env`, not built into the app.
  The map isn't drawn until a login, and the bridge hands the keys to the browser with it, so
  visitors who aren't logged in never get them. Logged-in users' browsers do (the browser
  fetches the tiles itself), so still restrict them:
  - Google Cloud Console → the key: **Application restrictions → Websites**:
    `https://drone.trevorharvey.com/*`; **API restrictions**: Map Tiles API only. Set a
    budget alert (3D tiles are billed per session) and, if you like, a daily quota.
  - Cesium ion → Access Tokens: a token for production with only the scopes it needs
    (`assets:read`, `geocode`), the assets it uses, and **Allowed URLs**
    `https://drone.trevorharvey.com`.
  - Keep separate keys for local development (restricted to `http://localhost:5173/*`).

**What's reachable from outside**: 22 (SSH, keys only), 80 (redirects to HTTPS) and 443. The
bridge only through `/ws`; its `/healthz` and PX4 only on the server.

**The bridge**: only accepts browsers from `https://DOMAIN` (`ALLOWED_ORIGINS`), so another
site can't use a visitor's browser to talk to it; scripts without a browser still need a
user's login. Passwords are scrypt hashes, sessions are random tokens stored hashed, and five
wrong passwords lock a name for 5 minutes.

**Headers** (tdot-web's Caddyfile): HSTS, no framing, no sniffing, a strict referrer policy and a
content security policy that only lets the page load from itself, Cesium ion, Google's tiles,
Bing (Cesium's base map) and OpenStreetMap. It has to allow `'unsafe-eval'`: Cesium's info box
uses Knockout, which compiles its bindings at runtime; scripts still only come from the site.
If a new map source is added to the app, add its host to `connect-src` there.

## 5. Backups

`data/tdot.db` holds the users, sessions, saved and scheduled missions and the history.
`backup.sh` makes a consistent copy with SQLite's own backup (the database is in WAL mode,
so copying the file while the bridge runs can give a broken copy), checks it, and stores it
with the sim config and drone homes as `backups/tdot-<time>.tar.gz`, keeping `KEEP_DAYS`.

```bash
crontab -e      # as deploy:
15 3 * * * /srv/tdot/backup.sh >> /srv/tdot/backups/backup.log 2>&1
```

**Off the server**: a backup on the same disk doesn't survive losing the VPS. Create an OVH
Object Storage container (S3-compatible), install rclone (`apt install rclone`), set up a
remote for it (`rclone config`, provider S3 / "Other", OVH's endpoint and keys), and set
`RCLONE_REMOTE=<remote>:<container>` in `.env`. Each backup is then copied there too, and
old ones are deleted there after `KEEP_DAYS` as well.

**Restoring**:

```bash
cd /srv/tdot
docker compose stop bridge px4-1 px4-2 px4-3
mkdir -p /tmp/restore && tar -xzf backups/tdot-<time>.tar.gz -C /tmp/restore
docker run --rm -v "$PWD/data:/config" -v /tmp/restore:/restore alpine \
  sh -c 'rm -f /config/tdot.db-wal /config/tdot.db-shm && cp /restore/* /config/'
docker compose up -d && docker compose up -d --force-recreate --no-deps px4-1 px4-2 px4-3
```

Try a restore once on a spare machine (or locally) so you know it works before you need it.
