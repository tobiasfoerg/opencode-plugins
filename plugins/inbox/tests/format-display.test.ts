import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
    SESSION_UNAVAILABLE,
    formatAbsoluteTime,
    formatRelativeTime,
    formatShortDate,
    formatTimestamp,
    mutedSessionName,
    sessionDisplayName,
    shortSessionRef,
} from "../src/lib/format.ts";

test("absolute formatting honors explicit locale and IANA time zone across DST", () => {
    const winter = Date.UTC(2026, 0, 15, 12, 0);
    const summer = Date.UTC(2026, 6, 15, 12, 0);
    assert.equal(formatAbsoluteTime(winter, "en-US", "America/New_York"), "Jan 15, 2026, 7:00 AM");
    assert.equal(formatAbsoluteTime(summer, "en-US", "America/New_York"), "Jul 15, 2026, 8:00 AM");
    assert.equal(formatAbsoluteTime(winter, "de-DE", "Europe/Berlin"), "15. Jan. 2026, 13:00");
    assert.equal(formatAbsoluteTime(summer, "de-DE", "Europe/Berlin"), "15. Juli 2026, 14:00");
    // Spring-forward day: 01:30 EST becomes 03:30 EDT one hour later.
    assert.equal(formatAbsoluteTime(Date.UTC(2026, 2, 8, 6, 30), "en-US", "America/New_York"), "Mar 8, 2026, 1:30 AM");
    assert.equal(formatAbsoluteTime(Date.UTC(2026, 2, 8, 7, 30), "en-US", "America/New_York"), "Mar 8, 2026, 3:30 AM");
    assert.equal(formatAbsoluteTime(Number.NaN, "en-US", "UTC"), "time unavailable");
    assert.equal(formatAbsoluteTime(Number.POSITIVE_INFINITY, "en-US", "UTC"), "time unavailable");
});

test("relative wording uses supplied now and time zone deterministically", () => {
    const now = Date.UTC(2026, 11, 24, 18, 0);
    assert.equal(formatRelativeTime(now - 20_000, now, "en-US", "UTC"), "Now");
    assert.equal(formatRelativeTime(now, now, "en-US", "UTC"), "Now");
    assert.equal(formatRelativeTime(now - 5 * 60_000, now, "en-US", "UTC"), "5m");
    assert.equal(formatRelativeTime(now - 2 * 3_600_000, now, "en-US", "UTC"), "2h");
    assert.equal(formatRelativeTime(now + 60_000, now, "en-US", "UTC"), "Now");
    assert.equal(formatRelativeTime(Date.UTC(2026, 11, 22, 12), now, "en-US", "UTC"), "Dec 22");
    assert.equal(formatRelativeTime(Date.UTC(2025, 11, 22, 12), now, "en-US", "UTC"), "Dec 22, 2025");
    assert.equal(formatRelativeTime(now - 120_000, now, "de-DE", "UTC"), "2m");
    assert.equal(formatRelativeTime(Date.UTC(2026, 11, 22, 12), now, "de-DE", "Europe/Berlin"), "22. Dez.");
    // Deterministic for the same inputs regardless of when tests run.
    assert.equal(formatRelativeTime(now - 7_200_000, now, "en-US", "UTC"), "2h");
});

test("relative wording crosses local midnight instead of showing misleading elapsed hours", () => {
    const at = Date.UTC(2026, 11, 24, 4, 30); // Dec 23 23:30 in New York
    const now = Date.UTC(2026, 11, 24, 5, 30); // Dec 24 00:30 in New York
    assert.equal(formatRelativeTime(at, now, "en-US", "America/New_York"), "Yesterday");
    assert.equal(formatRelativeTime(at, now, "en-US", "UTC"), "1h");
    assert.equal(formatRelativeTime(at, now, "de-DE", "Europe/Berlin"), "1h");
    // Tiny elapsed time still reads as Yesterday after local midnight.
    const late = Date.UTC(2026, 11, 24, 4, 59, 30);
    assert.equal(formatRelativeTime(late, now, "en-US", "America/New_York"), "Yesterday");
    assert.equal(formatRelativeTime(late, now, "en-US", "UTC"), "30m");
});

test("relative wording stays calendar-aware across DST transitions", () => {
    const beforeSpring = Date.UTC(2026, 2, 8, 6, 30); // Mar 8 01:30 EST
    const afterSpring = Date.UTC(2026, 2, 8, 7, 30); // Mar 8 03:30 EDT
    assert.equal(formatRelativeTime(beforeSpring, afterSpring, "en-US", "America/New_York"), "1h");
    // 22 elapsed hours later it is already the next local calendar day.
    const nextMorning = Date.UTC(2026, 2, 9, 4, 30); // Mar 9 00:30 EDT
    assert.equal(formatRelativeTime(beforeSpring, nextMorning, "en-US", "America/New_York"), "Yesterday");
    // Fall back: wall time repeats but elapsed and calendar date remain authoritative.
    const beforeFall = Date.UTC(2026, 10, 1, 5, 30); // Nov 1 01:30 EDT
    const afterFall = Date.UTC(2026, 10, 1, 6, 30); // Nov 1 01:30 EST
    assert.equal(formatRelativeTime(beforeFall, afterFall, "en-US", "America/New_York"), "1h");
    const nextDay = Date.UTC(2026, 10, 2, 5, 30); // Nov 2 00:30 EST
    assert.equal(formatRelativeTime(beforeFall, nextDay, "en-US", "America/New_York"), "Yesterday");
});

test("short dates localize and only include the year when it differs", () => {
    const reference = Date.UTC(2026, 11, 24, 12);
    assert.equal(formatShortDate(Date.UTC(2026, 11, 18, 12), "en-US", "UTC", reference), "Dec 18");
    assert.equal(formatShortDate(Date.UTC(2025, 11, 18, 12), "en-US", "UTC", reference), "Dec 18, 2025");
    assert.equal(formatShortDate(Date.UTC(2026, 11, 18, 12), "de-DE", "Europe/Berlin", reference), "18. Dez.");
    assert.equal(formatShortDate(Number.NaN, "en-US", "UTC", reference), "time unavailable");
});

test("formatTimestamp returns relative wording plus absolute locale time", () => {
    const now = Date.UTC(2026, 11, 24, 16, 15);
    const at = Date.UTC(2026, 11, 24, 14, 15);
    assert.deepEqual(formatTimestamp(at, now, "en-US", "America/New_York"), {
        relative: "2h",
        absolute: "Dec 24, 2026, 9:15 AM",
    });
    assert.deepEqual(formatTimestamp(Number.NaN, now, "en-US", "America/New_York"), {
        relative: "time unavailable",
        absolute: "time unavailable",
    });
    // Invalid now falls back to absolute rather than throwing.
    assert.equal(formatRelativeTime(at, Number.NaN, "en-US", "America/New_York"), "Dec 24, 2026, 9:15 AM");
    assert.equal(formatRelativeTime(Number.NaN, now, "en-US", "America/New_York"), "time unavailable");
});

test("session display names use verified names only and safe unavailable fallbacks", () => {
    const names = { ses_abc123: "  Project planning  ", other: "Design review" };
    assert.equal(sessionDisplayName(names, "ses_abc123"), "Project planning");
    assert.equal(mutedSessionName(names, "other"), "Design review");
    assert.equal(sessionDisplayName(names, "missing"), SESSION_UNAVAILABLE);
    assert.equal(sessionDisplayName(undefined, "missing"), "Conversation unavailable");
    assert.equal(sessionDisplayName(undefined, "ses_abc123", { currentID: "ses_abc123" }), "this conversation");
    assert.equal(
        sessionDisplayName(undefined, "ses_abc123", { currentID: "ses_abc123", currentLabel: "This conversation" }),
        "This conversation",
    );
    assert.equal(
        sessionDisplayName({}, "ses_abc123", { fallback: "the source conversation" }),
        "the source conversation",
    );
    // Inherited or blank entries are never trusted.
    assert.equal(
        sessionDisplayName(Object.create({ inherited: "Bad" }) as Record<string, string>, "inherited"),
        SESSION_UNAVAILABLE,
    );
    assert.equal(sessionDisplayName({ ses_abc123: "   " }, "ses_abc123", { shortRef: true }), "Conversation …abc123");
});

test("short opaque references are limited to machine-like session IDs", () => {
    assert.equal(shortSessionRef("ses_abc123"), "abc123");
    assert.equal(shortSessionRef("session-1234567890abcdef"), "abcdef");
    assert.equal(shortSessionRef("ses_project"), undefined);
    assert.equal(shortSessionRef("project-planning"), undefined);
    assert.equal(shortSessionRef("ses_a"), undefined);
    assert.equal(shortSessionRef("../ses_abc123"), undefined);
    assert.equal(shortSessionRef("ses_abc123/../../secret"), undefined);
    assert.equal(shortSessionRef("person@example.com"), undefined);
    assert.equal(sessionDisplayName({}, "project-planning", { shortRef: true }), SESSION_UNAVAILABLE);
    assert.equal(sessionDisplayName({}, "person@example.com", { shortRef: true }), SESSION_UNAVAILABLE);
    assert.equal(sessionDisplayName({}, "ses_abc123", { shortRef: true }), "Conversation …abc123");
    assert.equal(sessionDisplayName({}, "ses_abc123"), SESSION_UNAVAILABLE);
});
