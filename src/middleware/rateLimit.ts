import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { Errors } from '../lib/errors';
import type { AppContext } from '../context';

/**
 * Sliding-bucket rate limiter, ported from the Worker. Each rule has a
 * per-minute and per-day cap; both share a single KV key prefix scoped
 * to (rule, identity kind, identity value). Buckets auto-expire so
 * there's no cron — the next request just sees a fresh window.
 *
 * Self-hosted notes vs the original:
 *   * No more KV-write sampling. The Worker version skipped 4 of every
 *     5 bumps to stay under Cloudflare's 1k-writes-per-day free-tier
 *     ceiling. SQLite has no such cap on a local VM, so we bump every
 *     request and the per-minute / per-day numbers become exact.
 *   * The peer-IP read comes from <c>x-forwarded-for</c> first
 *     (nginx prepends it) and falls back to the socket's remote
 *     address — that way the limits attribute correctly to the real
 *     client when sitting behind the reverse proxy.
 */
export interface RateLimitRule {
    scope: string;
    perMinute: number;
    perDay: number;
    keyKind: 'ip' | 'user';
}

interface CheckResult {
    allowed: boolean;
    retryAfter: number;
}

const MINUTE_SECONDS = 60;
const DAY_SECONDS = 24 * 60 * 60;

export async function checkAndBump(
    ctx: AppContext,
    rule: RateLimitRule,
    keyValue: string,
): Promise<CheckResult> {
    const now = Math.floor(Date.now() / 1000);
    const minuteBucket = Math.floor(now / MINUTE_SECONDS);
    const dayBucket = Math.floor(now / DAY_SECONDS);

    const minuteKey = `rl:${rule.scope}:${rule.keyKind}:${keyValue}:m:${minuteBucket}`;
    const dayKey = `rl:${rule.scope}:${rule.keyKind}:${keyValue}:d:${dayBucket}`;

    const [minuteRaw, dayRaw] = await Promise.all([
        ctx.kv.get(minuteKey),
        ctx.kv.get(dayKey),
    ]);
    const minuteCount = parseInt(minuteRaw || '0', 10) || 0;
    const dayCount = parseInt(dayRaw || '0', 10) || 0;

    if (minuteCount >= rule.perMinute) {
        return { allowed: false, retryAfter: MINUTE_SECONDS - (now % MINUTE_SECONDS) };
    }
    if (dayCount >= rule.perDay) {
        return { allowed: false, retryAfter: DAY_SECONDS - (now % DAY_SECONDS) };
    }

    await Promise.all([
        ctx.kv.put(minuteKey, String(minuteCount + 1), { expirationTtl: MINUTE_SECONDS + 5 }),
        ctx.kv.put(dayKey, String(dayCount + 1), { expirationTtl: DAY_SECONDS + 60 }),
    ]);
    return { allowed: true, retryAfter: 0 };
}

function clientIp(req: FastifyRequest): string {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
        const raw = Array.isArray(xff) ? xff[0]! : xff;
        // x-forwarded-for can be a comma-separated chain when the
        // request bounced through multiple proxies. The first entry
        // is the original client.
        return raw.split(',')[0]!.trim();
    }
    return req.ip || 'unknown';
}

/** preHandler that bumps a per-IP counter and rejects when over cap. */
export function ipRateLimit(ctx: AppContext, rule: RateLimitRule): preHandlerHookHandler {
    return async (req, reply) => {
        if (ctx.config.devAuthBypass) return;
        const ip = clientIp(req);
        const r = await checkAndBump(ctx, rule, ip);
        if (!r.allowed) {
            reply.header('Retry-After', String(r.retryAfter));
            throw Errors.RateLimited(r.retryAfter);
        }
    };
}

/**
 * The same per-IP check as {@link ipRateLimit}, but callable from INSIDE a handler.
 *
 * A preHandler runs before the route knows anything, so a request answered entirely out of
 * a memo still spent quota. `/stats/community` polls once a minute per launcher - 1440 a
 * day against a 2000/day cap - so two machines behind one address ran the cap out and got
 * 429 for the rest of the UTC day, with the launcher rendering that identically to "not
 * enough data yet". A cached answer costs no query, so it must cost no quota; this lets the
 * handler charge only when it is going to hit the database.
 *
 * Same counter, same rule, same 429 with `Retry-After` - only the moment moves.
 */
export async function chargeIpQuota(
    ctx: AppContext,
    req: FastifyRequest,
    reply: FastifyReply,
    rule: RateLimitRule,
): Promise<void> {
    if (ctx.config.devAuthBypass) return;
    const r = await checkAndBump(ctx, rule, clientIp(req));
    if (!r.allowed) {
        reply.header('Retry-After', String(r.retryAfter));
        throw Errors.RateLimited(r.retryAfter);
    }
}

/** preHandler that bumps a per-user counter (falls back to IP when anonymous). */
export function userRateLimit(ctx: AppContext, rule: RateLimitRule): preHandlerHookHandler {
    return async (req, reply) => {
        if (ctx.config.devAuthBypass) return;
        const id = req.userId ?? `ip-fallback:${clientIp(req)}`;
        const r = await checkAndBump(ctx, rule, id);
        if (!r.allowed) {
            reply.header('Retry-After', String(r.retryAfter));
            throw Errors.RateLimited(r.retryAfter);
        }
    };
}

/**
 * Canonical rules — copied from the Worker so the limits stay the same
 * for end users. If you tune one, tune it here, not at the call site.
 */
export const Limits = {
    // The daily caps on the two below used to be 15 000, which is LESS than one launcher makes
    // on its own: the Rooms tab polls /lobbies every 5 s (17 280 a day), plus the WebSocket and
    // the stats. A player who left the launcher in the tray ran out in about 18 hours, and from
    // then on every route — the lobby WebSocket included — answered 429 until 00:00 UTC. The
    // per-minute caps are what stop a script; the daily one only has to clear a few machines
    // behind one Radmin NAT / CGNAT running all day.
    CatchAllIp:       { scope: 'all',       keyKind: 'ip',   perMinute: 120, perDay: 100000 } as const,
    AuthDeviceIp:     { scope: 'authd',     keyKind: 'ip',   perMinute: 5,   perDay: 30   } as const,
    AuthPollIp:       { scope: 'authp',     keyKind: 'ip',   perMinute: 60,  perDay: 500  } as const,
    AuthIp:           { scope: 'auth',      keyKind: 'ip',   perMinute: 60,  perDay: 500  } as const,
    // Renewing a session token (POST /auth/refresh). By USER, like every other write here: two
    // players behind one Radmin NAT each renew their own. The launcher asks at most every 30
    // minutes while a renewal is due, so honest use is a request every few days.
    SessionRefreshUser: { scope: 'refresh-u', keyKind: 'user', perMinute: 6, perDay: 60 } as const,
    LobbyCreateIp:    { scope: 'lcreate',   keyKind: 'ip',   perMinute: 20,  perDay: 200  } as const,
    LobbyJoinIp:      { scope: 'ljoin',     keyKind: 'ip',   perMinute: 20,  perDay: 200  } as const,
    LobbyListIp:      { scope: 'llist',     keyKind: 'ip',   perMinute: 120, perDay: 100000 } as const,
    ChatIp:           { scope: 'chat',      keyKind: 'ip',   perMinute: 30,  perDay: 500  } as const,
    StatsIp:          { scope: 'stats',     keyKind: 'ip',   perMinute: 20,  perDay: 500  } as const,
    // Public community stats (leaderboard + activity). Its OWN scope rather than a
    // share of StatsIp: those 20/min are already spent by /matches/elo and
    // /matches/history, and behind one Radmin NAT eight players opening the
    // Multiplayer tab at once would let two decorative cards starve the profile of
    // its budget. Cached for a minute server-side, so this ceiling is never reached
    // by honest use anyway.
    StatsPublicIp:    { scope: 'statsp',    keyKind: 'ip',   perMinute: 30,  perDay: 2000 } as const,
    // Civilization balance. Its OWN scope for the same reason StatsPublicIp has one: the
    // community strip already polls /stats/community once a minute while the tab is focused,
    // which is most of that 2000/day from a single launcher, and behind one Radmin NAT two
    // machines share the count. A table nobody has open must not be able to starve the one
    // everybody does. Fetched lazily and cached a minute on both sides, so this ceiling is
    // never reached by honest use either.
    StatsCivsIp:      { scope: 'statsc',    keyKind: 'ip',   perMinute: 20,  perDay: 600  } as const,
    // Its own scope, not shared with the civ table beside it: same reasoning as that one, a
    // rarely-opened table must not be able to spend the budget the busy surface needs from
    // behind a shared Radmin NAT.
    StatsMatchupsIp:  { scope: 'statsm',    keyKind: 'ip',   perMinute: 20,  perDay: 600  } as const,
    StatsDecksIp:     { scope: 'statsd',    keyKind: 'ip',   perMinute: 20,  perDay: 600  } as const,
    // An ended season's final table. Its own scope for the reason the two above have one: it
    // is opened from the ranking's season selector by people who also keep the community strip
    // open, and behind one Radmin NAT they share the count. The answer never changes once the
    // season is over, so the launcher keeps it for the session and honest use stays far below.
    StatsSeasonIp:    { scope: 'statss',    keyKind: 'ip',   perMinute: 20,  perDay: 600  } as const,
    // The month's top lists (the ranking's Highlights view). Its own scope for the same reason
    // as the tables above: opened lazily by people who keep the community strip open, and
    // behind one Radmin NAT they share the count. Memoised five minutes server-side.
    StatsHighlightsIp: { scope: 'statsh',   keyKind: 'ip',   perMinute: 20,  perDay: 600  } as const,
    // A player's medals (src/achievements). Its own scope for the reason the tables above have
    // one: the profile already spends StatsIp on /matches/elo and /matches/history, and a profile
    // opened behind one Radmin NAT must not starve them. Asked once per profile and game.
    AchievementsIp:   { scope: 'achv',      keyKind: 'ip',   perMinute: 30,  perDay: 1500 } as const,
    // "The launcher showed these medals". Keyed by user: a celebration is per player, and the
    // launcher marks once per medal shown, so honest use is a handful a day.
    AchievementsSeenUser: { scope: 'achvseen', keyKind: 'user', perMinute: 10, perDay: 300 } as const,
    // Keyed by USER, not IP: two players behind one Radmin NAT each upload their own decks,
    // and an IP budget would make the second one's silently fail. Deliberately tiny — the
    // launcher uploads once a session, and there is no reason for a legitimate client to
    // send this more than a handful of times a day.
    StatsDeckUpload:  { scope: 'deckup',    keyKind: 'user', perMinute: 3,   perDay: 40   } as const,
    // Public tournament reads. Its own scope for the same reason StatsPublicIp has one:
    // the lists and brackets are opened by people who are ALSO on the profile and the
    // rooms list, and behind one Radmin NAT they all share the count. Memoised a minute
    // on both sides, so this ceiling is never reached by honest use.
    TournamentsIp:    { scope: 'tourn',     keyKind: 'ip',   perMinute: 30,  perDay: 2000 } as const,
    // Registering, withdrawing, seeding, starting. Keyed by USER and not by IP, the same
    // decision as StatsDeckUpload: two players behind one Radmin NAT each enter their own
    // tournaments, and an IP budget would make the second silently fail.
    //
    // TEN A MINUTE WAS LESS THAN ONE USE OF THE FEATURE. Running a tournament is a burst,
    // not a trickle: close registration, seed eight entrants one at a time, then open a room
    // per first-round match. An organiser hit the wall in the middle of that — and CANCELLING
    // comes out of this same bucket, so the escape hatch was the one thing locked out after a
    // few minutes of trying things. Forty leaves room for the whole burst twice over and
    // still stops a script; the real ceilings on abuse are the per-user and server-wide
    // tournament caps in tournaments/rest.ts and TournamentCreateUser below.
    TournamentWriteUser: { scope: 'tourn-u', keyKind: 'user', perMinute: 40, perDay: 400 } as const,
    // Creating one is the expensive, abusable action — anybody signed in may do it, and
    // there is no moderator. Deliberately tiny; the per-user and server-wide caps in
    // tournaments/rest.ts are the real limit, this only slows a script down.
    TournamentCreateUser: { scope: 'tourn-new', keyKind: 'user', perMinute: 2, perDay: 10 } as const,
    // Team upkeep: creating, inviting, answering, leaving. By USER, like every other
    // write here, because two people behind one Radmin NAT each run their own team.
    TeamInviteUser:   { scope: 'team-u',   keyKind: 'user', perMinute: 10,  perDay: 60   } as const,
    // Looking a player up by name for a team invitation or a line-up (src/users/search.ts).
    // Asked as the user types, so generous per minute; bounded per day so the user table
    // cannot be walked a fragment at a time.
    UserSearchUser:   { scope: 'usearch-u', keyKind: 'user', perMinute: 30,  perDay: 600  } as const,
    // Private messages (src/messages). Reading is opening the window, a conversation, and a mark
    // per conversation looked at; sending has the global chat's own pace. By USER, as every write.
    MessagesReadUser: { scope: 'dm-read-u', keyKind: 'user', perMinute: 60,  perDay: 3000 } as const,
    MessagesSendUser: { scope: 'dm-send-u', keyKind: 'user', perMinute: 20,  perDay: 1000 } as const,
    // Friends (src/friends). Reading is opening the Friends window; writing is a request, an
    // answer, a removal or a setting, each a click. By USER, as every write. The real limits on
    // requests are the per-day and pending caps in src/friends/store.ts; this only slows a script.
    SocialReadUser:   { scope: 'social-r-u', keyKind: 'user', perMinute: 30,  perDay: 1500 } as const,
    SocialWriteUser:  { scope: 'social-w-u', keyKind: 'user', perMinute: 20,  perDay: 400  } as const,
    LobbyCreateUser:  { scope: 'lcreate-u', keyKind: 'user', perMinute: 10,  perDay: 100  } as const,
    LobbyJoinUser:    { scope: 'ljoin-u',   keyKind: 'user', perMinute: 50,  perDay: 200  } as const,
    // The rooms list's per-host ping (GET /lobbies/radmin). A launcher asks every 10 s, only while
    // the Rooms page is in front, so a day of that is 8 640; the cap leaves room for two copies.
    HostRadminUser:   { scope: 'lradmin-u', keyKind: 'user', perMinute: 12,  perDay: 20000 } as const,
    ReportUser:       { scope: 'report-u',  keyKind: 'user', perMinute: 5,   perDay: 20   } as const,
    // The badge-mode switch in the profile. A user setting clicked by hand, by USER like the
    // writes above; generous per minute because somebody trying the three options clicks
    // three times in a row, small per day because nothing legitimate changes it often.
    BadgeModeUser:    { scope: 'badge-u',   keyKind: 'user', perMinute: 20,  perDay: 200  } as const,
    // The profile's cover: somebody trying the paintings clicks several in a row.
    ProfileCoverUser: { scope: 'cover-u',   keyKind: 'user', perMinute: 30,  perDay: 300  } as const,
    // Each change re-ranks the whole ladder for everybody: few, on purpose.
    RatingVisibilityUser: { scope: 'ratvis-u', keyKind: 'user', perMinute: 3, perDay: 20 } as const,
    // Competitive recordings: asking for an upload URL and confirming it. By USER for the
    // usual reason (two players behind one Radmin NAT each report their own matches). A
    // launcher makes two calls per reported match, so this is far above honest use.
    ReplayUploadUser: { scope: 'replay-up', keyKind: 'user', perMinute: 10,  perDay: 100  } as const,
    // Download links for a recording. By USER; a caster going through a tournament's
    // matches asks for one link per match, which a handful a minute covers.
    ReplayDownloadUser: { scope: 'replay-dl', keyKind: 'user', perMinute: 30, perDay: 500 } as const,
    // The launcher's Ranking > Matches view: one page of community matches per call, a
    // search waits 300 ms after the last keystroke, and "Load 30 more" is a click. By IP like
    // the other public read surfaces, with its own scope so it never starves them.
    MatchesBrowseIp:  { scope: 'mbrowse',   keyKind: 'ip',   perMinute: 30,  perDay: 1500 } as const,
} satisfies Record<string, RateLimitRule>;
