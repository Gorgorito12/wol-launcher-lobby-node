/**
 * The date a tournament is due to start and the note its organiser leaves for the players (design
 * 155). A leaf that only reads what a request sent, pinned by `schedule.test.ts`.
 *
 * <p>The date tells people when to be there and nothing more: nothing starts on it, because nothing
 * automatic decides a tournament here (see lifecycle.ts). It may be in the past, since an organiser
 * who changes only the note sends back the date he had.</p>
 */
import { Errors } from '../lib/errors';
import { toSqliteText } from '../lib/time';

export const NOTE_MAX = 500;

/** A date further away than this is a typing mistake, and it would keep the tournament alive. */
export const MAX_DAYS_AHEAD = 366;

const DAY_MS = 24 * 60 * 60 * 1000;

/** An instant needs its zone: without one each reader would take it for his own. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** What `starts_at` asks for: undefined = leave it, null = no date, else the text to store. */
export function readStartsAt(raw: unknown, nowMs: number): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || raw === '') return null;
    const ms = typeof raw === 'string' && INSTANT.test(raw) ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1)) {
        throw Errors.BadRequest('starts_at must be an ISO-8601 instant with its zone');
    }
    if (ms > nowMs + MAX_DAYS_AHEAD * DAY_MS) throw Errors.BadRequest('starts_at is too far ahead');
    return toSqliteText(ms - (ms % 60_000));
}

/** What `note` asks for: undefined = leave it, null = no note, else the text, cut at the limit. */
export function readNote(raw: unknown): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw !== 'string') throw Errors.BadRequest('note must be text');
    const text = raw
        .replace(/\r\n?/g, '\n')
        // Everything a line of text has no use for; the line break stays.
        .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
        .trim()
        .slice(0, NOTE_MAX)
        .trim();
    return text === '' ? null : text;
}
