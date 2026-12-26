/**
 * Shared, content-free display helpers for Inbox review surfaces.
 * Native forms run on the host, so the host's locale and time zone are used.
 * The Rune panel formats with its own client I18n service instead.
 */

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export type TimeFormatter = (ms: number) => string;

function dateTimeFormatter(
    locale: string | readonly string[] | undefined,
    timeZone: string | undefined,
    options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
    const loc = (Array.isArray(locale) ? [...locale] : locale) as string | string[] | undefined;
    const candidates: Array<[string | string[] | undefined, string | undefined]> = [];
    if (timeZone) {
        candidates.push([loc, timeZone], [undefined, timeZone]);
    }
    candidates.push([loc, undefined], [undefined, undefined]);
    for (const [candidateLocale, candidateTimeZone] of candidates) {
        try {
            const candidateOptions = candidateTimeZone ? { ...options, timeZone: candidateTimeZone } : { ...options };
            return new Intl.DateTimeFormat(candidateLocale, candidateOptions);
        } catch {
            // A bad locale or time zone falls back to the host defaults below.
        }
    }
    return new Intl.DateTimeFormat(undefined, { ...options });
}

/** Format an authoritative item or snooze timestamp for display. */
export function formatLocalTime(ms: number, locale?: string | readonly string[], timeZone?: string): string {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "time unavailable";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "time unavailable";
    try {
        return dateTimeFormatter(locale, timeZone, DATE_OPTIONS).format(date);
    } catch {
        return "time unavailable";
    }
}

export type FormattedTimestamp = { relative: string; absolute: string };

/**
 * Absolute, locale- and time-zone-aware formatter used beside relative time
 * (for example in an accessible label or tooltip).
 */
export function formatAbsoluteTime(ms: number, locale?: string | readonly string[], timeZone?: string): string {
    return formatLocalTime(ms, locale, timeZone);
}

type LocalDateParts = { year: number; month: number; day: number };

function localDateParts(ms: number, timeZone?: string): LocalDateParts {
    const formatter = dateTimeFormatter("en-US-u-ca-gregory-nu-latn", timeZone, {
        calendar: "gregory",
        numberingSystem: "latn",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    });
    const parts = formatter.formatToParts(new Date(ms));
    let year = Number.NaN;
    let month = Number.NaN;
    let day = Number.NaN;
    for (const part of parts) {
        if (part.type === "year") year = Number(part.value);
        else if (part.type === "month") month = Number(part.value);
        else if (part.type === "day") day = Number(part.value);
    }
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
        const fallback = new Date(ms);
        return { year: fallback.getUTCFullYear(), month: fallback.getUTCMonth() + 1, day: fallback.getUTCDate() };
    }
    return { year, month, day };
}

function localDayNumber(ms: number, timeZone?: string): number {
    const parts = localDateParts(ms, timeZone);
    return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000);
}

/**
 * Calendar-day distance between `ms` and `now` in the supplied time zone
 * (positive when `ms` is in the past, 0 for today, 1 for yesterday).
 */
export function calendarDayOffset(ms: number, now: number, timeZone?: string): number | undefined {
    if (typeof ms !== "number" || !Number.isFinite(ms) || typeof now !== "number" || !Number.isFinite(now)) {
        return undefined;
    }
    try {
        return localDayNumber(now, timeZone) - localDayNumber(ms, timeZone);
    } catch {
        return undefined;
    }
}

/**
 * Locale-aware short date for items older than yesterday. The year is shown
 * only when it differs from the local year of `referenceMs`.
 */
export function formatShortDate(
    ms: number,
    locale?: string | readonly string[],
    timeZone?: string,
    referenceMs: number = Date.now(),
): string {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "time unavailable";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "time unavailable";
    const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
    if (typeof referenceMs === "number" && Number.isFinite(referenceMs)) {
        try {
            if (localDateParts(ms, timeZone).year !== localDateParts(referenceMs, timeZone).year) {
                options.year = "numeric";
            }
        } catch {
            options.year = "numeric";
        }
    }
    try {
        return dateTimeFormatter(locale, timeZone, options).format(date);
    } catch {
        return "time unavailable";
    }
}

/**
 * Relative wording from an authoritative timestamp and an explicit `now`.
 * Calendar days are resolved in `timeZone`, so crossing local midnight shows
 * "Yesterday" rather than a misleading hour count, including across DST.
 * Same-day timestamps show "Now", "Nm" or "Nh"; older items show a short date.
 */
export function formatRelativeTime(
    ms: number,
    now: number,
    locale?: string | readonly string[],
    timeZone?: string,
): string {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "time unavailable";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "time unavailable";
    if (typeof now !== "number" || !Number.isFinite(now)) return formatLocalTime(ms, locale, timeZone);

    const delta = now - ms;
    if (delta <= 0) return "Now";
    let offset: number | undefined;
    try {
        offset = calendarDayOffset(ms, now, timeZone);
    } catch {
        offset = undefined;
    }
    if (offset === 0) {
        if (delta < MINUTE_MS) return "Now";
        if (delta < HOUR_MS) return `${Math.floor(delta / MINUTE_MS)}m`;
        return `${Math.floor(delta / HOUR_MS)}h`;
    }
    if (offset === 1) return "Yesterday";
    return formatShortDate(ms, locale, timeZone, now);
}

/** Both compact relative wording and the full local absolute timestamp. */
export function formatTimestamp(
    ms: number,
    now: number,
    locale?: string | readonly string[],
    timeZone?: string,
): FormattedTimestamp {
    if (typeof ms !== "number" || !Number.isFinite(ms) || Number.isNaN(new Date(ms).getTime())) {
        return { relative: "time unavailable", absolute: "time unavailable" };
    }
    return {
        relative: formatRelativeTime(ms, now, locale, timeZone),
        absolute: formatLocalTime(ms, locale, timeZone),
    };
}

/**
 * Friendly conversation label from the server's verified names map. Unknown
 * sessions never reveal raw IDs or unverified titles.
 */
export function sessionLabel(
    names: Record<string, string> | undefined,
    id: string,
    currentID?: string,
    fallback = "another conversation",
): string {
    if (names && Object.prototype.hasOwnProperty.call(names, id)) {
        const title = names[id];
        if (typeof title === "string" && title.trim()) return title.trim();
    }
    return currentID !== undefined && id === currentID ? "this conversation" : fallback;
}

export const SESSION_UNAVAILABLE = "Conversation unavailable";

export type SessionNameOptions = {
    currentID?: string;
    currentLabel?: string;
    fallback?: string;
    shortRef?: boolean;
};

/**
 * Short opaque reference for machine session IDs only. Human-readable IDs,
 * paths, emails and short arbitrary strings never produce a reference.
 */
export function shortSessionRef(id: string): string | undefined {
    if (typeof id !== "string") return undefined;
    if (!/^(?:ses|session)[_-][A-Za-z0-9_-]{6,}$/.test(id)) return undefined;
    const body = id.replace(/^(?:ses|session)[_-]/, "");
    if (!/\d/.test(body) && body.length < 12) return undefined;
    return body.slice(-6);
}

/**
 * Muted conversation name sourced only from verified View.names. Missing names
 * fall back to "Conversation unavailable" (or a short opaque ref when asked
 * and the ID is machine-generated), never to an unverified title or raw ID.
 */
export function sessionDisplayName(
    names: Record<string, string> | undefined,
    id: string,
    options: SessionNameOptions = {},
): string {
    if (names && Object.prototype.hasOwnProperty.call(names, id)) {
        const title = names[id];
        if (typeof title === "string" && title.trim()) return title.trim();
    }
    if (options.currentID !== undefined && id === options.currentID) {
        return options.currentLabel ?? "this conversation";
    }
    if (options.shortRef) {
        const ref = shortSessionRef(id);
        if (ref) return `Conversation …${ref}`;
    }
    return options.fallback ?? SESSION_UNAVAILABLE;
}

/** Alias for surfaces that style this specifically as muted conversation text. */
export function mutedSessionName(
    names: Record<string, string> | undefined,
    id: string,
    options: SessionNameOptions = {},
): string {
    return sessionDisplayName(names, id, options);
}

export function itemCount(count: number): string {
    return `${count} ${count === 1 ? "item" : "items"}`;
}

export function formatSnooze(minutes: number): string {
    if (minutes === 60) return "1 hour";
    if (minutes % 60 === 0) return `${minutes / 60} hours`;
    if (minutes === 1) return "1 minute";
    return `${minutes} minutes`;
}
