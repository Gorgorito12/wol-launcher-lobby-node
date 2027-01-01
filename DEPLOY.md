# wol-launcher-lobby-node — deployment

Self-hosted Node.js + Fastify backend for the AoE3 Mod Launcher
multiplayer lobby. Replaces the original Cloudflare Worker
(`wol-launcher-lobby-worker`) with a single VM you control.

## Pre-flight: DuckDNS subdomain

The backend needs HTTPS for Discord OAuth callbacks to work cleanly,
and HTTPS needs a domain. DuckDNS gives you one for free:

1. Visit <https://www.duckdns.org> → sign in with GitHub.
2. In the "domains" box, type the subdomain you want
   (e.g. `wol-lobby`) and click **add domain**.
3. In the "current ip" field, type your Oracle VM's public IPv4
   (`129.213.62.16` in our case) and click **update ip**.
4. Note the **token** at the top of the page — needed for renewals.

Verify resolution:

```bash
dig +short wol-lobby.duckdns.org
# should print 129.213.62.16
```

## On the Oracle VM

```bash
# 1. Install Node 20 + nginx + certbot
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo bash -
sudo apt-get install -y nodejs nginx certbot python3-certbot-nginx \
    build-essential   # needed to compile better-sqlite3

# 2. Create the service user + data dir
sudo useradd --system --home /var/lib/wol-lobby --shell /usr/sbin/nologin wol-lobby
sudo mkdir -p /var/lib/wol-lobby
sudo chown -R wol-lobby:wol-lobby /var/lib/wol-lobby

# 3. Drop the repo at /opt/wol-lobby (clone or scp)
sudo mkdir -p /opt/wol-lobby
sudo chown $USER /opt/wol-lobby
# … copy or git clone this folder into /opt/wol-lobby …
cd /opt/wol-lobby
npm install --omit=dev          # better-sqlite3 will compile here

# 4. Configure env
cp .env.example .env
# Edit .env. The values that matter:
#   - HOST=127.0.0.1                          (Fastify listens local; nginx proxies in)
#   - PORT=8080
#   - DB_PATH=/var/lib/wol-lobby/lobby.db
#   - (optional) REPLAY_S3_ENDPOINT / REPLAY_S3_REGION / REPLAY_S3_ACCESS_KEY /
#     REPLAY_S3_SECRET_KEY / REPLAY_BUCKET — the competitive-recordings bucket.
#     See "Replay storage" below; leave empty to run without recordings.
#   - PUBLIC_BASE_URL=https://wol-lobby.duckdns.org
#                                              (Match the Redirect URI registered in Discord exactly.)
#   - JWT_SIGNING_KEY=$(openssl rand -hex 32)   ← FIRST SETUP ONLY. See the warning below.
#   - DISCORD_CLIENT_ID=...                   (from discord.com/developers/applications)
#   - DISCORD_CLIENT_SECRET=...
#   - (optional) GLOBAL_CHAT_MSGS_PER_MIN / GLOBAL_CHAT_HISTORY /
#     GLOBAL_CHAT_MAX_CONNECTIONS — global-chat limits; omit to use the
#     defaults (20 msgs/min · 100 history · 60 connections). See .env.example.
sudo chown wol-lobby:wol-lobby .env
sudo chmod 600 .env

# 5. Install the systemd unit
sudo cp systemd/wol-lobby.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wol-lobby
sudo systemctl status wol-lobby --no-pager   # should be active (running)
journalctl -u wol-lobby -n 50 --no-pager     # check startup logs

# 6. Smoke-test from the VM itself (no nginx yet)
curl http://127.0.0.1:8080/health
# → {"ok":true,"version":"0.1.0", ... }
```

> **⚠ NEVER CHANGE `JWT_SIGNING_KEY` ON A RUNNING SERVER.** It is set once, at first setup, and
> left alone. Every player's session is a token signed with it, and the server checks against ONE
> key (`src/lib/jwt.ts`, no previous-key fallback). Change it and every session in every launcher
> is dead at once: the global chat answers `invalid_token`, presence and the chat go blank, and
> every player has to sign in with Discord again. (From v1.0.16b the launcher signs the player out
> with a message when that happens; older launchers just sit on "Connecting…" until the player
> signs out by hand.) It also changes `IP_HASH_SECRET` when that is empty, since the hash is
> derived from the key — set `IP_HASH_SECRET` explicitly if you ever must rotate.
>
> Back `.env` up before editing it (`sudo cp .env .env.bak.$(date +%F)`): `sed -i` and `nano`
> keep no copy, and a key that is lost cannot be recovered from anywhere else.

### A restart no longer empties the rooms

The key that `/join` answers with lasts 12 hours from its last use instead of being spent at the first
hello. Launchers up to 1.2.0i send the same one when they reconnect, so until this version every guest
was thrown out of their room by a deploy or by a connection that dropped for a second. Guests already in
a room when THIS version goes up entered with a spent key and are still thrown out, this once.

### Sessions renew themselves (`POST /auth/refresh`)

A session token still lasts **7 days** (`SESSION_TTL_SECONDS`, `src/lib/jwt.ts`). Until this route,
nothing renewed it, so every player who stayed signed in was signed out 7 days after his last Discord
sign-in — usually noticed at the next reconnect, and a deploy reconnects everybody at once, which
looked like a mass logout. Now the launcher trades a token with **under three days left** for a fresh
one (`src/auth/session.ts`):

- `POST /auth/refresh` with `Authorization: Bearer <token>` and no body answers **200** with the same
  body as a completed sign-in (`token`, `expires_at`, `user`, `config`). The new token carries the
  player's current Discord name and the time of his ORIGINAL sign-in (claim `sat`).
- **401** for no token / expired / another key / garbage (a dead token is never revived), **403
  `user_banned`** for a banned account.
- **403 `session_too_old`** once the Discord sign-in is **90 days** old (`SESSION_MAX_AGE_SECONDS`). Not
  a 401 on purpose: the launcher signs out on a 401, and the token it holds still runs out its 7 days
  — so a session lasts at most ~97 days, then the player signs in with Discord again. A token minted
  before this existed has no `sat` and counts from its `iat`.
- Rate limit `refresh-u`: 6 a minute, 60 a day per user. The launcher asks at most every 30 minutes
  while a renewal is due, so honest use is one request every few days.
- Launchers without the renewal client keep signing in every 7 days; nothing breaks for them.
- **Nothing to configure.** Deploy is the usual update. Check it after the restart:

```bash
curl -s -X POST https://wol-lobby.duckdns.org/auth/refresh                 # -> 401 unauthorized
curl -s -X POST https://wol-lobby.duckdns.org/auth/refresh      -H "Authorization: Bearer <a token from launcher-config.json>"        # -> 200 with a new token
```

**Why a session ended, from the journal.** A route that needs a user and answers 401 to a request that
SENT a token logs `session token refused` with the reason: `expired` (the lifetime ran out),
`bad_signature` on a token whose `exp` is still ahead (the signing key changed — see above),
`malformed` or `bad_payload` (not a token at all). The client still gets the same `unauthorized` for
every cause. The WebSocket hellos (`/global/ws`, the room socket) do not log their refusals yet.

```bash
journalctl -u wol-lobby --since "2 days ago" | grep -E "session token refused|session renewed|session renewal refused"
```

## nginx + Let's Encrypt

```bash
# 1. WebSocket upgrade map (only needed if not already present)
echo 'map $http_upgrade $connection_upgrade {
    default upgrade;
    ""      close;
}' | sudo tee /etc/nginx/conf.d/upgrade-map.conf

# 2. Place the site config
sudo cp nginx/wol-lobby.conf /etc/nginx/sites-available/wol-lobby.conf
sudo sed -i 's/CHANGE-ME.duckdns.org/wol-lobby.duckdns.org/g' \
    /etc/nginx/sites-available/wol-lobby.conf
sudo ln -s /etc/nginx/sites-available/wol-lobby.conf \
    /etc/nginx/sites-enabled/wol-lobby.conf
sudo nginx -t && sudo systemctl reload nginx

# 3. Mint the cert (port 80 must be reachable from the internet)
sudo certbot --nginx -d wol-lobby.duckdns.org
# → answer the email prompt, accept the T&C, agree to redirect
# certbot rewrites the nginx config in-place with the cert paths
# and adds a renewal cron under /etc/cron.d/.

# 4. Verify HTTPS from outside the VM
curl https://wol-lobby.duckdns.org/health
```

## Oracle Cloud Security List

Make sure UDP/TCP for the public endpoints are open:

| Port  | Proto | Why |
|-------|-------|-----|
| 80    | TCP   | Let's Encrypt HTTP-01 challenge + redirect |
| 443   | TCP   | HTTPS (REST + WebSocket) |
| 7777  | UDP   | (unrelated; only needed if you also run n2n supernode) |

Add inbound rules in: Console → Networking → VCN → Security Lists →
Default → Add Ingress Rules.

## Point the launcher at the new backend

Edit the default in `Models/LauncherConfig.cs`:

```csharp
public string LobbyBaseUrl { get; set; } = "https://wol-lobby.duckdns.org";
```

Republish (`build-release.ps1`) — every fresh launcher install hits
the new backend. Existing users with the old default still point at
the Cloudflare Worker until they update OR the `MigrateLobbyBaseUrl`
heuristic catches the old URL (you can extend that list to include
the old Worker URL so it auto-rewrites to the new one on next launch).

## Before you deploy: check it parses

The service runs TypeScript directly through `tsx`, with no build step — which means
**nothing checks the code until the process starts**, and a syntax error there does
not produce an application error. The module fails to load, the process exits before
it can listen, and nginx answers **502 to every request with nothing in the app log,
because the app never ran.** That has happened once, from a single stray newline
inside a regex literal in `env.ts`.

```bash
node scripts/syntax-check.mjs src scripts
```

It needs no dependencies. On a Windows machine with no Node installed, VS Code's
Electron is one:

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe" scripts/syntax-check.mjs src
```

`lib/errors.ts` always reports one failure — a constructor parameter property, which
Node's strip-only mode refuses by design. Ignore that one; anything else is real.

With the dependencies installed, `npm run typecheck` and `npm test` are stricter and
should be preferred. The check above is the one that works when they are not.

## Updating (redeploy after a code change)

The service runs the TypeScript directly via `tsx` — there is **no build
step**. To ship a change that's already on GitHub:

```bash
cd /opt/wol-lobby
git pull
# Only if package.json changed (new/updated deps):
#   npm install --omit=dev
# Migrations need NO step of their own: src/index.ts runs db.migrate() on every
# start, inside a transaction, and records each file in the _migrations table so
# a re-run is a no-op. The restart below applies anything new under migrations/.
sudo systemctl restart wol-lobby
sudo systemctl status wol-lobby --no-pager   # → active (running)
curl http://127.0.0.1:8080/health            # → {"ok":true, ...}
```

### Game Rules on the server (migration 0033, 2026-11-18)

`lobbies.game_rules` (0 Standard … 7 King of the Hill) is applied by the restart like every
migration. It is additive: older launchers send nothing and get 0, which is what they launched.
A ranked, tournament or quick-match room is always 0 (`src/lobbies/gameRules.ts`). Nothing to
configure. The room's embed gains a "Rules" field only when the rules are not Standard.

### Private ratings, watching a match, tournament visibility (2026-11-18)

Migration **0034** (`users.rating_private`) is applied by the restart; everybody starts shown.
All additive, so **deploy the server first**:

- `POST /me/rating-visibility { show_rating }` — the launcher's "Show my ELO". Off, the player
  leaves the public ladder and nobody else sees his number anywhere (`src/elo/ratingPrivacy.ts`,
  an in-memory set loaded at start). **Never set the column with the CLI**: the running server
  would not see it until its next restart.
- `GET /lobbies/:id/live` — a room as somebody outside it may see it (members with public
  ratings, and the stored result for 24 h after it closes); `live_view: true` in `GET /lobbies`
  and `GET /tournaments` says it exists. A private tournament's room is a 404 to a stranger.
  `GET /lobbies/:id/live/chat` is the room's chat for that tournament's owner and co-organisers
  only.
- `POST /tournaments/:id/visibility` and `POST /tournaments/:id/invite-code` — the OWNER only;
  the visibility only before the bracket is drawn. `visibility_editable: true` in the list.
- Creating a room on a full server answers 409 with code **`server_full`** (same message).
- The places a NEW tournament may offer follow `MAX_ACTIVE_GAMES` (the largest power of two not
  above it, 4-64): 16 by default. **For 32 or 64 places set `MAX_ACTIVE_GAMES=32` or `64`**; an
  existing bigger tournament keeps its size.

### Points at stake, badge progress, the active table, tournament performance (2026-11-18)

Migration **0035** (`match_participants.win_expected`, `rd_before`, both nullable) is applied by
the restart. Older matches simply have no "why these points" line and use RD 0 in a performance.

- **Points at stake**: `room_stake` frames (only to launchers that announce the `room_stake` hello
  feature) and `mm_stake` after `mm_found`. Computed by the same function that rates the match
  (`src/elo/outcome.ts`). Additive: an older launcher never asks for them.
- **Badge progress**: `next_badge` in the standing. Additive.
- **Tournament performance**: `performance` on each entrant of the tournament detail, once his run
  is over. Additive.
- **The public table lists ACTIVE players only.** Settings: `LADDER_HIDE_INACTIVE` (default
  `true`), `LADDER_INACTIVE_DAYS` (60; 30 until 2026-12-21), `LADDER_INACTIVE_DAYS_TEAM` (the same). **The day this goes live
  every place and every badge shifts** (the table shrinks to the players with a rated match in the
  last 60 days), and the badges of the inactive disappear. Release the launcher a day or two FIRST:
  an older launcher still works, but it explains nothing (no "off the table" card, no hidden count).
  To undo it at once without a deploy: `LADDER_HIDE_INACTIVE=false` and restart.

### The launcher redesign (design_base_launcher_2): what this server adds, and the order

Code only: no dependency, no migration (`started_at` is migration 0021, already applied), no
nginx edit. Every field is added beside the old ones and the one new route answers 404 on an
older server, so **deploy the server first**; launchers already in players' hands ignore all of it.

1. **The server.** It brings:
   - `GET /lobbies/radmin` (signed-in only, `Limits.HostRadminUser`): each public room host's
     Radmin address, for the rooms list's per-host ping. Without it the launcher draws no PING
     column at all.
   - `started_at` on an in-game room ("In game · 14 min") and `tournament_id` on the room of a
     bracket match (its header).
   - `my_entries` in `GET /tournaments` for a signed-in caller ("your turn" in the list), and
     `max_capacity` and `owner_name` on tournaments.
   - `sent_invites` in `GET /teams/mine` (My teams' invitations a captain sent).
   - Tournaments of 32 and 64 places (`src/tournaments/capacity.ts`).
2. **Before the first tournament of 32 or 64**, raise `MAX_ACTIVE_GAMES`: their first rounds open
   16 and 32 rooms at once (see "How many rooms the server allows").
3. **Then the launcher.** Against an older server it hides what needs the new data: no PING
   column, 16 places at most, no sent-invitations block, the plain header in a bracket room.

One thing to watch: an older launcher shown a tournament of 32 or 64 places created from a new
one. Its bracket is laid out from the matches it receives, so it should draw, but nobody has
looked at one past 16 places. Until most players have updated, keep such tournaments for a group
that has.

Most launcher-feature backends are **code-only** changes: no new deps, no
migration, no nginx edit — `git pull` + `systemctl restart` is the whole
deploy. The `matches_changed` frame is one: whenever a match is stored or its result,
rating or civilizations change, `notifyMatchesChanged` (`src/matches/rest.ts`) clears the
stats memos and tells every launcher on `/global/ws`, batched per second, so the Rooms
block, the ranking, Ranking › Matches and the history refresh within seconds instead of
on their next minute (or the next tab switch). Launchers older than v1.0.16b ignore it. Example: the recent multiplayer features — **host migration**,
the **abort-grace window**, **kick** (`handleKick`) and the per-player ping
plumbing (`set_radmin_ip` → `member_net`) — all live in
`src/lobbies/LobbyRoom.ts` + `src/lobbies/rest.ts` over the existing
`/lobbies/:id/ws` route, so they shipped with nothing but a pull + restart
(deploy them **together with the matching launcher** — the new WS frames are
ignored by old clients). The **room of teams** (shuffle, swap, changing an open
room; last section) is the same kind, and its frames are not even sent to a
launcher that does not announce `room_edit`. Another example: the **global chat** is a WebSocket
room at `/global/ws`
held in memory (`src/global/GlobalChatRoom.ts`); it rides the existing
nginx `location /` upgrade block, so nginx is untouched, and its limits
are env knobs (`GLOBAL_CHAT_*`, all optional with defaults). To confirm a
WS route is live after a restart:

```bash
curl -i -N -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  http://127.0.0.1:8080/global/ws
# → HTTP/1.1 101 Switching Protocols   (404 = route not deployed)
```

### Did the migrations land, and how do I go back?

The startup line is the first answer, and the table itself is the second — neither was written
down here before, which is awkward on a deploy that carries migrations:

```bash
journalctl -u wol-lobby -n 50 --no-pager | grep migrate
#   → [migrate] applied: 0021_founding.sql, 0022_crash_evidence.sql
sqlite3 /var/lib/wol-lobby/lobby.db \
  "SELECT filename, applied_at FROM _migrations ORDER BY filename DESC LIMIT 5"
```

**Going back is `git checkout <sha>` + `systemctl restart`, and it is safe as long as the
migrations in between were ADDITIVE** — every one so far has been. A column that is NULLable or
carries a default is simply ignored by the older code, so there is nothing to undo and no
down-migration to write. What you must not do is restore a database backup over a schema the
running code has already migrated past, or the `_migrations` table and the schema disagree.

The one thing a rollback leaves behind is rows the older code has no name for — a match with
`decided_by = 'founded'`, say. Those survive: the replay reads them by `rated`, and every late
correction path refuses anything but `unrated_reason = 'no_decided_result'`, so an unknown value
is inert rather than dangerous.

## Discord room announcements: which mods each webhook shows

Each webhook in `DISCORD_WEBHOOK_URL` has its own mod filter in `DISCORD_WEBHOOK_MOD_IDS`, one
slot per webhook **in the same order** — the same positional rule as `DISCORD_PLAYERS_ROLE_ID`.
A slot is a mod id or several joined with `+`; an empty slot or `*` is every mod. **A webhook with
no slot announces every mod**, so a webhook appended to the END of `DISCORD_WEBHOOK_URL` later
shows everything without touching the filter. Unset, every webhook announces every mod.

| `DISCORD_WEBHOOK_MOD_IDS` with three webhooks | webhook 0 | webhook 1 | webhook 2 |
|---|---|---|---|
| (unset) | every mod | every mod | every mod |
| `wol,wol` | WoL | WoL | every mod (no slot) |
| `wol,*,wol+improvement-mod` | WoL | every mod | WoL + Improvement Mod |

To keep the webhooks registered today on Wars of Liberty only, put one `wol` per current webhook:
`DISCORD_WEBHOOK_MOD_IDS=wol,wol,…`. **Insert a new webhook in the middle and the filters shift
onto the wrong channels** — append it. The filter is applied once, in `announceLobbyCreated`
(`src/lobbies/discordAnnounce.ts`); a webhook that skipped a room never got a message, so the
live edits and the close leave it alone. Rooms a webhook skips are still created and still show
in the launcher (the in-app toast is not a webhook).

The startup log lists each webhook (its public id, never the token) with its filter:

```bash
journalctl -u wol-lobby -n 50 --no-pager | grep "Discord announce"
#   → {"webhook":0,"webhookId":"…","mods":["wol"]} Discord announce: webhook mod filter …
```

## Continuous ladder and rating rules

There are **no seasons** any more: one continuous ladder per mode (1v1, and teams for 2v2 + 3v3)
that never resets. The rules, and where each one lives:

- **Glicko-2, Lichess-style** (`src/elo/glicko2.ts`, our own implementation — the npm `glicko2`
  package always added a rating period per match and could not rate a team by its mean). τ 0.75;
  a new player starts at 1500 / RD 500 / volatility 0.09; RD stays within [45, 500], volatility
  at most 0.1. **Uncertainty grows with time without playing**: before each match the deviation
  is grown by 0.21436 rating periods per idle day (φ* = √(φ² + t·σ²)), and no extra period is
  added per match. The rating never drops below **400**, and one match never moves it by more
  than **±700**.
- **Placement** (`src/elo/placement.ts`): 10 rated matches in 1v1, 5 in teams, against anyone,
  counting the ones already played. Until then a player is listed at the end of the table with
  his progress, with no position and no badge.
- **A rating still being placed goes to its owner only** (`src/elo/placementPrivacy.ts`): every
  payload that carries another player's number withholds it while he is placing on that ladder —
  the rooms list's host, presence, `room_state` (built per recipient), `member_joined`, the
  placement rows of `/stats/community`, `/matches/elo/:id` for anybody but him, the participants
  of the history / `GET /matches` / `recent_matches`, and `match_reported` + the host's response
  (one frame per recipient). The progress stays public. A room with anybody placing on its ladder
  sends no odds (`hidden_reason: 'placement'`). Decided by the CURRENT state, so finishing
  placement shows his old matches too. Keys are OMITTED, never null, where launchers read plain
  numbers. **Deploy the server only after the launcher release that handles it**: an older
  launcher (up to 1.0.16f) draws "0?" on every placement row of the Ranking, his own included, and
  shows no number elsewhere; `MIN_LAUNCHER_VERSION` does not prevent it (stats stay open). Frame-level
  check: `npx tsx scripts/test-placement-privacy.ts`.
- **The ladder's PEAK column** (`src/stats/ratingPeaks.ts`, called from `ladder()`): every row of
  `leaderboard` and `leaderboard_team` in `/stats/community` carries `rating_peak` and
  `rating_peak_at` — the same figure and date as the peak on that player's profile, because it is
  the profile's own `peakAndLow` over the same rated matches and unrevoked refunds (null where the
  player has none). Two queries per page, inside the 60-s stats cache. Additive, so either order of
  deploy is safe: an older launcher ignores the fields, and a newer one draws the column only when
  some row has a peak. Check against a real database: `npx tsx scripts/test-rating-peaks.ts`.
- **Teams, team against team**: each player is rated with his team's mean rating against the
  other team's mean and combined deviation (root mean square); his own deviation decides how far
  he moves.
- **Teams chosen in the room**: in a 2v2/3v3 each player picks Team 1 or Team 2 (the host may move
  anybody). A competitive room cannot start until it is full, every player has a team and the
  teams are even — the team checks apply only when every launcher in the room understands them.
  A recording whose sides differ from the room's is stored `teams_mismatch`.
- **Anti-farm** (`src/elo/antifarm.ts`): consecutive wins of the same side over the same opponent
  (the exact same matchup in teams) are worth 100 % for the 1st and 2nd, then 90 % … down to 20 %
  from the 10th, for BOTH players. Back to 100 % when the other side wins; +10 % per full 24 h
  without the pair playing. Also during placement; never in tournaments.
- **New accounts** (`src/elo/newAccount.ts`): an account younger than 7 days, a match shorter
  than `NEW_ACCOUNT_SHORT_MATCH_SECONDS` (default 600) and an opponent on the same network
  → stored `new_account_short`, not rated.
- **Refunds on a cheating ban**: `player:ban --refund` gives every opponent back the points he
  lost to the banned player, one notice per player and ladder, never naming him.
- **Inactive**: 30 days without a rated match on a ladder. The player keeps his place and is
  flagged `inactive`.
- **Monthly highlights** (`src/stats/highlights.ts`): on the launcher's Rooms page, and posted to
  Discord early on the 1st (month boundary 06:00 UTC) by a lazy trigger — no timer.

### Deploying it (once)

1. Deploy as usual (`git pull`, restart). Migrations 0025-0029 apply themselves; 0025 copies Season
   1 into the new `player_ratings` table as an **interim** ladder so nothing looks broken.
2. Look at what the new rules do to the ladder, on a snapshot:
   ```bash
   sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts elo:recompute
   ```
   It prints the 25 biggest movers per ladder, how many players end up ranked and in placement,
   and how many matches anti-farm discounted. **Expect many players to go back into placement**:
   nobody with fewer than 10 rated 1v1s (5 team) is ranked any more.
3. Apply it with the service stopped — the replay runs in one transaction, and a report landing in
   the middle would be rated against a half-built ladder:
   ```bash
   sudo systemctl stop wol-lobby
   sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts elo:recompute --apply
   sudo systemctl start wol-lobby
   ```
4. Run `elo:recompute` once more (dry run): it must print "(no rating moved)" on both ladders.

### Rolling back

`season_ratings` is frozen by 0025 (nothing reads or writes it; a guard test fails if anything
does) and still holds Season 1 as it was. An older build reads it, so a rollback is: check out the
previous commit, restart, and run that build's own `elo:recompute --apply` so it rates everything
stored meanwhile. **Mind that an older build starts Season 2 on 1 December 2026** — roll forward
before then, or accept the reset it brings.

### Configuration

| Variable | Default | What |
|---|---|---|
| `IP_HASH_SECRET` | derived from `JWT_SIGNING_KEY` | secret for the one-way IP hashes |
| `NEW_ACCOUNT_SHORT_MATCH_SECONDS` | 600 | "very short" for the new-account rule and the alerts |
| `ALERT_FARM_STREAK` | 5 | alert after this many wins in a row by the same side |
| `ALERT_SHORT_MATCHES` / `ALERT_SHORT_WINDOW_DAYS` | 3 / 7 | alert after this many short matches of a pair in the window |
| `DISCORD_ADMIN_WEBHOOK_URL` | (none) | operator-only channel for alerts; nothing is posted without it |
| `DISCORD_HIGHLIGHTS_WEBHOOK_URL` | first `DISCORD_WEBHOOK_URL` | where the monthly highlights go |
| `DISCORD_HIGHLIGHTS_LANG` | `es` | `es`, `en` or `both` |
| `HIGHLIGHTS_POST_WINDOW_DAYS` | 3 | a month is posted only within this many days after it ends |

### IP hashes and privacy

For the new-account rule the server keeps, per room, an HMAC of the address each member connected
from (`lobby_member_ips`, and a copy on `match_participants.ip_hash`). The raw address is never
stored; the hash is meaningless outside this server; rows older than 30 days are pruned inline (no
timer). `admin.ts match:show` says whether two players of a match shared a network and never prints
the hash. The address is read from `X-Real-IP` (set by nginx to `$remote_addr`), never from the
first entry of `X-Forwarded-For`, which a client controls.

### Alerts

When a match is stored the server checks the pair behind it: a long run of wins by the same side
(counted raw, without the daily recovery — one win a day is never slowed by the factor, and this is
what catches it) or a string of very short matches. Each new alert is a warn line in the journal,
a row in `admin_alerts` and, if configured, a message to `DISCORD_ADMIN_WEBHOOK_URL`.
`alerts:list`, `alerts:ack <id>` and `alerts:scan` (history, writes nothing) manage them. Nothing
here changes a rating.

### Monthly highlights

Posted once per month, early on the 1st, the first time the server starts, stores a match or
recomputes the community stats after the boundary (within `HIGHLIGHTS_POST_WINDOW_DAYS`). A month
that ended before migration 0029 ran is never posted on its own. `highlights:show [YYYY-MM]` prints
a month and its message; `highlights:post [YYYY-MM] [--force] --apply` posts it by hand.

What `/stats/community` sends in `monthly_highlights` (each null when nobody qualifies): biggest
climb and best streak per ladder, most matches, and — launcher only, not in the Discord post —
most wins (a tie goes to fewer matches), best win rate (at least 10 rated matches in the month),
civilization of the month (per mod and civ, at least 3 picks) and biggest upset (side averages
before the match; every participant past placement). Nothing needs a migration: the civilization
and the mod come from `match_participants.civ` and `matches.mod_id`.

The top five of every one of those (`leaders`) are served apart, by `GET /stats/highlights` —
the launcher's Ranking › Highlights view, fetched only when it opens. It shares the five-minute
memo with `/stats/community` (one computation for both) and has its own rate-limit scope,
`statsh` (20/min · 600/day per IP). `/stats/community` sends the singular fields only, which are
the first entry of each list.

### `scripts/reset-elo.ts` is retired

It refuses to run. To correct ratings, use the operator commands.

## Reading the match confirmations

> These queries need the `sqlite3` CLI, which is **not** installed by default —
> nothing in the service uses it. `sudo apt install -y sqlite3` once, if you want
> them.


Only the host reports a result; the other player's launcher reads its own recording
and sends that too, as **evidence only** — it gates nothing. The point of collecting
it is to answer, with real numbers rather than a guess, whether requiring the two to
agree would ever be viable.

```bash
sqlite3 /var/lib/wol-lobby/lobby.db "
  SELECT CASE
           WHEN c.user_id IS NULL          THEN 'no confirmation'
           WHEN c.result = 0.5             THEN 'guest could not read it'
           WHEN p.result = 0.5             THEN 'host could not read it'
           WHEN (c.result >= 0.999) = (p.result >= 0.999) THEN 'agree'
           ELSE 'DISAGREE'
         END AS verdict,
         COUNT(*)
  FROM matches m
  JOIN match_participants p ON p.match_id = m.id AND p.user_id <> m.host_user_id
  LEFT JOIN match_confirmations c
         ON c.match_id = m.id AND c.user_id = p.user_id
  GROUP BY verdict;"
```

**"no confirmation" is the number that decides it.** If most matches have one, the
readings can be required to agree; if most do not — the guest closed the launcher,
or their game was not recording — requiring agreement would stop counting the very
matches it was meant to protect.

A `DISAGREE` is worth looking at one by one. Two honest recordings of the same match
cannot contradict each other: the trailer names winner and loser by absolute slot.

**Were they even reading the same match?** That is what the game fingerprint answers,
and it is also the query that settles whether the host clock can be trusted across
machines — the seed must be shared (both sides generate the same map from it), the
clock is only assumed to be:

```bash
sqlite3 /var/lib/wol-lobby/lobby.db "
  SELECT CASE
           WHEN m.game_seed IS NULL OR c.game_seed IS NULL THEN 'no fingerprint'
           WHEN m.game_seed <> c.game_seed                 THEN 'DIFFERENT GAME'
           WHEN m.game_host_time = c.game_host_time        THEN 'same game, clock matches'
           ELSE 'same game, clock differs'
         END AS verdict,
         COUNT(*)
  FROM match_confirmations c
  JOIN matches m ON m.id = c.match_id
  GROUP BY verdict;"
```

If **`same game, clock differs`** never appears, `game_host_time` is common to both
sides and may be promoted into the comparison in `tieConfirmations` — it is recorded
but deliberately excluded from the verdict until then. If **`DIFFERENT GAME`**
appears, somebody's launcher picked the wrong recording, which is the whole reason
this fingerprint exists.

The same lines are in the service log as they happen:

```bash
journalctl -u wol-lobby | grep 'match confirmation compared'
```

## Replay storage (Oracle Object Storage)

Recordings (`.age3Yrec`) of **competitive** matches live in a private S3-compatible bucket.
**The bytes never pass through this server**: the launcher of the player who reported the match
asks `POST /replays/upload-url` for a presigned PUT, uploads straight to the bucket, and calls
`POST /replays/confirm`, which HEAD-checks the object and only then records it on the match
(`matches.replay_key`, migration 0030). Any signed-in player gets a 10-minute download link from
`GET /matches/:id/replay-url`. Every match list (the history, `/stats/community`'s
`recent_matches` and `GET /matches`) carries `has_replay`, `replay_expires_at` and
`replay_size_bytes` from one rule, `replayView` in `src/replays/rules.ts`: a recording expires
365 days after its upload (`REPLAY_RETENTION_DAYS`, which must match the bucket's lifecycle
rule), and a match whose key was cleared still reads as expired because `replay_uploaded_at`
is kept.

`GET /matches` (public, `MatchesBrowseIp` 30/min, 1500/day) is the launcher's Ranking › Matches
view: every community match, newest first, `?limit=` (default 30, max 50), `?q=` (a player
name, 2-32 characters), `?replay=1` (only matches with a live recording), `?mod=`,
`?sort=oldest` (oldest first), `?days=1|7|30` (a window ending now), `?kind=competitive|casual`
(from `lobbies.competitive`; a match whose lobby row is gone is in neither), `?decided=1`
(somebody won), and `?cursor=` (the previous page's `next_cursor`). It pages by keyset on
`(created_at, id)` and sends `total` on the first page only. An oldest-first cursor is bound to
that order — sent with the other one it is a `400 bad_cursor`. Every page carries
`filters: ["sort","days","kind","decided"]`, which is how the launcher knows this server applies
them: against a server without it, it hides those controls instead of pretending to filter.
**Deploy this before the launcher release that shows them.**

Rules the server enforces (`src/replays/rules.ts`, every one tested): the match must exist, have
been played in a competitive room, and the caller must be the one who reported it; the size is
declared up front, capped by `REPLAY_MAX_BYTES` (20 MiB) and **signed into the upload URL**, so
the bucket refuses any other size; a `sha256` that differs from the one the match was reported
with is refused; one recording per match.

Presigning is hand-rolled SigV4 (`src/replays/presign.ts`, pinned by AWS's published test
vector) rather than the AWS SDK: recent SDKs add checksum parameters to presigned PUTs that
Oracle's S3 layer refuses, and this way a deploy needs no new dependency.

### One-time setup in the Oracle console

1. **Bucket** `wol-replays`, Standard tier, **Private** (never public, no pre-authenticated
   requests), in the tenancy's home region. Note its **Namespace**.
2. **A dedicated user** (Identity → Domains → Default → Users) with only the *Customer secret
   keys* capability, in a group `wol-replays-writers`, and a root-compartment policy:
   ```
   Allow group wol-replays-writers to read buckets in tenancy where target.bucket.name = 'wol-replays'
   Allow group wol-replays-writers to manage objects in tenancy where target.bucket.name = 'wol-replays'
   ```
   The key inherits that user's permissions, so a leaked `.env` reaches this bucket and
   nothing else.
3. **Customer secret key** for that user → the Access key and the Secret (shown once).
4. **Lifecycle rule** on the bucket (Policies tab): Objects → Delete after **365** days. It needs
   `Allow service objectstorage-<region> to manage object-family in tenancy` (the console offers
   to add it). The download route HEAD-checks first, so an expired recording reads as "no
   recording" and the match stops offering it.

### Configuration

| Variable | Example | What |
|---|---|---|
| `REPLAY_S3_ENDPOINT` | `https://<namespace>.compat.objectstorage.us-ashburn-1.oraclecloud.com` | S3 compatibility endpoint (https, no trailing path) |
| `REPLAY_S3_REGION` | `us-ashburn-1` | region identifier, used in the signature |
| `REPLAY_S3_ACCESS_KEY` | | the customer secret key's Access key |
| `REPLAY_S3_SECRET_KEY` | | its Secret |
| `REPLAY_BUCKET` | `wol-replays` | bucket name |
| `REPLAY_MAX_BYTES` | `20971520` | largest recording accepted |

All five `REPLAY_S3_*`/`REPLAY_BUCKET` must be set, or the feature is off: the routes answer
`503 replays_disabled`, the launcher logs it and moves on, and nothing else changes. The service
log says which at startup (`Replay storage: bucket …` / `Replay storage: disabled`).

### Deploying it

```bash
cd /opt/wol-lobby && git pull                       # as ubuntu: the checkout is ubuntu's (no npm install needed)
sudo systemctl restart wol-lobby                    # migration 0030 applies itself
sleep 5; journalctl -u wol-lobby --since "2 min ago" --no-pager | grep 'Replay storage'
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts replay:selftest
```

`git pull` runs as the user that OWNS the checkout (`ubuntu` on this VM). `sudo -u wol-lobby git
pull` stops with *"detected dubious ownership"* — don't add a `safe.directory` exception to get
past it, pull as the owner. The `sleep` is there because `systemctl restart` returns before Node
has booted: grepping straight away finds nothing even when the line is about to be written.

**Editing `.env`:** if it was copied from `.env.example`, the five `REPLAY_*` lines are already
there, EMPTY. Fill those in rather than appending a second set — `grep -n '^REPLAY_' .env` shows
them. Keep the file `chmod 600` and owned by the user the service and the admin script run as.

`replay:selftest` uploads, reads back and deletes a tiny object under `selftest/` through
presigned URLs, exactly as a launcher would, and prints each status. A failure prints the
storage's own error (`SignatureDoesNotMatch` = wrong key/secret/region, `NoSuchBucket` = wrong
namespace or bucket, `NotAuthorizedOrNotFound` = the policy). `match:show <id>` prints the
recording a match has, if any.

### A match whose recording never arrived

Launchers keep a recording they could not upload and try again for 7 days (the server was
unreachable, the storage was off). A match reported before that existed — or one whose 7 days ran
out — can still be given its recording from the reporter's file:

```bash
# from your PC: copy the reporter's .age3Yrec to the VM
scp "Record Game 1.age3Yrec" <user>@<vm>:/tmp/match.age3Yrec

# on the VM: dry run first — prints the match, the players, the file's sha256 and the object key
sudo chmod 644 /tmp/match.age3Yrec
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts replay:attach <matchId> --file=/tmp/match.age3Yrec
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts replay:attach <matchId> --file=/tmp/match.age3Yrec --apply
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts match:show <matchId>
rm /tmp/match.age3Yrec
```

It refuses a casual (or unknown) room, a match that already has a recording, a file over
`REPLAY_MAX_BYTES`, and a file whose sha256 differs from the one the match was reported with —
that last one only `--force` overrides, after checking by hand (map, players, date) that it is the
right game. The upload is the launcher's: same object key, size signed into the PUT, HEAD-checked
before the match is updated, and `replay_uploader_id` is the reporter, on whose behalf it is.

## Backups

Recordings are not on the VM any more (they are in the bucket, which Oracle keeps). The rest of
the world fits in one folder:

```bash
sudo tar -czf wol-lobby-backup-$(date +%F).tar.gz \
    /var/lib/wol-lobby /opt/wol-lobby/.env
```

A nightly cron + scp to S3/B2/Drive is enough.

## Operating

```bash
sudo systemctl restart wol-lobby                 # restart the backend
journalctl -u wol-lobby -f                       # tail logs
sqlite3 /var/lib/wol-lobby/lobby.db 'SELECT COUNT(*) FROM users'
                                                  # peek into the data
```

## Operator commands

`scripts/admin.ts` is the tool for looking at and repairing rooms, matches, ratings and
players. **Dry run by default** — it prints what it would do and writes nothing until
`--apply`.

```bash
cd /opt/wol-lobby
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts help
```

Run it as the **service user**: as your own login user it can
read neither the service's `.env` nor the database. (`npm run admin -- <command>` is the same
thing, if you are already that user.)

```
status                                    rooms, today's matches, unrated breakdown
versions [<version>]                      launcher builds in use; with a version, what
                                          requiring it would cost
rooms:list [--stale]                      open rooms; --stale flags the suspicious ones
rooms:close <id>                          close it and release its members
rooms:prune --older-than <6h>             the same, in bulk
match:list [--unrated] [--since D] [--limit N]
match:show <id>                           participants, verdict, confirmations, elo
match:decide <id> --winner <player>       settle a stuck match, then replay the ladder
match:decide-team <id> --losers <a,b[,c]>
                                          rate a stored 2v2/3v3 from its recordings by
                                          naming the losing side, then replay the team ladder
match:void <id>                           stop it counting, then replay the ladder
elo:recompute                             rebuild every rating from the history under the
                                          current rules; run it alone to self-check
player:show <player>                      rating, placement, streaks, peak/low, refunds,
                                          ban state, stale memberships
player:history <player> [--limit N]
player:reset <player>                     forget one player's 1v1 rating (placement again)
player:ban <player> --reason "..." [--refund [--refund-since YYYY-MM-DD]]
player:unban <player> [--revoke-refunds]
player:unstick <player>                   clear rows that bar them from every room
refunds:list [--player <p>]               refunds given, and to whom
alerts:list [--all] [--kind K]            open operator alerts
alerts:ack <id>                           close one
alerts:scan [--days 30]                   look for both alert patterns; writes nothing
highlights:show [YYYY-MM]                 a month's highlights and its Discord text
highlights:post [YYYY-MM] [--force]       post them (with --apply)
season:show                               seasons were removed; prints a note
```

A player is matched by internal id, Discord username or display name; an ambiguous name
prints the candidates and refuses rather than guessing.

### What it cannot do

The server holds live state **in memory**: attached sockets, the room registry, the
global-chat ring and its mutes, and each room's Discord message. A script writes SQLite and
nothing else. So `rooms:close` frees the row, the slot and the members, but it cannot hang up
a socket that is still open or repaint the Discord embed — those wait for the sockets to drop
or for a restart. The usual ghost (a room created and never connected to) has no sockets at
all, and for that one the command is a complete fix.

Purging a message from global chat is not possible from here either. It never was: the ring
is memory-only, so a restart is still the only way.

### The corrections, and why they are safe

A rating update has no inverse and nothing snapshots a player's prior rating, so "undo this
match" cannot be subtracted. `match:decide`, `match:decide-team` and `match:void` instead
change the row and **replay the ladder** (both of them, 1v1 and team) from the whole match
history, in report order, with every ban refund in its place on the timeline. The result is the
ladder as though the match had always read the way it now reads. `match:decide-team` replays the
team ladder only, since a team match cannot move a 1v1 rating.

**Known on 2026-12-26: the live 1v1 ladder is NOT faithful.** The one-time `elo:recompute --apply`
of the continuous ladder was never run, so 99 1v1s stored up to 2026-10-02 still count as the old
engine rated them (`rated = 1 AND elo_factor IS NULL`). Any full replay moves about 29 players at
once, and the server does one by itself when it voids a crashed 1v1 or reverts a founded one.

That also repairs a corruption nothing else detects: if anything throws after rating
inside the late-reading path, the rollback there restores the match and participant rows but
**not** the rating rows — both players keep the points and the match becomes eligible to be
rated again. A replay cannot express that state.

**Check the tool before trusting it.** On untouched data a replay must reproduce the ratings
already stored:

```bash
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts elo:recompute
# → "(no rating moved)" under both ladders. Anything else means the
#   replay is not faithful; stop and work out why before using match:decide,
#   match:decide-team or match:void.
```

The dry run of a rating command does the real work on a `VACUUM INTO` snapshot and prints the
actual movement, ladder by ladder, so what you see is what `--apply` will do.

### Rating a team match by hand

`match:decide-team` is for a 2v2 or 3v3 that was stored but never rated because the launcher
could not read the sides (every player on team 0 with a 0.5, `unrated_reason = 'not_1v1'`),
and whose result you have **read out of the recordings yourself**. Name the losing side;
everyone else in the match is the winning side. It refuses, and writes nothing, unless the
match has 4 or 6 players and the losers are exactly half of them, all different and all in the
match. Otherwise it writes the sides and results, marks the match rated on the team ladder
(`rating_mode = 'team'`, `decided_by = 'operator'`) and replays the team ladder. **Dry-run it
first**: the dry run prints the real movement, and the 1v1 ladder must read
`(no rating moved)`; anything else is a build from before 2026-12-26, which replayed both. Like `match:decide`, it moves ratings only; a tournament bracket waiting
on that match does not advance.

```bash
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts match:decide-team <id> --losers "<p1>,<p2>"
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts match:decide-team <id> --losers "<p1>,<p2>" --apply
```

There is also a harness, which needs the dev dependencies:

```bash
npx tsx scripts/test-admin.ts        # PASS/FAIL per property, exit 1 on failure
```

### Bans now bite immediately

`users.is_banned` used to be read only at the OAuth callback, so a banned player kept using
their existing 7-day JWT — creating rooms, chatting and reporting matches for up to a week.
It is now checked on every authenticated request and on both WebSocket `hello` handlers
(close code `4009`). Their currently-open sockets stay up until they drop; everything they
try afterwards is refused.


## Requiring a launcher update

Sometimes a release has to be mandatory — a protocol change, a rating bug. `MIN_LAUNCHER_VERSION`
turns away launchers older than it, **from multiplayer only**.

```
MIN_LAUNCHER_VERSION=v1.0.14      # empty (default) = no requirement, check is off
```

Then `systemctl restart wol-lobby`. No rebuild.

**What is gated:** creating a room, joining one, and the room WebSocket (closed with `4010`).
**What is not:** reporting a match, the global chat, history, stats. Somebody who already played
can still report it, and somebody turned away can still ask why. Nothing outside multiplayer is
touched — mods, updates and single-player keep working, so a player is never left with a
launcher that does nothing.

### Check the cost before you set it

```bash
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts versions
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts versions v1.0.14
#   → "Requiring v1.0.14 would block 12 of 40 player(s) from multiplayer."
```

The launcher reports its build in `X-Launcher-Version`, and it is remembered per user
(`users.last_launcher_version`, migration `0009`), so this is who is really playing rather than
who once registered.

### The trap, and it is a bad one

**A client that reports no version fails the check on purpose** — it can only be a build from
before launchers reported one, which is exactly the population a minimum exists to exclude. So:

> **Never set a minimum above a version that has actually shipped and spread.** Set it before the
> first release that reports a version is out, and you lock out *everybody* at once. `versions`
> shows those clients as `(not reported — an older build)`.

Undoing it is one line and a restart, but the complaints arrive faster than you will read them.

### Version ordering

Tags carry a letter suffix: `1.0.5 < 1.0.5a < 1.0.5b < 1.0.6`. The comparison lives in
`src/lib/launcherVersion.ts` and **mirrors the launcher's own `TryParseSemVer`** — the two answer
the same question from opposite ends, and if they disagree a player is told they are up to date
and refused entry in the same breath. `npm test` pins the ordering.

## Competitive rooms, and the ladder gate

A room is created **competitive** or it is not, and only a competitive room's match can score.
The flag lives on `lobbies.competitive` (migration `0007`), is set once at creation and never
again, and the launcher only ever *asks* for it: `POST /lobbies` refuses `competitive: true` for
a mod outside `RANKED_MOD_IDS` **and for any size other than 2, 4 or 6 seats**, creating a
casual room instead and echoing what it actually made on the 201. That echo is what lets the
launcher explain the downgrade without holding its own copy of the ranked-mod list.

`RANKED_MOD_IDS` defaults to `*`: **every mod shares one ladder per mode** (1v1 and Teams), the
base game (`aoe3-tad`) included, and a mod added to the catalog is ranked the moment it exists.
A list of ids narrows it. Every check goes through `isRankedMod` in `src/elo/ratability.ts` —
before it existed, a literal `*` matched no mod at all and would have ranked nothing.

The size rule is not cosmetic: a competitive room's seat count is what NAMES its format —
2 is 1v1, 4 is 2v2, 6 is 3v3 — so a competitive room of 8 would leave a match whose format
nothing could name. The clamp lives on the server because the client is what an attacker
controls.

Both rules now live in `src/lobbies/create.ts` rather than inline in the route, because a
tournament match is played in an ordinary competitive room and has to be built by exactly
these rules. `grep "INSERT INTO lobbies" src/` returning one hit is the property that keeps
the two from drifting.

## How many rooms the server allows

`MAX_ACTIVE_GAMES` (default **16**) is the only one of the capacity knobs that is actually
enforced — `src/lobbies/rest.ts` refuses creation past it with a 409 `conflict`.
`MAX_CONCURRENT_USERS` is reported in `GET /quota` and in the login payload but checked
nowhere, so do not tune it expecting an effect.

It was 8 until tournaments arrived. A 16-entrant single-elimination first round needs **eight
rooms at the same time**, so at 8 one round consumed the whole server and no one else could
play. Raising it is cheap because tournament rooms are created with `announce: false`: a round
opening eight rooms at once fires no Discord webhooks and no in-app toasts.

The number reaches the launcher on its own, as `max_active_games` in the login response, so
changing it needs no client release — but it needs a **restart**, since `loadConfig()` runs
once at boot and there is no reload.

Everything else follows from the flag: the launcher confirms Record Game before every
competitive start, holds the host in the room until the result is sent, and looks harder for the
recording afterwards. `ratabilityReason` answers `not_competitive` for the rest.

**The first thing to check when someone says their match did not count:**

```bash
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts match:show <matchId>
#   room mode  casual (never scores)      <- there is your answer
```

**A tournament can take 32 or 64 entrants** (`src/tournaments/capacity.ts`), and since 2026-11-18 the server OFFERS only what `MAX_ACTIVE_GAMES` can start (`offeredCapacity`: 16 -> 16 places, 32 -> 32, 64 -> 64). Raise it first: a room that finds the server full gets the 409 `server_full` and can try again when a match ends.

### Walking out counts as a loss

**The server watches two things, and only ONE of them decides.**

1. the player's **connection** dies and does not come back (`lobby_abandons`, written when the
   socket closes) — **this is the one that forfeits**;
2. the player's **game closes** mid-match (`lobby_game_exits`, written from the `game_exited`
   frame every launcher sends when its own Age of Empires III exits) — **evidence only**.

⚠ **Why a closed game does not decide, even though it was built to.** In a 1v1 both games end
together: when one player leaves, AoE3 hands the other the victory, and each then closes his
window whenever he gets round to it. So the two timestamps look the same after a dodge and after
a perfectly ordinary ending, and nothing in `lobby_game_exits` can separate them.

Worse, deciding on it was biased rather than merely imprecise. The verdict runs inside the host's
`POST /matches`, which is itself triggered by **his** game closing — so the reporter always has a
row — while the opponent's row is only written while the room is still `in_game`, i.e. before that
same report closes it:

| who closes first | rows when the verdict runs | outcome |
|---|---|---|
| guest, then host | both | draw ✅ |
| **host, then guest** | **only the host's** (the guest's frame arrives after the room closed and is refused) | **the host forfeits** ✗ |

So a normally-finished match with no readable ending handed a loss to whoever shut his window
first — disproportionately the host, the player who stayed to report it. The rows are kept,
stored and printed because they are the only record of when a player's match really ended, and
because a discriminator may yet be found; they simply do not decide today.

**What closes the dodge instead is the recording, and it already does.** The quitter's own client
is killed mid-match and writes no ending, while his opponent's writes one naming him the loser.
That reading now reaches the server on both routes — the host's report carries a fingerprint
(the launcher makes a few attempts before reporting in a competitive room), and
`canUpgradeFromConfirmation` accepts the opponent's victory claim against it.

⚠ **A crash still counts as a loss on the SOCKET route, and there is no way to tell one from a
dodge.** That is the standard bargain of a ranked ladder, the launcher says so before every
competitive start, and `match:void` below is the correction.

A **socket** walkout more than `COMPETITIVE_ABANDON_SECONDS` into the match (default **300**)
forfeits a competitive match the recording could not settle. This is the only rule here that moves
rating from an *absence* of evidence, so it is fenced in hard — the decision is the pure
`src/elo/abandon.ts` and its refusals are what the tests pin:

- competitive rooms only, and only when ratability said `no_decided_result` — **a recording that
  names a winner always wins**;
- exactly two players, and exactly one of them gone (both gone is a draw: the usual causes are the
  host's connection dying and taking the room with it, or a crash that took down both games);
- **a closed game is never a walkout** — see above. A player whose game we saw close is out of the
  verdict entirely, so a socket that dropped later cannot forfeit him either;
- **a player with a real ending did not abandon anything** — the winner closes his launcher the
  moment the match finishes, and that looks identical from here. A stored reading naming a decided
  result *with a recording fingerprint* is what tells the two apart, and it is derived on the
  server: a client that could claim it would turn its own dodge into a draw;
- the walkout must be at least **90 s** old — closing the launcher the moment a match ends is
  normal and drops the connection exactly like a rage-quit does;
- the walkout must be **at least `COMPETITIVE_ABANDON_SECONDS` into the MATCH**, measured from the
  moment the socket dropped. "Into the match" means since `lobbies.started_at`, which is written in
  `LobbyRoom.handleStart` the moment the host presses Start, countdown included — never since the
  room was created, which appears nowhere in this rule. This line used to say "after the room
  started", twelve lines under one saying "into the match", and the launcher's own wording had the
  same gap: it is what made a player ask whether the five minutes ran from opening the room. It
  used to be measured from the moment the host REPORTED,
  which is when the host closed *his* game and says nothing about when the other player left: a
  real player who left at 4:40 of a match the host kept open for fifteen minutes was forfeited
  176 points, and would have been forfeited leaving at thirty seconds just the same;
- **some** reading of the match must have carried a recording — the host's report or any player's
  confirmation — or farming is "open a room, wait, alt-F4, repeat". It used to mean the host's
  report alone, which fired the brake on the dodger's own behalf every time the dodger *was* the
  host: his report is precisely the one with no recording;
- at most **one per pair of players per 24 h**.

Such a match is stored with `decided_by = 'abandon'`, which `match:show` prints along with the
room's mode, any dropped sockets (`walked out`) and any closed games (`closed game`).

**It is evaluated twice**, because the opponent's reading routinely lands after the host's report:
once inside `POST /matches`, and again inside `POST /matches/confirm` — after the confirmation has
had its own chance to decide the match outright, since evidence outranks inference.

### A match nobody reported is FOUNDED from the readings

Only the host reports, and a host whose launcher died — or who closed it to dodge — never does.
Until migration `0021` the match then simply did not exist: the opponent's confirmation sat in
`match_confirmations` with `match_id NULL` for ever, decided and fingerprinted, and nothing looked
at it. The dodge was free, and so was the loss of every honest match whose host's machine died.

The rule is the pure `src/elo/founding.ts`, and it is the mirror of the late-reading rule with one
more witness:

- a reading that **concedes its own defeat** founds the match at once — nobody lies to lose;
- a reading that **claims its own victory** founds it only when the server itself saw the
  opponent walk out: a `lobby_abandons` row past BOTH abandonment thresholds (≥ `COMPETITIVE_ABANDON_SECONDS`
  into the match; ≥ 90 s old while the room is still open — a closed room waives the grace, since
  nobody can say hello to it again). "I won" and "he left" is one story told by two witnesses;
  either alone founds nothing, so an invented victory still has nothing to gain;
- a closed **game** is never that witness (same physics as the abandonment rule); two readings
  that contradict each other found nothing (two victories is the colluders' shape); the reading
  must carry a fingerprint; 1v1 only; the same **pair cooldown** as abandonment, shared with it
  (`decided_by IN ('abandon','founded')`).

⚠ **It only ever reaches FORWARD, and that is not a detail — it is what stopped this feature
from rating everybody's backlog on the day it deployed.** Two floors, both in the pure rule:

- a room that started **before founding was installed** is never founded. The date is read from
  `_migrations.applied_at` of `0021_founding.sql` — automatic, exact, and impossible to set
  wrong, unlike a configured date. A missing row falls back to *now*, which refuses everything;
- a match older than `MAX_AGE_MS` (7 days) is never founded — the same limit that already
  refuses a *report* this old. If the host may not report it, the server may not invent it.

Without them the arithmetic was ugly: orphaned confirmations accumulate for as long as hosts
have been failing to report, `foundPendingForUser` hangs off `GET /matches/history` — which is
what the launcher calls when somebody opens the History tab — and it took the ten most recent
with no date filter at all. The first person to open that tab after the deploy would have had
ten of their old rooms founded and rated in one go, passively. Nor would luck have helped: the
old rooms still eligible are precisely the ones whose host vanished, because the old code only
cleared `started_at` when the host closed properly.

**It runs with no timer**, from the four moments the server can notice nobody is left to report:
the last socket leaving an in-game room (`handleDisconnectCleanup`), a `POST /matches/confirm`
arriving for a closed or empty room, the startup orphan sweep, and a `GET /matches/history` by
somebody whose reading is still waiting. The match is stored `decided_by = 'founded'` and rated
like any other; `match:show` prints it.

**A founded match is an INFERENCE, and evidence undoes it.** A later fingerprinted reading of the
SAME game that contradicts it — including the host's own late `POST /matches`, which is stored as
a reading rather than as a second match — reverts it to `unrated_reason = 'contradicted_founding'`
and replays the ladder (`src/elo/replay.ts`, the same replay every operator correction uses).
The one exception: a contradiction from the player who **walked out** is logged and ignored, or
the dodger's own late reading would undo his loss.

### `started_at` survives the end of a match

`game_ended` and `cancel_game` used to put `lobbies.started_at` back to NULL, which made every
later question unanswerable — the abandonment verdict refused with "the room never recorded when
it started", and a guest's `game_exited` arriving after the host's game had ended was dropped by
the `status = 'in_game'` guard (AoE3 hands the guest the victory screen after the host's window is
gone, so his frame, the one that keeps him OUT of a forfeit, was the one thrown away). Both keep
`started_at` now and stamp `ended_at`; `game_exited` is accepted for ten minutes after it.

### Silent rooms are probed when a match ends

The idle kick only ran inside `broadcast()`, so a connection that died without a FIN (power cut,
sleep) in a room where nobody chats stayed "attached" until the OS gave up on it — and its
`lobby_abandons` row was written late or never. `probeLiveness()` pings every quiet socket when a
`game_exited` frame or a reading arrives and drops the ones that do not answer in 5 s. A one-shot
per socket, never a periodic timer.

**If it ever gets one wrong** — a power cut is indistinguishable from a dodge, and always will
be — that is what the corrections are for:

```bash
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts match:void <matchId>          # dry run
sudo -u wol-lobby ./node_modules/.bin/tsx scripts/admin.ts match:void <matchId> --apply
```

### A verified crash VOIDS the match — automatically, and never the other way round

**This replaces the line above that said a crash counts as a loss.** It still does — unless the
launcher can show Windows saw it crash. Migration `0022`, `src/elo/crashEvidence.ts`,
`src/elo/crashVoid.ts`.

A few seconds after `game_exited` the launcher sends `game_exit_evidence`: the game's exit code,
whether its own recording carries an ending, whether the launcher killed the game itself, and
whether the Windows Application log holds an **Application Error 1000** event for the executable
inside the match's window (and for that pid, where known). The server derives `crash_verified`
from those four ITSELF — a flag the client asserted would be ignored — and the rule is strict in
the direction that matters: the event must be there (a `taskkill` leaves none), the recording must
have NO ending (a game that crashed on the victory screen decided nothing), the user must not have
stopped it, and the exit code must be an NTSTATUS failure or unknown (`-1`, what `Process.Kill()`
and Task Manager leave, is excluded by name).

When the **LOSER** of a decided competitive 1v1 has a verified crash, the match is stored
`unrated_reason = 'game_crashed'`, `crashed_user_id = <loser>`, and nobody's rating moves. Both
players are told (`match_rated` with `unrated_reason`). Two limits keep it a rule rather than an
escape:

- **a budget per player**: `CRASH_VOID_PER_WINDOW` (default **1**) voids per
  `CRASH_VOID_WINDOW_SECONDS` (default **86400**). Past it the standard bargain applies and the
  crash is the loss it always was;
- **only ever a void**: the crashed player never wins, the winner crashing changes nothing, a
  tournament match is never voided (a bracket cannot be undone without somebody deciding a
  rematch by hand, and "nobody decides by hand" is the requirement), team rooms are untouched.

It is evaluated inside `POST /matches` and again from the crasher's own `POST /matches/confirm`
(`maybeVoidByCrashLater`), because the evidence frame lands after `game_exited` and the opponent's
report can beat it. A match already rated is reverted by replaying the ladder. `match:show` prints
the evidence under each closed game (`exit … recording … stopped-by-user … crash VERIFIED`).

**What it does not close, stated plainly:** a patched launcher can claim the event. Forging it
takes injecting a real fault into the process — code, not a click — and what it buys is one voided
loss per day, on record in `lobby_game_exits` with the signals that produced it.

### Tuning it

```
COMPETITIVE_ABANDON_SECONDS=300     # how far into a match a walkout must be to forfeit
RANKED_MOD_IDS=*                    # which mods score: * = all of them (default); a list narrows it
CRASH_VOID_PER_WINDOW=1             # verified crashes forgiven per player per window
CRASH_VOID_WINDOW_SECONDS=86400     # the window
```

All four are policy, not capability: change any of them in `/opt/wol-lobby/.env` and
`systemctl restart wol-lobby`. No rebuild.

## Matches decided by a late reading

Since the correction path landed, a match stored with no result can be decided
afterwards by **either** player's own reading of their own recording — the host's, if
they found theirs seconds after reporting, or the other player's. Reporting is still
host-only; this only corrects a row that already exists.

Who is allowed to decide what is the rule in `src/elo/ratability.ts`
(`canUpgradeFromConfirmation`), and its one anti-abuse clause is worth knowing when
reading these numbers: **you may concede your own defeat freely, and claim your own
victory only when the fingerprint the reporter already stored matches yours.** The
server never reads the recording — `result` is a number the client sends — so the rule
does not verify the claim, it removes the reason to invent one: a liar can only give
points away.

```bash
# Matches decided after the fact, newest first.
sqlite3 /var/lib/wol-lobby/lobby.db \
  "SELECT id, mod_id, decided_by, created_at FROM matches
   WHERE decided_by IS NOT NULL ORDER BY created_at DESC LIMIT 20"

# Still waiting: stored undecided, nobody has managed to decide them.
sqlite3 /var/lib/wol-lobby/lobby.db \
  "SELECT COUNT(*) FROM matches WHERE unrated_reason = 'no_decided_result'"
```

```
journalctl -u wol-lobby | grep 'match decided by a late reading'
journalctl -u wol-lobby | grep 'late reading refused'      # and WHY, per attempt
```

### Civilizations by confirmation

The same late reading now carries **who played what**. Until migration `0019` the only thing
that ever wrote `match_participants.civ` was the host's first-pass report — which goes out
before the recording usually exists — so a match whose recording arrived seconds later was
decided but civ-less for good (43 of 44 matches on the live server the day this landed, and
the Statistics page showed one row).

- `POST /matches/confirm` accepts `civs` and `home_cities`: `{"<user_id>": "Ethiopians"}`,
  one entry per player the confirmer's recording named. Only ids in `roster_at_start` are
  kept, values are trimmed and capped at 64 characters; the rest is dropped silently. They
  are stored on the confirmation row (`match_confirmations.civs / home_cities`, JSON) and
  applied in **either order**: a confirmation after the report fills the report's blanks
  right away, and a report finds any confirmations already stored for its lobby.
- **Gaps only, never an overwrite.** The UPDATE carries `civ IS NULL OR TRIM(civ) = ''`.
  The host's report outranks every later reading; two confirmations that disagree leave the
  first one standing. A confirmer can add a civilization; nobody can repaint one.
- `0019` runs on start like every other migration. Nothing to do by hand; nothing is
  backfilled for old matches, because there is nothing to backfill it from.

- **`POST /matches/civs` (2026-11-18)** takes `{lobby_id, civs?, home_cities?}` from anybody in
  `roster_at_start` and only fills gaps: no result, no seed, no reading stored, no decision asked.
  It is how the HOST adds the civilizations of his own recording (his report goes out before it
  exists, and he may not confirm his own report). An older server answers 404 and the launcher
  shrugs. A founded match now takes every stored reading's civilizations (founder first), a late
  report on a founded match fills gaps, and a re-sent reading without civs keeps the earlier map.
- **Old matches**: `npx tsx scripts/admin.ts match:backfill-civs` lists the blank cells that a
  reading stored for the match's room names (rooms with one match only); add `--apply` to write.
  Fill-only, safe to repeat. A match nobody's launcher ever sent the civilization for stays blank.

```bash
# Matches that gained a civilization after the fact.
journalctl -u wol-lobby | grep 'civilizations filled'
```

Two more things on `/stats/community` for the launcher's Ranking page:

- `?recent=N` — how many of the community's latest matches ride the payload (default 5, the
  Rooms strip; the Ranking history asks for 30; capped at 40). It is part of the memo key, so
  the two pages never get each other's answer.
- every `leaderboard[]` / `leaderboard_team[]` row carries `top_civs: [{civ, played}]` — up
  to three, most played first, from **rated matches of that ladder's mode, no time window**
  (with today's data a window would be empty for almost everybody). An empty list means
  nothing is known; an older launcher ignores the field.

### The number that decides whether agreement can be REQUIRED

`match_confirmations.agreement` is now **stored**, not only logged — the log rotates and
is gone, and this is the statistic migration 0004 created the table to collect. Three
questions, three queries:

```bash
# 1. When both readings arrive, do they agree?
sqlite3 /var/lib/wol-lobby/lobby.db \
  "SELECT agreement, COUNT(*) FROM match_confirmations
   WHERE agreement IS NOT NULL GROUP BY agreement"

# 2. Were they even reading the same game?
sqlite3 /var/lib/wol-lobby/lobby.db \
  "SELECT same_game, COUNT(*) FROM match_confirmations
   WHERE same_game IS NOT NULL GROUP BY same_game"

# 3. THE one that actually decides it: how often does the second reading never arrive?
#    No column needed — it is the absence of a row.
sqlite3 /var/lib/wol-lobby/lobby.db \
  "SELECT COUNT(*) AS matches_with_no_confirmation FROM matches m
   WHERE m.lobby_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM match_confirmations c WHERE c.match_id = m.id)"
```

If (3) is large, requiring both players to agree would leave most real matches unrated —
which is what the evidence suggested at the time this was written, and why the rule
accepts a single reading rather than demanding two.

### Antes de reiniciar: dos cosas que muerden

**1. La migración `0006` es todo-o-nada.** `Db.migrate` ejecuta el archivo entero dentro de
una transacción, así que si UNA de sus cinco `ALTER TABLE` falla — por ejemplo porque alguien
agregó `rated` a mano durante un diagnóstico — el archivo completo se revierte, `migrate()`
lanza, y **el servicio no arranca**. Comprobalo antes:

```bash
sqlite3 /var/lib/wol-lobby/lobby.db 'PRAGMA table_info(matches)' | grep -E 'unrated_reason|rated|decided_by'
sqlite3 /var/lib/wol-lobby/lobby.db 'PRAGMA table_info(match_confirmations)' | grep -E 'agreement|same_game'
```

Si no devuelven nada, `0006` va a aplicar limpio. Si devuelven algo, editá la migración para
sacar esa columna antes de desplegar.

**2. `npm ci` compila `better-sqlite3` desde el código fuente si tu Node no tiene binario
precompilado.** Con Node 24 no lo hay para la versión fijada (`^11.3.0`) y `npm ci` falla
entero en esa dependencia — medido. Node 20 y 22 sí tienen. Verificá `node --version` en el
server antes de tocar nada; si algún día actualizás Node ahí, esto es lo que se va a romper.

### Settling the backlog

Matches played BEFORE this landed can still be decided from the confirmations already in
the database. Dry run first — it changes history rows that people have already seen:

```bash
cd /opt/wol-lobby
npx tsx scripts/upgrade-pending.ts            # lists what it would decide, writes nothing
npx tsx scripts/upgrade-pending.ts --apply    # writes
```

## Team tournaments: sides, corroboration and line-ups

What changed, in one place (the code says why at each site):

- **A tournament room seats every player on his entrant's side** (entrant 1 → Team 1) and
  refuses any change, the host's included (`tournament_side_locked`). `room_state` carries
  `teams_locked: true` there; a launcher that predates it simply sees its side change refused.
- **A team tournament match moves the bracket only once the OTHER side has corroborated it**
  (`src/tournaments/reportVerdict.ts`) — the same evidence that rates it. `teams_mismatch`
  never moves it, and neither does a game whose players are not the two full line-ups. A 1v1
  is unchanged. The tournament detail says why a played slot has not moved (`pending_report`).
- **Seeding and starting refuse while any entrant's line-up is short**
  (`tournament_roster_incomplete`) — a draft tournament whose teams were never formed.
- **A tournament room's title** may be up to 160 characters and never cuts an entrant's name;
  it can no longer be renamed (`tournament_room_title`).
- **`GET /users/search?q=`** (signed in, own rate limit) finds a player by name for a team
  invitation or a line-up.

**Deploy the backend first.** Old launchers keep working against it. Before restarting, look
for team brackets already running with a line-up that is not full — they can never finish, and
the owner should cancel them:

```bash
sqlite3 /var/lib/wol-lobby/lobby.db "
SELECT t.id, t.name FROM tournaments t
 WHERE t.format <> '1v1' AND t.status = 'running'
   AND EXISTS (SELECT 1 FROM tournament_entrants e
                WHERE e.tournament_id = t.id AND e.status = 'confirmed'
                  AND (SELECT COUNT(*) FROM tournament_entrant_members m WHERE m.entrant_id = e.id)
                      <> CAST(substr(t.format, 1, 1) AS INTEGER));"
```

## Ended tournaments: who sees them, deleting, faces and badges (2026-11-11)

What changed (the code says why at each site; `src/tournaments/lifecycle.ts` holds the table):

| Tournament                                | Who sees it            | Afterwards                          |
|-------------------------------------------|------------------------|-------------------------------------|
| Draft                                     | its owner              | untouched 7 days: **deleted**       |
| Cancelled / abandoned, no game played     | its owner, 7 days      | **deleted**                         |
| Cancelled / abandoned, games played       | everybody, 7 days      | off the list, kept in the database  |
| Finished                                  | everybody, 30 days     | only who played, organised or helped |

- **A tournament with a game played is never deleted** — not by its owner, not by the sweep.
- **`POST /tournaments/:id/delete`** (owner only): a draft, cancelled or abandoned tournament
  with no game. A live one has to be cancelled first.
- **`GET /tournaments` carries `mine`** (signed in): the caller's own cancelled ones without
  games, and old finished ones they took part in. Its presence is how a launcher knows this
  server can delete. List rows and the detail carry `has_games`.
- **The startup sweep deletes what is due** before it archives the stale live ones, so a
  forgotten draft no longer becomes a public 'abandoned' row.
- **The detail carries each player's `avatar_url`** (entrants, co-organisers, `owner_avatar_url`)
  and their place on the tournament's ladder (`ladder_rank` for a 1v1, `ladder_rank_team` for a
  2v2/3v3; nothing for a player still being placed).
- **`lobbies_changed`** goes out on `/global/ws`, batched per second, whenever a room is created
  (private ones too, with no data), closed, started, renamed, or gains or loses a player. An open
  Rooms page asks `/lobbies` at once. **Every such change also drops the 3-s memo of `/lobbies`**
  (`onLobbiesChanged`): without that the woken launchers read the answer from before the change.
  Measured with two launchers against a local server: a quick match that met in 21 s now meets in
  about 2.

All additive: an older launcher ignores every new field and frame.

**To remove the test tournaments now** (dry run first; `--force` only for one with games, whose
games keep their ratings):

```bash
npm run admin -- tournament:list --all
npm run admin -- tournament:delete <id>          # shows what it would do
npm run admin -- tournament:delete <id> --apply
```

After a restart the sweep removes, on its own, every draft older than a week and every cancelled
or abandoned tournament without games whose week is over.

### Room announcements: Wars of Liberty only

No code: each webhook's mod filter already exists (see "Each webhook in `DISCORD_WEBHOOK_URL`"
above). In the VM's `.env`, one entry per webhook, in the same order:

```bash
DISCORD_WEBHOOK_MOD_IDS=wol          # one webhook
DISCORD_WEBHOOK_MOD_IDS=wol,wol      # two webhooks
sudo systemctl restart wol-lobby
journalctl -u wol-lobby -n 50 | grep -i "webhook"   # startup says which mods each one announces
```

### Monthly highlights: a card, in English by default

The monthly post is now ONE Discord card (embed) instead of plain text: gold bar, the month and
its count, the biggest climber's picture, three podiums in a row (biggest climb, most matches,
best streak), then most wins, best win rate and civilization of the month, and the biggest upset
when there was one. A category with nobody is left out; a month with no rated match posts
nothing, as before. Names are trimmed and their markdown escaped; there are still no mentions.

`DISCORD_HIGHLIGHTS_LANG` now defaults to **`en`** (`es` and `both` still work; `both` is two
cards in one message). See the card before it goes out:

```bash
npm run admin -- highlights:show 2026-10      # the numbers, the old text, and the card's JSON
npm run admin -- highlights:post 2026-10      # dry run: prints the exact JSON it would post
```

Paste that JSON into any Discord embed viewer to see it. `--apply` posts; nothing is posted by
the dry run.

## Achievements (medals, 2026-11-21; general and per mod since 2026-12-29)

Migration `0036_achievements.sql` adds `player_achievements` and two indexes; it applies itself on
start like every other. The medals, their rules and their limits live in `src/achievements/`
(`catalog.ts` is the list, `rules.ts` the limits). They are computed here, never in the launcher.

**When they are given.** A second after a match of the player is stored or changes (the same
moment `matches_changed` goes out), when a tournament he won or organised finishes, and whenever
he opens his own profile. A medal is never taken back by the code — a voided match keeps the medal
it gave. A launcher that announced `achievements` in its hello gets an `achievement_unlocked`
frame; an older one simply sees the medals in the profile.

**After deploying, run the backfill once:**

```bash
npm run admin -- achievements:backfill            # dry run: how many of each medal, and the
                                                  # civilization / map names the catalogue does
                                                  # not know (each is a medal nobody can earn)
npm run admin -- achievements:backfill --apply    # write them, already marked as seen
```

Everything earned before the migration is born seen anyway, so skipping the backfill loses no
medal: each player gets his on his next match or profile, silently. The backfill only makes them
all visible at once. The age and podium medals use the ladder as it is the day it runs: no rank
history is stored, so nobody gets an age he held only in the past.

**Taking one back:** `npm run admin -- achievements:revoke <player> <mod> <id> [--tier N] --apply`.
The row stays with `revoked_at`, so it is not given again. For a general medal the mod is `general`,
and it goes from the mods it had been won in too.

**Two kinds of list (2026-12-29).** A medal that asks for a civilization, a map or a rule of the room is
of a mod, and only that mod's matches earn it. Every other medal is general: held once, under the
`mod_key` `*`, with the matches of every mod added up. Which is which is decided by the rule of the
medal (`OF_A_MOD` in `catalog.ts`), never by a list of ids. Totals: 67 general, 39 Wars of Liberty, 21
The Asian Dynasties, 9 every other mod; five of each mod are new ("In this mod" and "Complete Collection").

- **Launchers older than that** go on being sent the lists below (101, 61 and 59), from the same rows: a
  request without `general=1` and a hello without `achievements_general` are how they are told apart. A
  general medal won since is shown to them in one mod, the one the player plays most of those that had it.
- **Migration `0042_general_achievements.sql`** copies each general medal already won to `*`, once, with
  the oldest date. It deletes and changes nothing. Its date is the new epoch: what the matches of before
  it earn is born seen, so nobody is told a dozen medals at once.

**Deploying it**, with no rooms open:

```bash
npm run admin -- migrations:try                   # before the restart: the same migration on a copy of
                                                  # the database. It must say that 0 medals changed
sudo systemctl restart wol-lobby                  # applies it
npm run admin -- achievements:backfill            # then the usual two steps: another player's profile
npm run admin -- achievements:backfill --apply    # only shows what is stored
```

`migrations:try` works for any pending migration, and says how many rows each table gained.

**The limits** (constants in `src/achievements/rules.ts`): a match counts if it came from a launcher
room, lasted 3 minutes and everybody in it was in the room; at most 3 wins a day against the same
side count; a rated win the ELO discounted below half earns nothing; ages and the podium need a
table of 10 or more; Champion, Organiser, In the Bracket and Finalist need a tournament with 3
games played.

**The catalogue of before (2026-12-21), which older launchers still see:** Wars of Liberty 97 achievements / 101 medals, The Asian Dynasties
57 / 61, every other mod 55 / 59 ("Promotion" is five medals). Design 121 drew 36 / 40 and 37 / 41;
long goals, quick match, tournament play, the continents and eight historical wars of Wars of
Liberty, and the nine platinum **feats** came on 2026-11-26, and 29 more for Wars of Liberty alone on
2026-12-21: eight more wars and "Historian", room rules, rivalries, and medals about months, maps,
tournaments and the monthly highlights. "Living Legend" asks 50 of the other 66 general medals (it was 75
in Wars of Liberty); whoever already holds it keeps it.

**How three of them are judged:**
- *Welcome Party* counts competitive matches in which the rival was playing one of his own placement
  matches (his first 10 on the 1v1 ladder, 5 in teams).
- *Flawless* asks a title with every round played: no bye, walkover or disqualification. In a
  knock-out of one game a round no champion has lost, so "without losing" would be Champion again.
- *Player of the Month* reads the highlights of closed months (the first of each category and the
  winners of the biggest upset), a day after the month ends, and keeps each month's names in kv
  (`highlights:named:YYYY-MM`). To judge a month again, delete its key and restart.

**Before deploying, look at the best 1v1 rating:** "Grandmaster" asks 1900
(`src/achievements/catalog.ts`, `grandmaster`). If nobody is anywhere near it, lower that one
number (1850) rather than ship a medal nobody can earn. The other feats scale from medals players
already hold (1v1 and team wins x2, 250 wins, 3 tournaments, the first place of a table of 10, ten
competitive 1v1 wins in a row, 100 wins with one civilization, and "Living Legend": three in four of
the other general medals, counting the stored ones). A quick match is one whose room the queue opened
(`lobbies.matchmaking_match_id`).

**After deploying the medals of 2026-11-26 or 2026-12-21** run `npm run admin -- achievements:backfill`
(a dry run: read what it would give), then the same with `--apply`. It is what the next paragraph
explains, and it also works out the highlights of every past month once, so no player waits for it.

**Adding a medal later:** an addition is an edit to `catalog.ts`, but the history after the
migration epoch (`ACHIEVEMENTS_MIGRATION` in `store.ts`) is NOT born seen, so every player whose past matches already satisfy the new medal
would be told about it on his next match. Run `achievements:backfill --apply` right after deploying
the change: it writes them all as seen first.

**One fix that came with it:** disqualifying a finalist settled the final but never finished the
tournament (it stayed `running` with its champion known). The disqualify route now finishes it.

## Badges by ELO, 60 inactive days, no rating before placement (2026-12-21)

Deploy the server first, then publish the launcher. No migration.

**Before restarting, look at `.env`:** `LADDER_INACTIVE_DAYS=30` or `LADDER_INACTIVE_DAYS_TEAM=30`
wins over the new default. Set them to 60 or delete the lines.

- **Inactive after 60 days** on both ladders, for the table and for the label. Players away between
  30 and 60 days come back on the restart, so places move.
- **Ages by rating** (`src/elo/ages.ts`): 1800 / 1600 / 1400 / 1200. The same table is in the
  launcher's `RankAges.cs`; change both together. Medals already given stay.
- **`next_badge` is gone** from the standing: the launcher works it out from the cuts.
- **A player with no rated match has no public rating** (`placementPrivacy.ts`): others get 0/10
  and no number, launchers already installed included.
- **Tournament entries carry `ladder_rating`** beside `ladder_rank`, which their badge needs.

Launchers not yet updated keep drawing the old badges, by share of the table, until they update.

## Friends (migration 0038, 2026-12-23)

Deploy the server first, then publish the launcher. Everything is additive: an older launcher
never calls the new routes, never announces the `friends` hello feature, and ignores the new
fields.

**Back up the database before this deploy.** 0038 rewrites a column on every user (it carries
`messages_off` over into `messages_from`), so take a copy while the old server still runs:

```bash
sqlite3 /var/lib/wol-lobby/lobby.db ".backup '/var/lib/wol-lobby/lobby-before-0038.db'"
```

Then `git pull` and restart as usual; the restart applies the migration (`[migrate] applied:
0038_friends.sql` in the journal).

**What the migration adds:**
- `users.messages_from` (`all` | `friends` | `none`), filled from `messages_off` (1 becomes
  `none`). `messages_off` stays and is still WRITTEN (on for `none`), so a rollback to the code
  before 0038 keeps "nobody" right; it is no longer read.
- `users.invites_from` (`all` | `friends` | `none`) and `users.appear_offline` (0/1).
- `lobbies.friends_only` (0/1).
- `friendships` (one row per pair, the smaller id first; `pending` or `accepted`, who asked,
  when), `friend_declines` (for the wait after a "no") and `friend_requests_sent` (for the
  daily cap). The last two drop what is past its wait or its day whenever a request is sent.

**Routes** (signed in; `Limits.SocialReadUser` / `Limits.SocialWriteUser`):
- `GET /social` — `friends`, `incoming`, `outgoing`, `blocked`, `conversations`, `settings`.
- `POST /social/settings` with any of `messages_from`, `invites_from`, `appear_offline` (null or
  absent leaves a value) — answers the whole `settings`; a bad value is 400. Appearing offline
  takes effect on everybody's players list at once.
- `POST /friends/:userId` — asks, or accepts what that player asked (two crossed requests are a
  friendship at once); answers `{ state }`: `friends`, `outgoing`, `incoming` or `none`, from the
  caller's side. `DELETE /friends/:userId` declines, cancels or ends one; answers `{ state: 'none' }`.
- Refusals: 404 unknown or banned; 400 oneself; 403 `friend_refused` (a block either way, never
  which side); 409 `friend_limit` (`details.side`: `mine` or `theirs`); 429 `friend_pending_limit`,
  `friend_daily_limit`, `friend_wait` (`details.retry_after`, seconds).
- `POST /lobbies` takes `friends_only`; it is echoed in the 201 and sent as `friends_only` in
  `GET /lobbies`, `GET /lobbies/:id`, `GET /lobbies/:id/live` and the room's `room_state`.
  `POST /lobbies/:id/join` refuses such a room with 403 `friends_only` unless the joiner is the
  host, a friend of the host, or somebody the host invited (in memory, for that room's life or
  24 hours). A tournament or quick-match room is never friends-only.
- `GET /messages` keeps `receive` (false only for `none`), and `POST /me/messages` writes
  `all` / `none`.

**Limits** (constants in `src/friends/store.ts`): 200 friends, 50 requests waiting at once, 20
requests a day (a cancelled one still counts), 7 days before asking again somebody who said no.
Ending a friendship or cancelling starts no wait. Writing a private message to a friend never
counts among the 10 new people a day, and `messages_from: friends` refuses everybody else with
the same `dm_refused` as a block.

**On the global socket:**
- `friend_update { user, state }` to the OTHER person after each change, `state` from his side,
  only to launchers that announced `friends`. A block that ends a friendship or a request sends
  it with `none`; the launcher draws no card for `none`, so nothing is announced.
- A player appearing offline is left out of `onlineUsers` and of `online`; he still receives
  every frame. An invitation to him answers `invite_target_offline`, as for somebody offline.
- `onlineUsers` entries gain `lobbyId` while the player is in a room (never for a tournament room).
- An invitation the target does not take answers the new error `invite_refused`: he blocked the
  sender, or takes invitations from nobody, or from friends only. One code for the three.
- A friends-only room's `lobby_created` goes to the host and his friends only (`friendsOnly` in
  the frame's camelCase `lobby`), and the room is never posted on Discord.
- A chat line that mentions somebody who blocked its author reaches him without his own mention,
  now and in the history; everybody else, the author included, sees it unchanged.

## Replies in the chats (migration 0041, 2026-12-26)

"Reply" in the global chat, a room's chat and private messages. Everything is additive: an older
launcher ignores the quote and sees an ordinary message, and the new launcher draws no "Reply" until
the server says it takes one. Deploy the server first. The restart applies the migration
(`[migrate] applied: 0041_message_replies.sql`), which only adds a column, and like every restart it
empties the open rooms.

- A `chat` frame, global or in a room, takes `reply_to` (the id of a line still in that chat). The
  line then carries `reply { id, userId, login, body }`, written by the server from the line it kept
  (one line, 160 characters). An id no longer in the chat quotes nothing and the message still goes.
- In the global chat the author of the quoted line is added to `mentions`, so he is told as with an
  `@`, by older launchers too. Blocks silence it the same way.
- `global_state` and `room_state` say `chat_reply: true`; `GET /messages/:userId` says `can_reply: true`.
- `POST /messages/:userId` takes `reply_to`, a message of the same two people. Only the id is stored
  (`direct_messages.reply_to`): the quote is read with the page and goes when that message does.
- `GET /lobbies/:id/live/chat` adds `reply { login, body }` to a line that answers another.

## Profile covers, rooms' people and matches by civilization (migration 0039, 2026-12-23)

Everything is additive and nothing has to go first: an older launcher ignores the new fields, and
the new launcher hides what an older server does not send. Deploy it together with 0038, or after
it. The restart applies the migration (`[migrate] applied: 0039_profile_cover.sql` in the journal);
it only adds a column, `users.profile_cover` (`auto` by default, or a war medal's id).

- `POST /me/profile-cover { profile_cover }` takes `auto` or a war the player has WON, and answers
  `{ profile_cover, profile_cover_shown }`. 400 for anything that is not a war, 409
  `profile_cover_locked` for a war not won yet. A medal revoked later makes the choice read as
  `auto`: nothing has to be cleaned.
- `GET /matches/elo/:userId` adds `profile_cover_shown` (a war's id, or null with none won). For
  oneself also `profile_cover` and `profile_covers_won`. **A private rating leaves it out for
  everybody else**, because it names a medal.
- `GET /lobbies` adds `members[]` to each room (name, photo, role and the badge everybody may see),
  and the searchers of a quick match carry `rd`.
- `GET /matches` takes `civ`, and names it in `filters`: the launcher shows "Matches to watch" only
  when it is there.

## The room of teams: shuffle, swap, change the open room (design 162, 2026-12-26)

Code only: no migration, no new dependency, no setting. Deploy the server first: the launcher
shows the new controls when `room_state` says `room_edit: true`, and keeps the old ones otherwise.
Everything here is on `/lobbies/:id/ws`.

**Who receives it.** A launcher announces `room_edit` in the `features` of its hello, and only
those receive the frames below. An older one in the same room is told the same thing with the
frames it has always had: one `member_team` per player who moved, `member_ready` with `false`,
`room_renamed`. `room_edit: true` also marks each member who announced it, in `room_state` and in
`member_joined`.

**Teams.** All of them are refused with `game_in_progress`, `team_not_supported` (a room without
teams, or a quick match) and `tournament_side_locked`; the first three also with `forbidden` for
anybody but the host.
- `shuffle_teams`: one of the even splits at random, never more than 5 points from the best one
  (`SHUFFLE_SLACK`), never the one already on unless there is no other (`same: true`). The host
  keeps his side. `teams_not_full` until the room is full.
- `set_teams { teams }`: several players at once, all of it or none.
- `preview_teams { teams }`: answered to the host alone with `teams_preview { teams, odds? }`.
- `swap_teams { user_id }`: the host swaps at once. Anybody else asks: the other player gets
  `swap_requested { from }` and answers `swap_answer { from, accept }`; whoever asked follows it
  with `swap_state { to, state }` and may withdraw it with `swap_cancel`. It lasts 30 seconds, one
  at a time per person, and ends when either leaves, the teams move, the room changes or the game
  starts. Errors: `swap_busy`, `swap_wait` (`retry_after`, after a no), `swap_needs_update`.
- The teams that result reach everybody as `teams_set { teams, by, how, with?, same?, odds? }`.
  `odds` follows `room_odds`: absent while anybody in the room is being placed or keeps his rating
  private.

**The open room.** `room_settings { title?, max_players?, spectator_slots?, competitive?,
game_rules?, friends_only?, password? }`, from the host. What the room IS afterwards goes out as
`room_settings_changed`, never what was asked: a competitive room of a mod outside
`RANKED_MOD_IDS` stays casual, as when it is created (one rule, `resolveRoomShape`). The mod never
changes. A field that is missing is not touched, and `password: ""` takes the password off.
- Changing the kind, the seats or the rules takes everybody's "ready" off, and the teams too when
  they do not fit the new size.
- Errors: `forbidden`, `game_in_progress`, `room_fixed` (tournament and quick-match rooms),
  `bad_title`, `room_too_small` (`have`, `need`, `role`), `members_need_update` (`user_ids`: they
  are inside with a launcher that could not learn the new kind; only the name and who may enter can
  change meanwhile), `settings_too_fast` (one every 2 seconds).
- A competitive room whose last game was never reported cannot become casual (`game_in_progress`),
  or a host who has just lost would only have to change it. A casual room that becomes competitive
  forgets its last game, so a late report of that one is never rated.
- `lobbies.competitive` is therefore what a room is NOW. What a match was played as is asked of
  the match (`src/matches/playedAs.ts`).

**Discord.** The room's message follows the name, the seats, the kind and the rules. When the room
gets a password or becomes friends-only, its message is edited to "Closed" and forgotten; opening
it again posts nothing new.

**The dll.** `set_lan_auto { auto, team }` also says whether the player's game puts him on his team
by itself. It is relayed as `lan_team` in `member_lan_auto` and `lanTeam` in `room_state`, and is
absent, never `false`, from whoever did not say.

## Chat badges, the match under way and matches by map (designs 164 and 168, 2026-12-28)

Code only: no migration, no new dependency, no setting. Every field below is an addition, so the
launchers players have keep working. Deploy the server first: the new launcher works against the
old one, without these parts.

**The badge of whoever wrote and left** (`src/global/GlobalChatRoom.ts`)
- `global_state` adds `authors`: one entry per author of `history` who is not in `onlineUsers`,
  with the same fields except `status` and `lobbyId`. It never says that somebody is connected. It
  is absent when the ratings could not be read, and `[]` when nobody is missing.
- A `chat` frame adds `author`, in that shape, only when its writer appears offline.

**`GET /lobbies/:id/live`, while a match is under way** (`src/lobbies/live.ts`). Each is left out
when it is not known, and none depends on who asks:
- `odds`: the chance each side had when the host pressed Start, in the shape of `room_odds`,
  `hidden_reason` included. Competitive rooms only. The deviation it is worked out from is never sent.
- `head_to_head { a, b, a_wins, b_wins }`: rated 1v1s between the two, in a competitive 1v1.
- `usual_seconds`: the median length of the last 90 days for that mod and number of players, from
  20 matches up. Matches under 5 minutes, without a winner or decided by a forfeit or an operator
  are not counted. Kept an hour in memory.
- `left`: who has closed his game. From the room's memory (`LobbyRoom.underWay`), never from
  `lobby_game_exits`, which keeps the first exit of each room only. Gone after a restart.

**Matches**
- `GET /matches` takes `map`, the readable name (`ESOC Florida` finds `ESOC_Florida`, in any case),
  and names it in `filters`.
- Each tie of `GET /tournaments/:id` carries `match_id`, the stored match that decided it, or null.
- Each tournament of `GET /tournaments` carries `winner_name`, or null while nobody has won it.
- Each row of `GET /matches/history/:id` carries `game_rules`, what the room was opened with, or
  null when the room is gone. "Rematch" in Friends opens the same room with it.

Check after deploying: `curl https://<server>/matches?map=ESOC%20Florida` names `map` in `filters`.

## Observers, and the match of a medal (designs 170 and 169, 2026-12-31)

No migration and nothing to do by hand. Deploy it before the launcher of the same version; the launchers of
before go on as they were, and a room without observers behaves exactly as it did.

**Observers.** A room with `spectator_slots` takes them through `POST /lobbies/:id/join` with `as_spectator`.

- **`roster_at_start` is the players only.** The report, the confirmations, the walkouts, the achievements and the
  rating all read that list, so a 1v1 with one observing is a 1v1.
- An observer cannot abort the match, closing their game says nothing about it, and leaving is not a walkout.
- **The host plays**, so the host's own join with `as_spectator` is a 403, and an observer never inherits the
  room. When no player is left the room closes, and the observers still there are told so.
- The tests are `src/lobbies/spectatorRoom.test.ts`.

**The match of a medal.** With `general=1`, each medal of the achievements answer may carry `match`: the match it
was won in, for "See the match". It is read in one query for the whole page, and says only what that player's public
history says already. It is left out when there is no such match (a medal won by a rank or by a tournament).
