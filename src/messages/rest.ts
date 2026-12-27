/**
 * Private messages over REST; the receiver's launcher is told over the global socket.
 *
 * <p>Sending is a request and not a frame because it needs an answer: "they do not receive
 * messages" has to reach the box it was typed in, with the text still there.</p>
 */
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { Errors, HttpError } from '../lib/errors';
import { requireAuth } from '../middleware/auth';
import { userRateLimit, Limits } from '../middleware/rateLimit';
import type { AppContext } from '../context';
import * as store from './store';
import { FRIENDS_FEATURE } from '../friends/store';

/** What a launcher says in its hello when it draws private messages. */
export const MESSAGES_FEATURE = 'direct_messages';

const REFUSALS: Record<Exclude<store.Refusal, 'not_found'>, [number, string]> = {
    you_blocked: [409, 'You blocked this player.'],
    you_are_off: [409, 'You have private messages turned off.'],
    refused: [403, 'This player is not receiving your messages.'],
    waiting: [429, 'Wait for them to read what you already sent.'],
    too_many_people: [429, 'You wrote to too many new people today.'],
};

const other = (req: { params: unknown }): string => (req.params as { userId?: string }).userId ?? '';

export function registerMessagesRest(app: FastifyInstance, ctx: AppContext): void {
    const read = [requireAuth(), userRateLimit(ctx, Limits.MessagesReadUser)];
    const write = [requireAuth(), userRateLimit(ctx, Limits.MessagesSendUser)];

    app.get('/messages', { preHandler: read }, async (req) => {
        const me = req.userId!;
        const [conversations, blocked, receive] = await Promise.all([
            store.conversations(ctx.db, me, Date.now()), store.blockedBy(ctx.db, me), store.receives(ctx.db, me),
        ]);
        return { conversations, blocked, receive };
    });

    app.get('/messages/:userId', { preHandler: read }, async (req) => {
        const who = await store.person(ctx.db, other(req));
        if (!who) throw Errors.NotFound('Player');
        const before = Number((req.query as { before?: string } | undefined)?.before);
        const p = await store.page(ctx.db, req.userId!, who.user_id,
            Number.isSafeInteger(before) && before > 0 ? before : null, Date.now());
        // `can_reply`: this server takes `reply_to`. Without it a launcher draws no "Reply".
        return { user: who, ...p, can_reply: true };
    });

    app.post('/messages/:userId', { preHandler: write }, async (req) => {
        const me = req.userId!;
        const to = other(req);
        const { body: raw, reply_to: answers } = (req.body ?? {}) as { body?: unknown; reply_to?: unknown };
        const body = typeof raw === 'string' ? raw.trim() : '';
        if (!body) throw Errors.BadRequest('body required');
        if (body.length > store.MAX_BODY) throw Errors.BadRequest(`Max ${store.MAX_BODY} chars per message`);
        if (to === me) throw Errors.BadRequest('You cannot write to yourself.');
        // Timed out in the chat for spamming: not a way around it.
        if (ctx.globalChat.isMuted(me)) throw new HttpError(429, 'dm_muted', 'Muted for spamming.');

        const now = Date.now();
        const refusal = await store.refusalFor(ctx.db, me, to, now);
        if (refusal === 'not_found') throw Errors.NotFound('Player');
        if (refusal) {
            const [status, message] = REFUSALS[refusal];
            throw new HttpError(status, `dm_${refusal}`, message);
        }

        const message = await store.insertMessage(ctx.db, me, to, body, now,
            Number.isSafeInteger(answers) ? answers as number : null);
        const from = await store.person(ctx.db, me);
        ctx.globalChat.sendToFeature(to, MESSAGES_FEATURE, { type: 'direct_message', message, from });
        return { message };
    });

    app.post('/messages/:userId/read', { preHandler: read }, async (req) => {
        const upTo = Number((req.body as { up_to?: unknown } | null)?.up_to);
        if (!Number.isSafeInteger(upTo) || upTo <= 0) throw Errors.BadRequest('up_to required');
        return { read: await store.markRead(ctx.db, req.userId!, other(req), upTo, Date.now()) };
    });

    app.post('/blocks/:userId', { preHandler: write }, async (req) => {
        const who = await store.person(ctx.db, other(req));
        if (!who) throw Errors.NotFound('Player');
        if (who.user_id === req.userId) throw Errors.BadRequest('You cannot block yourself.');
        const { unfriended } = await store.block(ctx.db, req.userId!, who.user_id, Date.now());
        // The friendship or request it ended leaves the other launcher's list. `none` draws no
        // card there, so being blocked is not announced; only something that existed is undone.
        if (unfriended) {
            const me = await store.person(ctx.db, req.userId!);
            if (me) ctx.globalChat.sendToFeature(who.user_id, FRIENDS_FEATURE, { type: 'friend_update', user: me, state: 'none' });
        }
        return { blocked: true };
    });

    app.delete('/blocks/:userId', { preHandler: write }, async (req) => {
        await store.unblock(ctx.db, req.userId!, other(req));
        return { blocked: false };
    });

    // The launcher's "Receive private messages", from before the three-way `messages_from` of
    // POST /social/settings: on writes `all`, off writes `none`.
    app.post('/me/messages', { preHandler: write }, async (req) => {
        const on = (req.body as { receive?: unknown } | null)?.receive;
        if (typeof on !== 'boolean') throw Errors.BadRequest('receive must be true or false.');
        await store.setReceives(ctx.db, req.userId!, on);
        return { receive: on };
    });
}

/** Deletes what is past its 30 days, now and four times a day. */
export function scheduleMessagesPurge(ctx: AppContext, log: FastifyBaseLogger): NodeJS.Timeout {
    const run = async (): Promise<void> => {
        try {
            const deleted = await store.purge(ctx.db, Date.now());
            if (deleted > 0) log.info({ deleted }, 'Private messages: deleted past their 30 days');
        } catch (err) {
            log.warn({ err }, 'Private messages: the purge failed');
        }
    };
    void run();
    const timer = setInterval(() => void run(), 6 * 60 * 60 * 1000);
    timer.unref?.();
    return timer;
}
