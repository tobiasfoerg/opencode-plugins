import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { formatLocalTime, formatSnooze, itemCount, sessionLabel } from "../src/lib/format.ts";

test("formatLocalTime uses the provided locale and time zone and handles bad values", () => {
    const ms = Date.UTC(2026, 11, 24, 14, 15);
    assert.equal(formatLocalTime(ms, "en-US", "America/New_York"), "Dec 24, 2026, 9:15 AM");
    assert.equal(formatLocalTime(ms, "de-DE", "Europe/Berlin"), "24. Dez. 2026, 15:15");
    assert.equal(formatLocalTime(Number.NaN, "en-US", "UTC"), "time unavailable");
    assert.equal(formatLocalTime(Number.POSITIVE_INFINITY, "en-US", "UTC"), "time unavailable");
    assert.equal(formatLocalTime("not-a-number" as unknown as number, "en-US", "UTC"), "time unavailable");
});

test("sessionLabel uses verified names only and friendly fallbacks without raw IDs", () => {
    assert.equal(sessionLabel({ ses_a: "  Project planning  " }, "ses_a", "ses_a"), "Project planning");
    assert.equal(sessionLabel(undefined, "ses_a", "ses_a"), "this conversation");
    assert.equal(sessionLabel({}, "ses_a", "ses_b"), "another conversation");
    assert.equal(sessionLabel({ ses_a: "   " }, "ses_a", "ses_a"), "this conversation");
    assert.equal(
        sessionLabel({ ses_other: "Other" }, "ses_a", "ses_b", "the selected conversation"),
        "the selected conversation",
    );
    assert.equal(
        sessionLabel(Object.create({ inherited: "bad" }) as Record<string, string>, "inherited", "ses_a"),
        "another conversation",
    );
});

test("count and snooze helpers use friendly singular and plural labels", () => {
    assert.equal(itemCount(0), "0 items");
    assert.equal(itemCount(1), "1 item");
    assert.equal(itemCount(2), "2 items");
    assert.equal(formatSnooze(1), "1 minute");
    assert.equal(formatSnooze(15), "15 minutes");
    assert.equal(formatSnooze(60), "1 hour");
    assert.equal(formatSnooze(240), "4 hours");
});
