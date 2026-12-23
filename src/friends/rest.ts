/**
 * Friends over REST; the other person's launcher is told over the global socket.
 *
 * <p>`GET /social` is the whole window in one answer (friends, requests both ways, the blocked,
 * the conversations and the settings), so opening it is one request and not five.</p>
 */
import type { FastifyInstance } from 'fastify';
import { Errors, HttpError } from '../lib/errors';
import { requireAuth } from '../middleware/auth';
import { userRateLimit, Limits } from '../middleware/rateLimit';
import type { AppContext } from '../context';
import * as messages from '../messages/store';
import * as store from './store';

const REFUSALS: Record<Exclude<store.FriendRefusal, 'not_found' | 'self'>, [number, string]> = {
    // A block either way, in one word: never which side blocked.
    friend_refused: [403, 'This player cannot be added as a friend.'],
    friend_limit: [409, `A list of friends holds ${store.MAX_FRIENDS} at most.`],
    friend_pending_limit: [429, 'Too many requests are waiting for an answer.'],
    friend_daily_limit: [429, 'You sent too many friend requests today.'],
    friend_wait: [429, `This player said no; wait ${store.DECLINE_WAIT_DAYS} days before asking again.`],
};

const other = (req: { params: unknown }): string => (req.params as { userId?: string }).userId ?? '';

export function registerFriendsRest(app: FastifyInstance, ctx: AppContext): void {
    const read = [requireAuth(), userRateLimit(ctx, Limits.SocialReadUser)];
    const write = [requireAuth(), userRateLimit(ctx, Limits.SocialWriteUser)];

    /** Tells `to` what the two are now, from `to`'s side. Best-effort, like every doorbell here. */
    const ring = async (from: string, to: string, state: store.FriendState): Promise<void> => {
        const user = await messages.person(ctx.db, from);
        if (user) ctx.globalChat.sendToFeature(to, store.FRIENDS_FEATURE, { type: 'friend_update', user, state });
    };

    app.get('/social', { preHandler: read }, async (req) => {
        const me = req.userId!;
        const now = Date.now();
        const [lists, blocked, conversations, settings] = await Promise.all([
            store.lists(ctx.db, me), messages.blockedBy(ctx.db, me),
            messages.conversations(ctx.db, me, now), store.settings(ctx.db, me),
        ]);
        return { ...lists, blocked, conversations, settings };
    });

    app.post('/social/settings', { preHandler: write }, async (req) => {
        const patch = store.parseSettings(req.body);
        if ('error' in patch) throw Errors.BadRequest(patch.error);
        const settings = await store.saveSettings(ctx.db, req.userId!, patch);
        // Seen or not takes effect now, on everybody's players list, not at the next reconnect.
        if (patch.appear_offline !== undefined) ctx.globalChat.setAppearOffline(req.userId!, settings.appear_offline);
        return settings;
    });

    app.post('/friends/:userId', { preHandler: write }, async (req) => {
        const me = req.userId!;
        const to = other(req);
        const out = await store.request(ctx.db, me, to, Date.now());
        if ('refusal' in out) {
            if (out.refusal === 'not_found') throw Errors.NotFound('Player');
            if (out.refusal === 'self') throw Errors.BadRequest('You cannot add yourself.');
            const [status, message] = REFUSALS[out.refusal];
            throw new HttpError(status, out.refusal, message, out.details);
        }
        // `outgoing` here is `incoming` there, and `friends` is the same from both sides.
        if (out.changed) await ring(me, to, out.state === 'friends' ? 'friends' : 'incoming');
        return { state: out.state };
    });

    app.delete('/friends/:userId', { preHandler: write }, async (req) => {
        const me = req.userId!;
        const to = other(req);
        if (to === me) throw Errors.BadRequest('You cannot remove yourself.');
        const before = await store.remove(ctx.db, me, to, Date.now());
        // The launcher shows no card for `none`: the other side's list simply drops the line.
        if (before !== 'none') await ring(me, to, 'none');
        return { state: 'none' };
    });
}
