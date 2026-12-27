/**
 * What a chat line answers. The launcher sends only the id of the message (`reply_to`); who wrote
 * it and what it said come from what the server keeps, so nobody can put words in another's mouth.
 */
export interface ChatReply {
    id: string;
    userId: string;
    login: string;
    /** The start of it, on one line. */
    body: string;
}

/** What fits over an answer. The whole message is still in the chat above it. */
export const MAX_QUOTE = 160;

export function quoted(body: string): string {
    // By code point: a cut through an emoji leaves half of it.
    const text = [...body.replace(/\s+/g, ' ').trim()];
    return text.length <= MAX_QUOTE ? text.join('') : text.slice(0, MAX_QUOTE - 1).join('').trimEnd() + '…';
}

/** The quote for `reply_to`, or nothing when the message is no longer in the chat: the answer is
 *  still said, only without it. */
export function replyIn(
    ring: ReadonlyArray<{ id: string; userId: string; login: string; body: string }>, raw: unknown,
): ChatReply | undefined {
    if (typeof raw !== 'string') return undefined;
    const said = ring.find((l) => l.id === raw);
    return said && { id: said.id, userId: said.userId, login: said.login, body: quoted(said.body) };
}
