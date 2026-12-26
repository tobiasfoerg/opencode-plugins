import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { change, eventKey, put, remove, rows } from "../src/lib/attention.ts";
import type { Entry, Item, State } from "../src/lib/types.ts";

function makeState(pending: Entry[] = []): State {
    return {
        schema: 1,
        settings: { sessions: [], grants: [] },
        since: {},
        items: [],
        pending,
        versions: {},
        gap: false,
        sequence: 0,
    };
}

function entry(overrides: Partial<Entry> = {}): Entry {
    return { source: "src", event: "reply:m1", version: 1, at: 100, kind: "reply", message: "m1", ...overrides };
}

function must<T>(value: T | undefined, label = "expected value"): T {
    if (value === undefined) throw new Error(label);
    return value;
}

function item(state: State, id?: string): Item {
    const found = id === undefined ? state.items[0] : state.items.find((candidate) => candidate.id === id);
    return must(found, "expected item");
}

function rowIdFor(state: State, id: string, filter: "all" = "all") {
    return rows(state, filter, 0).find((row) => row.id === id);
}

test("eventKey distinguishes delimiters and source-event boundaries", () => {
    assert.equal(eventKey("a", "b:c"), JSON.stringify(["a", "b:c"]));
    assert.notEqual(eventKey("a:b", "c"), eventKey("a", "b:c"));
    assert.notEqual(eventKey("a\u0000b", "c"), eventKey("a", "b\u0000c"));
});

test("put accepts a new event once, keeps a stable id and increments revision only on new versions", () => {
    const state = makeState();
    assert.equal(put(state, entry()), true);
    const first = item(state);
    assert.equal(first.revision, 1);
    assert.equal(first.read, 0);
    assert.equal(first.saved, false);
    assert.equal(first.archived, false);
    assert.equal(first.snooze, 0);
    assert.equal(state.versions[eventKey("src", "reply:m1")], 1);

    // A retry of the same version changes nothing.
    const snapshot = structuredClone(state);
    assert.equal(put(state, entry()), false);
    assert.deepEqual(state, snapshot);

    // An older version is ignored, including after a newer version landed.
    assert.equal(put(state, entry({ version: 2, at: 110 })), true);
    assert.equal(item(state).revision, 2);
    const afterV2 = structuredClone(state);
    assert.equal(put(state, entry({ version: 1, at: 100 })), false);
    assert.deepEqual(state, afterV2);

    // A newer version of the same event updates the entry in place.
    assert.equal(put(state, entry({ version: 3, at: 120, message: "m1" })), true);
    assert.equal(state.items.length, 1);
    assert.equal(item(state).revision, 3);
    assert.equal(item(state).entries.length, 1);
    assert.equal(item(state).entries[0].version, 3);
    assert.equal(item(state).entries[0].at, 120);
});

test("put copies entries and ignores unknown fields", () => {
    const state = makeState();
    const incoming = entry({
        kind: "highlight",
        event: "highlight:h1",
        message: undefined,
        work: "w1",
        text: "update",
        action: undefined,
    }) as Entry & { extra?: string };
    delete incoming.message;
    incoming.extra = "not stored";
    assert.equal(put(state, incoming), true);
    incoming.text = "mutated later";
    const stored = item(state).entries[0];
    assert.equal(stored.text, "update");
    assert.equal("extra" in stored, false);
});

test("a stale receipt cannot acknowledge a re-created item with the same event and revision", () => {
    const state = makeState();
    put(state, entry());
    const { id, revision } = item(state);
    remove(state, () => true);
    assert.equal(put(state, entry({ version: 2 })), true);
    assert.equal(change(state, { id, revision, op: "read" }, 0), false);
    assert.equal(item(state).read, 0);
});

test("invalid versions are rejected without writing versions", () => {
    const state = makeState();
    for (const version of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.equal(put(state, entry({ version })), false);
    }
    assert.deepEqual(state.items, []);
    assert.deepEqual(state.versions, {});
});

test("reply and highlight for the same source message group into one item, while other messages stay separate", () => {
    const state = makeState();
    assert.equal(put(state, entry({ event: "reply:m1", at: 100 })), true);
    const itemId = item(state).id;
    assert.equal(
        put(state, entry({ kind: "highlight", event: "highlight:h1", message: "m1", at: 110, text: "done" })),
        true,
    );

    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].id, itemId);
    assert.equal(state.items[0].revision, 2);
    assert.equal(state.items[0].entries.length, 2);
    assert.deepEqual(
        state.items[0].entries.map((stored) => stored.event),
        ["reply:m1", "highlight:h1"],
    );

    const shown = rows(state, "all", 0);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].id, itemId);
    assert.equal(shown[0].kind, "highlight");
    assert.equal(shown[0].message, "m1");
    assert.equal(shown[0].at, 110);
    assert.equal(shown[0].revision, 2);

    // Same message reference in another source is a different item.
    assert.equal(put(state, entry({ source: "other", event: "reply:m1", message: "m1" })), true);
    // Different message in the same source is a different item.
    assert.equal(put(state, entry({ event: "reply:m2", message: "m2" })), true);
    assert.equal(state.items.length, 3);

    // Highlight event id alone does not tie it to a reply; the message reference does.
    assert.equal(
        put(state, entry({ kind: "highlight", event: "highlight:h2", message: undefined, text: "solo" })),
        true,
    );
    assert.equal(state.items.length, 4);
});

test("a highlight can arrive before its reply and still share the item", () => {
    const state = makeState();
    assert.equal(put(state, entry({ kind: "highlight", event: "highlight:h1", message: "m9", at: 50 })), true);
    assert.equal(put(state, entry({ event: "reply:m9", message: undefined, at: 60 })), true);
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].revision, 2);
    assert.equal(state.items[0].entries.length, 2);
    assert.equal(rows(state, "all", 0)[0].message, "m9");
    assert.equal(rows(state, "all", 0)[0].kind, "highlight");
});

test("reply event suffix supplies message id when message field is omitted", () => {
    const state = makeState();
    assert.equal(put(state, entry({ event: "reply:m7", message: undefined })), true);
    assert.equal(rows(state, "all", 0)[0].message, "m7");
    assert.equal(put(state, entry({ kind: "highlight", event: "highlight:h7", message: "m7" })), true);
    assert.equal(state.items.length, 1);
});

test("distinct work updates remain separate rows with the same opaque group", () => {
    const state = makeState();
    const work = JSON.stringify(["opaque", { id: 1 }]);
    assert.equal(put(state, entry({ event: "reply:m1", message: "m1", work })), true);
    assert.equal(put(state, entry({ event: "reply:m2", message: "m2", work })), true);
    assert.equal(
        put(
            state,
            entry({
                kind: "request",
                event: "permission:p1",
                message: undefined,
                action: { kind: "permission", id: "p1" },
                work,
            }),
        ),
        true,
    );

    assert.equal(state.items.length, 3);
    const shown = rows(state, "all", 0);
    assert.equal(shown.length, 3);
    assert.ok(shown.every((row) => row.group === work));
    assert.equal(new Set(shown.map((row) => row.id)).size, 3);
});

test("a material update restores the archived item and its archived work group only", () => {
    const state = makeState();
    put(state, entry({ event: "reply:m1", message: "m1", work: "w1" }));
    put(state, entry({ event: "reply:m2", message: "m2", work: "w1" }));
    put(state, entry({ event: "reply:m3", message: "m3", work: "w2" }));
    const [a, b, c] = state.items;
    for (const target of state.items) {
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "archive" }, 50), true);
    }
    assert.equal(rows(state, "review", 50).length, 0);

    // A retry is not material and does not resurface anything.
    assert.equal(put(state, entry({ event: "reply:m1", message: "m1", work: "w1" })), false);
    assert.ok(state.items.every((target) => target.archived));

    // A newer version for a is material: a and its archived sibling b restore; c stays archived.
    assert.equal(put(state, entry({ event: "reply:m1", version: 2, message: undefined, work: "w1", at: 200 })), true);
    assert.equal(item(state, a.id).archived, false);
    assert.equal(item(state, b.id).archived, false);
    assert.equal(item(state, c.id).archived, true);
    assert.equal(rows(state, "review", 0).length, 2);

    // Restoring one item does not silently change unrelated state.
    assert.equal(change(state, { id: a.id, revision: item(state, a.id).revision, op: "archive" }, 50), true);
    assert.equal(change(state, { id: a.id, revision: item(state, a.id).revision, op: "restore" }, 50), true);
    assert.equal(item(state, b.id).archived, false);
    assert.equal(item(state, c.id).archived, true);
});

test("a new update in a work group also restores archived siblings", () => {
    const state = makeState();
    put(state, entry({ event: "reply:m1", message: "m1", work: "w1" }));
    const first = item(state);
    change(state, { id: first.id, revision: first.revision, op: "archive" }, 10);
    assert.equal(put(state, entry({ event: "reply:m2", message: "m2", work: "w1" })), true);
    assert.equal(item(state, first.id).archived, false);
    assert.equal(rows(state, "review", 0).length, 2);
});

test("remove retracts entries, purges empty items and tombstones each removed event", () => {
    const state = makeState();
    const pending = [entry({ event: "reply:p", message: "p" })];
    put(state, entry({ source: "s1", event: "reply:m1", message: "m1" }));
    put(state, entry({ source: "s2", event: "reply:m2", message: "m2" }));
    state.pending = pending;

    assert.equal(
        remove(state, (candidate) => candidate.source === "s1"),
        true,
    );
    assert.equal(state.items.length, 1);
    assert.equal(item(state).entries[0].source, "s2");
    assert.equal(state.versions[eventKey("s1", "reply:m1")], -1);
    assert.equal(state.versions[eventKey("s2", "reply:m2")], 1);
    assert.deepEqual(state.pending, pending);

    // Replaying the retracted version or an older version does not resurrect it.
    assert.equal(put(state, entry({ source: "s1", event: "reply:m1", message: "m1" })), false);
    assert.equal(put(state, entry({ source: "s1", event: "reply:m1", message: "m1", version: 1 })), false);
    assert.equal(state.items.length, 1);

    // A newer authorized version can re-enter after the tombstone.
    assert.equal(put(state, entry({ source: "s1", event: "reply:m1", message: "m1", version: 2, at: 300 })), true);
    assert.equal(state.items.length, 2);
    assert.equal(state.versions[eventKey("s1", "reply:m1")], 2);

    // A predicate that matches nothing reports false and leaves versions alone.
    const snapshot = structuredClone(state);
    assert.equal(
        remove(state, (candidate) => candidate.source === "missing"),
        false,
    );
    assert.deepEqual(state, snapshot);
});

test("partial group retraction keeps authorized entries, bumps revision and tombstones only removed entries", () => {
    const state = makeState();
    put(state, entry({ event: "reply:m1", message: "m1", work: "w1", text: "reply text" }));
    put(state, entry({ kind: "highlight", event: "highlight:h1", message: "m1", work: "w1", text: "handoff text" }));
    const id = item(state).id;
    change(state, { id, revision: item(state).revision, op: "read" }, 0);
    assert.equal(item(state).read, 2);

    assert.equal(
        remove(state, (candidate) => candidate.event === "highlight:h1"),
        true,
    );
    const kept = item(state);
    assert.equal(kept.entries.length, 1);
    assert.equal(kept.entries[0].event, "reply:m1");
    assert.equal(kept.revision, 3);
    assert.equal(kept.read, 2);
    assert.equal(rows(state, "all", 0)[0].unread, true);
    assert.equal(rows(state, "all", 0)[0].kind, "reply");
    assert.equal("text" in rows(state, "all", 0)[0], false);
    assert.equal(state.versions[eventKey("src", "highlight:h1")], -1);
    assert.equal(state.versions[eventKey("src", "reply:m1")], 1);

    // Retracting the highlight again matches nothing.
    assert.equal(
        remove(state, (candidate) => candidate.event === "highlight:h1"),
        false,
    );
    // Retrying the retracted highlight is ignored.
    assert.equal(
        put(state, entry({ kind: "highlight", event: "highlight:h1", message: "m1", work: "w1", text: "again" })),
        false,
    );
    assert.equal(item(state).entries.length, 1);

    // Retracting the last entry removes the item entirely.
    assert.equal(
        remove(state, (candidate) => candidate.event === "reply:m1"),
        true,
    );
    assert.equal(state.items.length, 0);
    assert.equal(state.versions[eventKey("src", "reply:m1")], -1);
});

test("a retracted item's text is gone from state and rows", () => {
    const state = makeState();
    put(state, entry({ kind: "highlight", event: "highlight:h1", message: undefined, text: "private handoff" }));
    assert.equal(JSON.stringify(state).includes("private handoff"), true);
    remove(state, () => true);
    assert.equal(state.items.length, 0);
    assert.equal(JSON.stringify(state.items).includes("private handoff"), false);
    assert.equal(JSON.stringify(rows(state, "all", 0)).includes("private handoff"), false);
});

test("read acknowledges the selected revision and newer revisions stay unread", () => {
    const state = makeState();
    put(state, entry());
    const id = item(state).id;
    assert.equal(change(state, { id, revision: 1, op: "read" }, 0), true);
    assert.equal(item(state).read, 1);
    assert.equal(rows(state, "unread", 0).length, 0);

    // Repeating the receipt is a no-op.
    assert.equal(change(state, { id, revision: 1, op: "read" }, 0), false);

    // New material while read bumps revision and is unread again.
    assert.equal(put(state, entry({ version: 2, at: 150 })), true);
    assert.equal(item(state).revision, 2);
    assert.equal(item(state).read, 1);
    assert.equal(rows(state, "unread", 0).length, 1);
    assert.equal(rowIdFor(state, id)?.unread, true);

    // Another item's receipt never acknowledges this one.
    assert.equal(put(state, entry({ event: "reply:m2", message: "m2" })), true);
    const second = must(state.items.find((candidate) => candidate.id !== id));
    assert.equal(change(state, { id: second.id, revision: 1, op: "read" }, 0), true);
    assert.equal(item(state, id).read, 1);
    assert.equal(change(state, { id: second.id, revision: 1, op: "read" }, 0), false);
    assert.equal(item(state, id).read, 1);
});

test("stale read receipts acknowledge only the older displayed revision", () => {
    const state = makeState();
    put(state, entry());
    const id = item(state).id;
    put(state, entry({ version: 2, at: 150 }));
    assert.equal(item(state).revision, 2);

    // A stale Mark read for revision 1 records revision 1, leaving revision 2 unread.
    assert.equal(change(state, { id, revision: 1, op: "read" }, 0), true);
    assert.equal(item(state).read, 1);
    assert.equal(rows(state, "unread", 0).length, 1);
    assert.equal(change(state, { id, revision: 1, op: "read" }, 0), false);

    // A receipt for a revision beyond the current one is rejected.
    assert.equal(change(state, { id, revision: 3, op: "read" }, 0), false);
    assert.equal(change(state, { id, revision: 0, op: "read" }, 0), false);

    // The current revision can then be acknowledged.
    assert.equal(change(state, { id, revision: 2, op: "read" }, 0), true);
    assert.equal(item(state).read, 2);
    assert.equal(rows(state, "unread", 0).length, 0);
});

test("mutations other than read require the exact current revision and known item", () => {
    const state = makeState();
    put(state, entry());
    const id = item(state).id;
    put(state, entry({ version: 2, at: 150 }));
    const before = structuredClone(state);

    for (const op of ["unread", "resolve", "save", "unsave", "archive", "restore", "snooze", "unsnooze"] as const) {
        assert.equal(change(state, { id, revision: 1, op, until: 500 }, 0), false, `stale ${op}`);
        assert.equal(change(state, { id, revision: 3, op, until: 500 }, 0), false, `future ${op}`);
    }
    assert.equal(change(state, { id: "missing", revision: 2, op: "read" }, 0), false);
    assert.equal(change(state, { id: "missing", revision: 2, op: "save" }, 0), false);
    assert.deepEqual(state, before);
});

test("marking unread is idempotent and bound to revision", () => {
    const state = makeState();
    put(state, entry());
    const id = item(state).id;
    assert.equal(change(state, { id, revision: 1, op: "unread" }, 0), false);
    change(state, { id, revision: 1, op: "read" }, 0);
    assert.equal(change(state, { id, revision: 1, op: "unread" }, 0), true);
    assert.equal(item(state).read, 0);
    assert.equal(rows(state, "unread", 0).length, 1);
    assert.equal(change(state, { id, revision: 1, op: "unread" }, 0), false);
});

test("saving, archiving and snoozing never change read or resolve state", () => {
    const state = makeState();
    put(
        state,
        entry({
            kind: "request",
            event: "permission:p1",
            message: undefined,
            action: { kind: "permission", id: "p1" },
        }),
    );
    const id = item(state).id;
    change(state, { id, revision: 1, op: "read" }, 0);

    assert.equal(change(state, { id, revision: 1, op: "save" }, 100), true);
    assert.equal(change(state, { id, revision: 1, op: "save" }, 100), false);
    assert.equal(change(state, { id, revision: 1, op: "archive" }, 100), true);
    assert.equal(change(state, { id, revision: 1, op: "archive" }, 100), false);
    assert.equal(change(state, { id, revision: 1, op: "snooze", until: 500 }, 100), true);
    assert.equal(change(state, { id, revision: 1, op: "snooze", until: 600 }, 100), true);
    assert.equal(item(state).snooze, 600);

    assert.equal(item(state).read, 1);
    assert.equal(item(state).revision, 1);
    assert.deepEqual(item(state).entries[0].action, { kind: "permission", id: "p1" });
    assert.equal(rows(state, "actions", 100).length, 0);

    assert.equal(change(state, { id, revision: 1, op: "restore" }, 100), true);
    assert.equal(item(state).archived, false);
    assert.equal(change(state, { id, revision: 1, op: "unsnooze" }, 100), true);
    assert.equal(item(state).snooze, 0);
    assert.equal(rows(state, "actions", 100).length, 1);
    assert.equal(item(state).read, 1);
    assert.equal(item(state).revision, 1);
});

test("resolving only closes manual follow-ups and leaves read state, revision and unread display intact", () => {
    const state = makeState();
    put(state, entry({ kind: "request", event: "reply:m1", message: "m1", action: { kind: "manual" } }));
    const id = item(state).id;
    assert.equal(rows(state, "actions", 0).length, 1);
    assert.equal(rows(state, "review", 0)[0].action, "manual");

    assert.equal(change(state, { id, revision: 1, op: "resolve" }, 0), true);
    assert.equal(item(state).read, 0);
    assert.equal(item(state).revision, 1);
    assert.equal(item(state).entries[0].action, undefined);
    assert.equal(item(state).entries[0].kind, "request");
    assert.equal(rows(state, "review", 0).length, 0);
    const row = rows(state, "unread", 0)[0];
    assert.equal(row.revision, 1);
    assert.equal(row.unread, true);
    assert.equal("action" in row, false);
    assert.equal(rows(state, "actions", 0).length, 0);
    assert.equal(change(state, { id, revision: 1, op: "resolve" }, 0), false);

    // Resolving a manual follow-up after reading keeps it read and non-action.
    change(state, { id, revision: 1, op: "read" }, 0);
    put(
        state,
        entry({ version: 2, at: 200, kind: "request", event: "reply:m1", message: "m1", action: { kind: "manual" } }),
    );
    assert.equal(change(state, { id, revision: 2, op: "resolve" }, 0), true);
    assert.equal(item(state).read, 1);
    assert.equal(rows(state, "review", 0).length, 0);
    const after = rows(state, "all", 0);
    assert.equal(after.length, 1);
    assert.equal(after[0].unread, true);
    assert.equal("action" in after[0], false);
    assert.equal(rows(state, "actions", 0).length, 0);
    assert.equal(rows(state, "unread", 0).length, 1);
});

test("source requests cannot be resolved in Inbox, through stale calls or by other mutations", () => {
    const state = makeState();
    for (const action of [
        { kind: "permission" as const, id: "p1" },
        { kind: "form" as const, id: "f1" },
    ]) {
        const event = action.kind === "permission" ? "permission:p1" : "form:f1";
        put(state, entry({ source: action.id, kind: "request", event, message: undefined, action }));
        const target = must(state.items.find((i) => i.entries[0].source === action.id));
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "resolve" }, 0), false);
        assert.deepEqual(target.entries[0].action, action);
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "read" }, 0), true);
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "save" }, 0), true);
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "archive" }, 0), true);
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "snooze", until: 1000 }, 10), true);
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "restore" }, 10), true);
        assert.equal(change(state, { id: target.id, revision: target.revision, op: "unsnooze" }, 10), true);
        assert.deepEqual(target.entries[0].action, action);
        assert.equal(
            rows(state, "actions", 10).some((row) => row.id === target.id),
            true,
        );

        // Only source settlement (retraction) clears the action.
        assert.equal(
            remove(state, (candidate) => candidate.source === action.id),
            true,
        );
        assert.equal(
            rows(state, "all", 10).some((row) => row.id === target.id),
            false,
        );
    }
});

test("snooze validation and expiry change visibility only", () => {
    const state = makeState();
    put(state, entry());
    const id = item(state).id;
    assert.equal(change(state, { id, revision: 1, op: "snooze" }, 100), false);
    assert.equal(change(state, { id, revision: 1, op: "snooze", until: 100 }, 100), false);
    assert.equal(change(state, { id, revision: 1, op: "snooze", until: 50 }, 100), false);
    assert.equal(change(state, { id, revision: 1, op: "snooze", until: Number.NaN }, 100), false);
    assert.equal(item(state).snooze, 0);

    assert.equal(change(state, { id, revision: 1, op: "snooze", until: 500 }, 100), true);
    const frozen = structuredClone(state);
    assert.equal(rows(state, "review", 100).length, 0);
    assert.equal(rows(state, "unread", 100).length, 0);
    assert.equal(rows(state, "actions", 100).length, 0);
    assert.equal(rows(state, "snoozed", 100).length, 1);
    assert.equal(rows(state, "snoozed", 100)[0].snooze, 500);
    assert.equal(rows(state, "saved", 100).length, 0);
    assert.deepEqual(state, frozen);

    // At expiry the item returns without any state mutation.
    assert.equal(rows(state, "snoozed", 500).length, 0);
    const visible = rows(state, "review", 500);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].snooze, 0);
    assert.equal(visible[0].unread, true);
    assert.equal(item(state).snooze, 500);
    assert.equal(change(state, { id, revision: 1, op: "unsnooze" }, 500), false);
    assert.deepEqual(state, frozen);

    // Past snooze is visibly unsnoozed.
    assert.equal(change(state, { id, revision: 1, op: "unsnooze" }, 400), true);
    assert.equal(item(state).snooze, 0);
});

test("non-blocking updates do not interrupt a snooze but a new blocking action does", () => {
    const state = makeState();
    put(state, entry());
    const replyId = item(state).id;
    assert.equal(change(state, { id: replyId, revision: 1, op: "snooze", until: 500 }, 100), true);

    // A newer reply is material but not blocking: it stays snoozed and unread.
    assert.equal(put(state, entry({ version: 2, at: 120 })), true);
    assert.equal(item(state, replyId).snooze, 500);
    assert.equal(rows(state, "review", 200).length, 0);
    assert.equal(rows(state, "snoozed", 200).length, 1);

    // A blocking request on the same item interrupts the snooze.
    assert.equal(
        put(
            state,
            entry({
                event: "reply:m1",
                version: 3,
                at: 130,
                kind: "request",
                message: "m1",
                action: { kind: "permission", id: "p1" },
            }),
        ),
        true,
    );
    assert.equal(item(state, replyId).snooze, 0);
    assert.equal(rows(state, "actions", 200).length, 1);

    // Manual follow-ups and highlights do not count as blocking source actions.
    put(state, entry({ event: "highlight:h1", message: undefined, text: "milestone", at: 140 }));
    const highlight = must(state.items.find((candidate) => candidate.id !== replyId));
    change(state, { id: highlight.id, revision: highlight.revision, op: "snooze", until: 500 }, 150);
    assert.equal(
        put(
            state,
            entry({
                event: "highlight:h1",
                version: 2,
                kind: "request",
                message: undefined,
                action: { kind: "manual" },
                at: 160,
            }),
        ),
        true,
    );
    assert.equal(item(state, highlight.id).snooze, 500);
    assert.equal(
        rows(state, "snoozed", 200).some((row) => row.id === highlight.id),
        true,
    );
});

test("review shows unread and open actions without duplicates, saved and archived remain findable", () => {
    const state = makeState();
    // Unread highlight+reply group, read open action, read reply.
    put(state, entry({ event: "highlight:h1", message: "m1", kind: "highlight", text: "h" }));
    const grouped = item(state).id;
    put(
        state,
        entry({
            event: "permission:p1",
            message: undefined,
            kind: "request",
            action: { kind: "permission", id: "p1" },
        }),
    );
    const request = must(state.items.find((candidate) => candidate.id !== grouped));
    put(state, entry({ event: "reply:m2", message: "m2" }));
    const readReply = must(state.items.find((candidate) => candidate.id !== grouped && candidate.id !== request.id));
    change(state, { id: readReply.id, revision: 1, op: "read" }, 0);
    change(state, { id: request.id, revision: 1, op: "read" }, 0);

    // Read open action (no longer unread) and unread reply remain in review.
    let review = rows(state, "review", 0);
    assert.equal(review.length, 2);
    assert.equal(
        review.some((row) => row.id === readReply.id),
        false,
    );

    // The reply for the grouped highlight is a new revision of the same single row.
    put(state, entry({ event: "reply:m1", kind: "reply", message: "m1" }));
    assert.equal(state.items.length, 3);
    review = rows(state, "review", 0);
    assert.equal(review.length, 2);
    assert.equal(review.filter((row) => row.id === grouped).length, 1);
    assert.equal(rowIdFor(state, grouped)?.kind, "highlight");
    assert.equal(rowIdFor(state, grouped)?.revision, 2);

    // A read open action stays in review even when not unread.
    assert.equal(
        rows(state, "unread", 0).some((row) => row.id === request.id),
        false,
    );
    assert.equal(
        review.some((row) => row.id === request.id),
        true,
    );

    // A saved, archived item leaves review/unread but stays findable.
    change(state, { id: readReply.id, revision: 1, op: "save" }, 0);
    change(state, { id: readReply.id, revision: 1, op: "archive" }, 0);
    assert.equal(
        rows(state, "archived", 0).some((row) => row.id === readReply.id),
        true,
    );
    assert.equal(
        rows(state, "saved", 0).some((row) => row.id === readReply.id),
        true,
    );
    assert.equal(
        rows(state, "review", 0).some((row) => row.id === readReply.id),
        false,
    );
    assert.equal(
        rows(state, "unread", 0).some((row) => row.id === readReply.id),
        false,
    );
    assert.equal(rows(state, "all", 0).length, 3);

    // Unsave keeps it archived and findable.
    change(state, { id: readReply.id, revision: 1, op: "unsave" }, 0);
    assert.equal(rows(state, "saved", 0).length, 0);
    assert.equal(
        rows(state, "archived", 0).some((row) => row.id === readReply.id),
        true,
    );

    // Restore puts a read, non-action reply back only in all (not review).
    change(state, { id: readReply.id, revision: 1, op: "restore" }, 0);
    const ids = rows(state, "review", 0).map((row) => row.id);
    assert.equal(ids.includes(readReply.id), false);
    assert.equal(
        rows(state, "all", 0).some((row) => row.id === readReply.id),
        true,
    );
});

test("saved view includes snoozed saved items while snoozed view excludes archived ones", () => {
    const state = makeState();
    put(state, entry());
    const id = item(state).id;
    change(state, { id, revision: 1, op: "save" }, 0);
    change(state, { id, revision: 1, op: "archive" }, 0);
    assert.equal(rows(state, "saved", 0).length, 1);
    assert.equal(rows(state, "archived", 0).length, 1);
    change(state, { id, revision: 1, op: "restore" }, 0);
    change(state, { id, revision: 1, op: "snooze", until: 500 }, 100);
    assert.equal(rows(state, "saved", 100).length, 1);
    assert.equal(rows(state, "snoozed", 100).length, 1);
    assert.equal(rows(state, "review", 100).length, 0);
    change(state, { id, revision: 1, op: "archive" }, 100);
    assert.equal(rows(state, "archived", 100).length, 1);
    assert.equal(rows(state, "snoozed", 100).length, 0);
    assert.equal(rows(state, "all", 100).length, 1);
});

test("rows prioritize open actions, then highlights, then other unread replies, newest first", () => {
    const state = makeState();
    put(state, entry({ event: "reply:m1", message: "m1", at: 100 }));
    put(state, entry({ event: "reply:m2", message: "m2", at: 200 }));
    put(state, entry({ kind: "highlight", event: "highlight:h1", message: "m3", at: 150, text: "hi" }));
    put(state, entry({ kind: "highlight", event: "highlight:h2", message: "m4", at: 250, text: "hi" }));
    put(
        state,
        entry({
            kind: "request",
            event: "permission:p1",
            message: undefined,
            action: { kind: "permission", id: "p1" },
            at: 120,
        }),
    );
    put(
        state,
        entry({ kind: "request", event: "form:f1", message: undefined, action: { kind: "form", id: "f1" }, at: 220 }),
    );
    put(state, entry({ kind: "request", event: "reply:m5", message: "m5", action: { kind: "manual" }, at: 300 }));

    const shown = rows(state, "review", 0);
    assert.equal(shown.length, 7);
    assert.deepEqual(
        shown.map((row) => [row.message, row.at]),
        [
            ["m5", 300],
            [undefined, 220],
            [undefined, 120],
            ["m4", 250],
            ["m3", 150],
            ["m2", 200],
            ["m1", 100],
        ],
    );
    assert.deepEqual(
        shown.map((row) => row.action),
        ["manual", "form", "permission", undefined, undefined, undefined, undefined],
    );
    assert.equal(new Set(shown.map((row) => row.id)).size, shown.length);

    // Marking a highlight read moves it out of review/unread but stays ordered in all.
    const highlight = must(shown.find((row) => row.message === "m4"));
    change(state, { id: highlight.id, revision: highlight.revision, op: "read" }, 0);
    assert.equal(
        rows(state, "unread", 0).some((row) => row.id === highlight.id),
        false,
    );
    assert.equal(
        rows(state, "review", 0).some((row) => row.id === highlight.id),
        false,
    );
    assert.equal(
        rows(state, "all", 0).some((row) => row.id === highlight.id),
        true,
    );
});

test("row projection contains only allowed metadata and never private text or actions ids", () => {
    const state = makeState();
    put(
        state,
        entry({
            kind: "request",
            event: "permission:p1",
            message: undefined,
            action: { kind: "permission", id: "secret-action-id" },
            text: "PRIVATE PREVIEW",
            work: "opaque-group",
        }),
    );
    const [row] = rows(state, "all", 0);
    assert.deepEqual(Object.keys(row).sort(), [
        "action",
        "archived",
        "at",
        "group",
        "id",
        "kind",
        "revision",
        "saved",
        "snooze",
        "source",
        "unread",
    ]);
    assert.equal(row.action, "permission");
    assert.equal("text" in row, false);
    const serialized = JSON.stringify(row);
    assert.equal(serialized.includes("PRIVATE PREVIEW"), false);
    assert.equal(serialized.includes("secret-action-id"), false);
});

test("rows does not mutate state and pending is never touched by mutators", () => {
    const pending = [
        entry({ source: "pending-src", event: "highlight:h9", kind: "highlight", message: undefined, text: "queued" }),
    ];
    const state = makeState(pending);
    put(state, entry());
    const id = item(state).id;
    change(state, { id, revision: 1, op: "save" }, 0);
    const beforeRows = structuredClone(state);
    rows(state, "all", 0);
    rows(state, "review", 0);
    rows(state, "saved", 0);
    assert.deepEqual(state, beforeRows);

    remove(state, (candidate) => candidate.source === "src");
    assert.deepEqual(state.pending, pending);
    assert.equal(state.pending.length, 1);
});

type PreviewEntry = Entry & { preview?: unknown };

function replyWithPreview(preview: unknown, overrides: Partial<Entry> = {}): Entry {
    return { ...entry(overrides), preview } as Entry;
}

test("preview is copied only for replies, projected on rows, and old entries stay valid without it", () => {
    const state = makeState();
    assert.equal(put(state, entry({ event: "reply:old", message: "old" })), true);
    const oldItem = must(state.items.find((candidate) => candidate.entries[0].message === "old"));
    assert.equal("preview" in oldItem.entries[0], false);
    const oldRow = must(rows(state, "all", 0).find((row) => row.id === oldItem.id)) as RowWithPreview;
    assert.equal("preview" in oldRow, false);

    const safe = "Deployment finished with all checks passing and no remaining blockers.";
    assert.equal(put(state, replyWithPreview(safe, { event: "reply:new", message: "new" })), true);
    const newItem = must(state.items.find((candidate) => candidate.entries[0].message === "new"));
    const stored = newItem.entries[0] as PreviewEntry;
    assert.equal(stored.preview, safe);
    const newRow = must(rows(state, "all", 0).find((row) => row.id === newItem.id)) as RowWithPreview;
    assert.equal(newRow.preview, safe);
    assert.equal(JSON.stringify(newRow).includes("Entry.text"), false);

    // Incoming entry objects cannot mutate stored previews after put.
    const incoming = replyWithPreview(safe, { event: "reply:mutable", message: "mutable" });
    assert.equal(put(state, incoming), true);
    (incoming as PreviewEntry).preview = "changed later";
    const mutable = must(state.items.find((candidate) => candidate.entries[0].message === "mutable"));
    assert.equal((mutable.entries[0] as PreviewEntry).preview, safe);

    // A newer version without a preview replaces the old one gracefully.
    assert.equal(put(state, entry({ event: "reply:mutable", message: "mutable", version: 2, at: 200 })), true);
    assert.equal("preview" in must(state.items.find((candidate) => candidate.id === mutable.id)).entries[0], false);
    const updated = must(rows(state, "all", 0).find((row) => row.id === mutable.id)) as RowWithPreview;
    assert.equal("preview" in updated, false);
});

test("attention drops malformed, unbounded, unsafe or non-reply previews from storage and rows", () => {
    const state = makeState();
    const invalid: unknown[] = [
        "",
        " leading space",
        "trailing space ",
        "line\nbreak",
        "tab\there",
        "bidi \u202E override",
        "x".repeat(91),
        "Password: hunter2",
        "Bearer abcdef123456",
        "api_key=sk-live-1234567890abcdef",
        "Visit https://user:pass@example.test/path",
        "-----BEGIN PRIVATE KEY----- abc",
        42,
        null,
    ];
    for (const [index, preview] of invalid.entries()) {
        const message = `msg_bad_${index}`;
        assert.equal(put(state, replyWithPreview(preview, { event: `reply:${message}`, message })), true);
        const stored = must(state.items.find((candidate) => candidate.entries[0].message === message));
        assert.equal("preview" in stored.entries[0], false, `stored invalid preview ${index}`);
        const row = must(rows(state, "all", 0).find((candidate) => candidate.id === stored.id)) as RowWithPreview;
        assert.equal("preview" in row, false, `projected invalid preview ${index}`);
    }

    // Valid-looking previews are not accepted on highlights or requests.
    assert.equal(
        put(
            state,
            replyWithPreview("Highlight preview must not be accepted", {
                kind: "highlight",
                event: "highlight:h_preview",
                message: undefined,
                text: "author handoff body",
            }),
        ),
        true,
    );
    assert.equal(
        put(
            state,
            replyWithPreview("Request preview must not be accepted", {
                kind: "request",
                event: "permission:p9",
                message: undefined,
                action: { kind: "permission", id: "p9" },
            }),
        ),
        true,
    );
    const serialized = JSON.stringify(rows(state, "all", 0));
    assert.equal(serialized.includes("Highlight preview must not be accepted"), false);
    assert.equal(serialized.includes("Request preview must not be accepted"), false);
    assert.equal(serialized.includes("author handoff body"), false);
});

test("retracting a reply removes its preview from stored state and rows", () => {
    const state = makeState();
    const safe = "Retracted reply preview should disappear from state and rows.";
    assert.equal(put(state, replyWithPreview(safe, { event: "reply:secret", message: "secret" })), true);
    assert.equal(JSON.stringify(state).includes(safe), true);
    assert.equal(JSON.stringify(rows(state, "all", 0)).includes(safe), true);
    assert.equal(
        remove(state, (candidate) => candidate.event === "reply:secret"),
        true,
    );
    assert.equal(state.items.length, 0);
    assert.equal(JSON.stringify(state).includes(safe), false);
    assert.equal(JSON.stringify(rows(state, "all", 0)).includes(safe), false);
});

test("grouped highlight keeps its representative row metadata and does not surface reply preview until it represents the row", () => {
    const state = makeState();
    const safe = "Reply preview belongs to the reply entry that represents the row.";
    assert.equal(put(state, replyWithPreview(safe, { event: "reply:group", message: "group", at: 100 })), true);
    assert.equal(
        put(state, entry({ kind: "highlight", event: "highlight:group", message: "group", at: 110, text: "handoff" })),
        true,
    );
    const grouped = item(state);
    const highlighted = must(rows(state, "all", 0).find((row) => row.id === grouped.id)) as RowWithPreview;
    assert.equal(highlighted.kind, "highlight");
    assert.equal("preview" in highlighted, false);
    assert.equal(JSON.stringify(highlighted).includes(safe), false);

    // Removing the representative highlight leaves the reply row with its preview.
    assert.equal(
        remove(state, (candidate) => candidate.event === "highlight:group"),
        true,
    );
    const replyRow = must(rows(state, "all", 0).find((row) => row.id === grouped.id)) as RowWithPreview;
    assert.equal(replyRow.kind, "reply");
    assert.equal(replyRow.preview, safe);
});

type RowWithPreview = ReturnType<typeof rows>[number] & { preview?: unknown };
