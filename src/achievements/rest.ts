/**
 * Achievements over REST (design 121 in the launcher repo).
 *
 * <p>`GET /users/:userId/achievements?general=1&mod=<key>` — one list's medals, with progress: the
 * general ones (design 169), or with `mod` that mod's own. Public like the rest of a profile; a
 * private rating hides them from everybody but their owner. Never a 404 for an unknown player (he
 * simply has nothing), so a 404 here means "a server without achievements", which is how the launcher
 * knows to hide the section. Without `general`, the answer is the one an older launcher knows: a
 * mod's list with the general medals in it.</p>
 *
 * <p>`POST /me/achievements/seen` — the launcher showed these medals' celebration. Only ever the
 * caller's own rows. With no items, every unseen medal of his.</p>
 *
 * <p>A player reading his OWN medals is evaluated first, so a medal the hooks missed (a timer lost
 * to a restart, a route that settles a tournament without finishing it) arrives on his next look
 * at worst, in `unseen`, with its celebration.</p>
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context';
import { Errors } from '../lib/errors';
import { requireAuth } from '../middleware/auth';
import { ipRateLimit, userRateLimit, Limits } from '../middleware/rateLimit';
import { isRatingPrivate } from '../elo/ratingPrivacy';
import { GENERAL_KEY, modKeyOf } from './catalog';
import { evaluate, modsOf } from './evaluate';
import { evaluateAndAward, listEarned, loadEvalInput, markSeen, medalMatches } from './store';
import { buildLegacyPayload, buildPayload } from './payload';

const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function registerAchievementsRest(app: FastifyInstance, ctx: AppContext): void {
    app.get('/users/:userId/achievements', {
        preHandler: [ipRateLimit(ctx, Limits.AchievementsIp)],
    }, async (req, reply) => {
        const { userId } = req.params as { userId: string };
        if (!USER_ID.test(userId)) throw Errors.BadRequest('Unknown player.');
        const self = req.userId === userId;
        const q = req.query as { mod?: unknown; general?: unknown } | undefined;
        const asked = typeof q?.mod === 'string' ? modKeyOf(q.mod.slice(0, 64)) : '';
        const general = q?.general === '1';

        const ratingPrivate = isRatingPrivate(userId);
        if (ratingPrivate && !self) {
            const nothing = { mods: [], progress: undefined, earned: [], self, ratingPrivate };
            return general
                ? buildPayload({ modKey: asked || GENERAL_KEY, ...nothing })
                : buildLegacyPayload({ modKey: asked || 'wol', ...nothing });
        }

        let progress;
        let mods: string[];
        if (self) {
            const r = await evaluateAndAward(ctx, userId);
            progress = r.progress;
            mods = [...progress.keys()].filter((k) => k !== GENERAL_KEY);
        } else {
            const input = await loadEvalInput(ctx.db, userId, Date.now());
            progress = evaluate(input);
            mods = modsOf(input);
        }
        const earned = await listEarned(ctx.db, userId);
        if (self) void reply.header('Cache-Control', 'private, no-store');
        if (general) {
            const modKey = asked || GENERAL_KEY;
            const matches = await medalMatches(ctx.db, userId, earned.filter((r) => r.mod_key === modKey));
            return buildPayload({
                modKey, mods: [GENERAL_KEY, ...mods], progress: progress.get(modKey), earned, self, ratingPrivate, matches,
            });
        }
        const modKey = asked || mods[0] || earned.find((r) => r.mod_key !== GENERAL_KEY)?.mod_key || 'wol';
        return buildLegacyPayload({ modKey, mods, progress, earned, self, ratingPrivate });
    });

    app.post('/me/achievements/seen', {
        preHandler: [requireAuth(), userRateLimit(ctx, Limits.AchievementsSeenUser)],
    }, async (req) => {
        const body = (req.body ?? {}) as { items?: unknown };
        const items = Array.isArray(body.items)
            ? (body.items as unknown[])
                .filter((x): x is { mod: string; id: string; tier: number } =>
                    !!x && typeof x === 'object'
                    && typeof (x as { mod?: unknown }).mod === 'string'
                    && typeof (x as { id?: unknown }).id === 'string'
                    && Number.isInteger((x as { tier?: unknown }).tier))
                .slice(0, 50)
            : undefined;
        await markSeen(ctx.db, req.userId!, items);
        return { ok: true };
    });
}
