/**
 * Who a chat line names with "@". The launcher sends the ids it thinks it mentioned and this is
 * the check: an id counts only if that player's name really is in the text, so a client cannot
 * ring somebody's bell with a line that does not name them.
 */
export const MAX_MENTIONS = 5;

const WORD = /[\p{L}\p{N}_]/u;

/** Whether `body` holds "@login" as a whole name: "@kai" is not in "@kaiser", and "@kai." is. */
export function names(body: string, login: string): boolean {
    if (!login) return false;
    const text = body.toLowerCase();
    const needle = `@${login.toLowerCase()}`;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
        const before = text[at - 1] ?? '';
        const after = text[at + needle.length] ?? '';
        const next = text[at + needle.length + 1] ?? '';
        // Discord names hold dots, so a dot ends the name only when nothing follows it.
        if (!WORD.test(before) && !WORD.test(after) && !(after === '.' && WORD.test(next))) return true;
    }
    return false;
}

export function validMentions(raw: unknown, body: string, loginOf: (id: string) => string | undefined): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const id of new Set(raw.slice(0, 20))) {
        if (typeof id !== 'string') continue;
        const login = loginOf(id);
        if (login && names(body, login)) out.push(id);
        if (out.length === MAX_MENTIONS) break;
    }
    return out;
}
