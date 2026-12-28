import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { eventKey, put, remove } from "../src/lib/attention.ts";
import {
    applyRevert,
    durableSequence,
    knownSequences,
    MAX_TRACKED_SEQUENCES,
    rememberSequence,
} from "../src/lib/revert.ts";
import { service } from "../src/lib/service.ts";
import type { Entry, State, Store } from "../src/lib/types.ts";

const source = "ses_source";
const second = "ses_second";
const third = "ses_third";
const settings = { sessions: [source, second], grants: [] };

function sorted<T extends string | undefined>(values: T[]): T[] {
    return values.sort((left, right) => (left ?? "").localeCompare(right ?? ""));
}

function emptyState(): State {
    return {
        schema: 1,
        settings,
        since: { [source]: 0, [second]: 0 },
        items: [],
        pending: [],
        versions: {},
        gap: false,
        sequence: 0,
    };
}

function reply(id: string, owner = source, preview?: string, version = 1): Entry {
    return {
        source: owner,
        event: `reply:${id}`,
        message: id,
        version,
        at: 1,
        kind: "reply",
        ...(preview === undefined ? {} : { preview }),
    };
}

function highlight(event: string, owner = source, message?: string): Entry {
    return {
        source: owner,
        event: `highlight:${event}`,
        version: 1,
        at: 1,
        kind: "highlight",
        ...(message === undefined ? {} : { message }),
    };
}

function request(id: string, owner = source, message?: string): Entry {
    return {
        source: owner,
        event: `permission:${id}`,
        version: 1,
        at: 1,
        kind: "request",
        action: { kind: "permission", id },
        ...(message === undefined ? {} : { message }),
    };
}

test("durableSequence accepts only valid session aggregate sequences", () => {
    const event = (durable: unknown) => ({ type: "session.step.started", data: {}, durable });
    assert.equal(durableSequence(event({ aggregateID: source, seq: 0, version: 1 }), source), 0);
    assert.equal(durableSequence(event({ aggregateID: source, seq: 12, version: 1 }), source), 12);
    for (const value of [
        { seq: 4 },
        { version: 1, seq: 4 },
        { aggregateID: source, seq: 4 },
        { aggregateID: source, version: 2, seq: 4 },
    ])
        assert.equal(durableSequence(event(value), source), undefined);
    assert.equal(durableSequence(event({ aggregateID: second, seq: 4, version: 1 }), source), undefined);
    assert.equal(durableSequence(event({ aggregateID: source, seq: -1, version: 1 }), source), undefined);
    assert.equal(durableSequence(event({ aggregateID: source, seq: 1.5, version: 1 }), source), undefined);
    assert.equal(durableSequence(event({ aggregateID: source, seq: "4", version: 1 }), source), undefined);
    assert.equal(durableSequence(event(undefined), source), undefined);
    assert.equal(durableSequence({}, source), undefined);
});

test("sequence memory rejects conflicts, is bounded, and retains no prompt metadata", () => {
    const seqs = new Map<string, number | undefined>();
    rememberSequence(seqs, "msg_1", 5);
    rememberSequence(seqs, "msg_1", 50);
    rememberSequence(seqs, "msg_unknown", undefined);
    rememberSequence(seqs, "msg_unknown", 80);
    rememberSequence(seqs, "left", 88);
    rememberSequence(seqs, "right", 88);
    assert.equal(seqs.get("msg_1"), undefined);
    assert.equal(seqs.has("msg_unknown"), true);
    assert.equal(seqs.get("msg_unknown"), undefined);
    assert.deepEqual([...knownSequences(seqs)], []);

    for (let index = 0; index < MAX_TRACKED_SEQUENCES + 20; index++) {
        rememberSequence(seqs, `msg_${index}`, index + 2);
    }
    assert.equal(seqs.size, MAX_TRACKED_SEQUENCES);
    assert.equal(seqs.has("msg_1"), false, "oldest entries are evicted");
    assert.equal(seqs.has(`msg_${MAX_TRACKED_SEQUENCES + 19}`), true);
    rememberSequence(seqs, "msg_empty", 1);
    assert.equal(seqs.has("msg_empty"), true);
    assert.equal(seqs.size, MAX_TRACKED_SEQUENCES);
});

test("exact proven revert removes only boundary-and-later replies, preserving highlights, other sources and tombstones", () => {
    const state = emptyState();
    // Existing tombstone for a previously removed reply must survive.
    put(state, reply("prior", source, "Prior preview", 5));
    remove(state, (entry) => entry.message === "prior");
    const priorKey = eventKey(source, "reply:prior");
    assert.equal(state.versions[priorKey], -5);

    put(state, reply("old", source, "Old preview"));
    put(state, reply("cut", source, "Cut preview"));
    put(state, highlight("ship", source, "cut"));
    put(state, request("per_1", source, "cut"));
    put(state, reply("late", source, "Late preview"));
    put(state, reply("late_2", source, "Late 2 preview"));
    put(state, reply("cut", second, "Other source preview"));
    put(state, highlight("other", third, "cut"));

    const outcome = applyRevert(state, source, "cut", {
        commitSeq: 10,
        boundarySeq: 5,
        seqs: new Map([
            ["old", 2],
            ["cut", 5],
            ["late", 7],
            ["late_2", 9],
        ]),
    });
    assert.equal(outcome, "exact");
    assert.equal(state.gap, false);
    assert.equal(state.items.length, 5);

    const sourceEntries = state.items.flatMap((item) => item.entries).filter((entry) => entry.source === source);
    assert.deepEqual(sorted(sourceEntries.map((entry) => entry.event)), [
        "highlight:ship",
        "permission:per_1",
        "reply:old",
    ]);
    const old = sourceEntries.find((entry) => entry.event === "reply:old")!;
    assert.equal(old.preview, "Old preview");
    assert.equal(state.versions[eventKey(source, "reply:old")], 1);
    assert.equal(state.versions[eventKey(source, "reply:cut")], -1);
    assert.equal(state.versions[eventKey(source, "reply:late")], -1);
    assert.equal(state.versions[eventKey(source, "reply:late_2")], -1);
    assert.equal(state.versions[priorKey], -5, "unrelated replay tombstone preserved");
    assert.equal(state.versions[eventKey(second, "reply:cut")], 1);
    assert.equal(state.versions[eventKey(third, "highlight:other")], 1);

    // Replaying the reverted reply cannot resurrect it.
    assert.equal(put(state, reply("cut", source, "Replay preview")), false);
    assert.equal(
        state.items
            .flatMap((item) => item.entries)
            .some((entry) => entry.source === source && entry.event === "reply:cut"),
        false,
    );
});

test("unknown revert range discloses gap, redacts only that source's previews, and keeps distinct items", () => {
    const state = emptyState();
    put(state, reply("same", source, "Source preview"));
    const itemBefore = state.items[0];
    put(state, reply("after", source, "After preview"));
    put(state, highlight("keep", source, "after"));
    put(state, request("per_keep", source, "after"));
    put(state, reply("same", second, "Second preview"));
    state.pending.push(highlight("pending", source, "after"));

    const outcome = applyRevert(state, source, "same");
    assert.equal(outcome, "unknown");
    assert.equal(state.gap, true);
    assert.equal(state.items.length, 3);

    const sourceReplies = state.items
        .flatMap((item) => item.entries)
        .filter((entry) => entry.source === source && entry.kind === "reply");
    assert.deepEqual(
        sourceReplies.map((entry) => entry.message),
        ["after"],
    );
    assert.equal("preview" in sourceReplies[0], false);
    assert.equal(state.versions[eventKey(source, "reply:same")], -1);
    assert.equal(state.versions[eventKey(source, "reply:after")], 1);
    const other = state.items
        .flatMap((item) => item.entries)
        .find((entry) => entry.source === second && entry.kind === "reply")!;
    assert.equal(other.preview, "Second preview");
    assert.equal(
        state.items.flatMap((item) => item.entries).some((entry) => entry.event === "highlight:keep"),
        true,
    );
    assert.equal(
        state.items.flatMap((item) => item.entries).some((entry) => entry.event === "permission:per_keep"),
        true,
    );
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0].event, "highlight:pending");
    assert.notEqual(
        itemBefore.id,
        state.items.find((item) => item.entries.some((entry) => entry.message === "after"))?.id,
    );
    // Replaying an older put of a kept item cannot restore the redacted preview.
    assert.equal(put(state, reply("after", source, "Restored preview")), false);
    const kept = state.items
        .flatMap((item) => item.entries)
        .find((entry) => entry.source === source && entry.message === "after")!;
    assert.equal(kept.preview, undefined);
});

test("an older receipt never purges when any source reply has an unproven sequence", () => {
    const state = emptyState();
    put(state, reply("early", source, "Early preview"));
    put(state, reply("old_receipt", source, "Old receipt preview"));
    put(state, reply("later", source, "Later preview"));
    put(state, reply("early", second, "Second preview"));

    const outcome = applyRevert(state, source, "old_receipt", {
        commitSeq: 10,
        boundarySeq: 5,
        seqs: new Map([
            ["early", 2],
            ["later", 8],
        ]),
    });
    assert.equal(outcome, "unknown");
    assert.equal(state.gap, true);
    const sourceEntries = state.items.flatMap((item) => item.entries).filter((entry) => entry.source === source);
    assert.deepEqual(sorted(sourceEntries.map((entry) => entry.message)), ["early", "later"]);
    assert.equal(
        sourceEntries.some((entry) => entry.kind === "reply" && "preview" in entry),
        false,
        "all potentially deleted previews on the source are redacted",
    );
    assert.equal(state.versions[eventKey(source, "reply:old_receipt")], -1);
    assert.equal(state.versions[eventKey(source, "reply:early")], 1);
    assert.equal(state.versions[eventKey(source, "reply:later")], 1);
    const other = state.items.flatMap((item) => item.entries).find((entry) => entry.source === second)!;
    assert.equal(other.preview, "Second preview");
});

test("delayed commits remove only the proven half-open interval and reject a boundary mismatch", () => {
    for (const match of [true, false]) {
        const state = emptyState();
        for (const id of ["cut", "between", "new"]) put(state, reply(id, source, `${id} excerpt`));
        const proof = {
            boundarySeq: 5,
            commitSeq: 10,
            seqs: new Map([
                ["cut", match ? 5 : 3],
                ["between", 7],
                ["new", 11],
            ]),
        };
        for (let attempt = 0; attempt < 2; attempt++) {
            assert.equal(applyRevert(state, source, "cut", proof), match ? "exact" : "unknown");
            assert.equal(state.gap, !match);
            assert.equal(state.versions[eventKey(source, "reply:cut")], -1);
            assert.equal(state.versions[eventKey(source, "reply:between")], match ? -1 : 1);
            const latest = state.items.find((item) => item.entries[0].message === "new")!;
            assert.equal(latest.read, 0);
            assert.equal(latest.entries[0].preview, "new excerpt");
        }
    }
});

test("one older unknown receipt cannot block a proven later removal", () => {
    const state = emptyState();
    put(state, reply("unknown", source, "redact"));
    put(state, reply("early", source, "keep"));
    put(state, reply("later", source, "gone"));
    assert.equal(
        applyRevert(state, source, "user", {
            boundarySeq: 5,
            commitSeq: 10,
            seqs: new Map([
                ["user", 5],
                ["early", 3],
                ["later", 6],
            ]),
        }),
        "unknown",
    );
    assert(state.gap);
    assert.deepEqual(
        state.items.map((item) => [item.entries[0].message, item.entries[0].preview]),
        [
            ["unknown", undefined],
            ["early", "keep"],
        ],
    );
    assert.equal(state.versions[eventKey(source, "reply:later")], -1);
});

test("malformed proof is treated as unknown and an existing item split preserves sibling entries", () => {
    const state = emptyState();
    put(state, reply("cut", source, "Cut preview"));
    put(state, highlight("ship", source, "cut"));
    put(state, reply("keep", source, "Keep preview"));
    const outcome = applyRevert(state, source, "cut", {
        commitSeq: 10,
        boundarySeq: -1,
        seqs: new Map([
            ["cut", 5],
            ["keep", 2],
        ]),
    });
    assert.equal(outcome, "unknown");
    assert.equal(state.gap, true);
    assert.equal(state.versions[eventKey(source, "reply:cut")], -1);
    const highlightEntry = state.items
        .flatMap((item) => item.entries)
        .find((entry) => entry.event === "highlight:ship")!;
    assert.equal(highlightEntry.kind, "highlight");
    assert.equal(
        state.items.flatMap((item) => item.entries).some((entry) => entry.message === "cut" && entry.kind === "reply"),
        false,
    );
    const keep = state.items.flatMap((item) => item.entries).find((entry) => entry.message === "keep")!;
    assert.equal("preview" in keep, false);
});

test("service sink applies exact proof and legacy unknown reverts to the same store", async () => {
    let state = emptyState();
    state.settings = { sessions: [], grants: [] };
    const store: Store = {
        async read(fn) {
            return fn(structuredClone(state));
        },
        async update(fn) {
            const draft = structuredClone(state);
            const result = await fn(draft);
            state = draft;
            return result;
        },
    };
    const ctx = {
        location: { project: { id: "project" }, directory: "/fixture" },
        options: {},
        permission: {
            async list() {
                return [];
            },
        },
        session: {
            async get({ sessionID }: { sessionID: string }) {
                return {
                    id: sessionID,
                    time: { created: 1 },
                    projectID: "project",
                    location: { directory: "/fixture" },
                };
            },
            form: {
                async list() {
                    return [];
                },
                async get({ sessionID, formID }: { sessionID: string; formID: string }) {
                    return { sessionID, id: formID, state: { status: "answered" } };
                },
            },
        },
    } as unknown as Parameters<typeof service>[0];
    const config = { sessions: [source, second], grants: [] };
    const { sink } = await service(ctx, store, config, new AbortController().signal, true);

    await sink.put(reply("early", source, "Early preview"));
    await sink.put(reply("cut", source, "Cut preview"));
    await sink.put(reply("late", source, "Late preview"));
    assert(await sink.knownReply!(source, "late"));
    assert.equal(await sink.knownReply!(second, "late"), false);
    await sink.put(reply("cut", second, "Second preview"));
    await store.update((current) => {
        put(current, highlight("ship", source, "cut"));
    });

    await sink.reverted!(source, "cut", {
        commitSeq: 10,
        boundarySeq: 5,
        seqs: new Map([
            ["early", 2],
            ["cut", 5],
            ["late", 7],
        ]),
    });
    assert.equal(state.gap, false);
    let sourceEntries = state.items.flatMap((item) => item.entries).filter((entry) => entry.source === source);
    assert.deepEqual(sorted(sourceEntries.map((entry) => entry.event)), ["highlight:ship", "reply:early"]);
    assert.equal(sourceEntries.find((entry) => entry.event === "reply:early")?.preview, "Early preview");
    assert.equal(state.versions[eventKey(source, "reply:cut")], -1);
    assert.equal(state.versions[eventKey(source, "reply:late")], -1);
    await sink.put(reply("cut", source, "Replay preview"));
    assert.equal(
        state.items
            .flatMap((item) => item.entries)
            .some((entry) => entry.source === source && entry.event === "reply:cut"),
        false,
    );

    await sink.put(reply("legacy", source, "Legacy preview"));
    await sink.reverted!(source, "legacy");
    assert.equal(state.gap, true);
    sourceEntries = state.items.flatMap((item) => item.entries).filter((entry) => entry.source === source);
    assert.deepEqual(sorted(sourceEntries.map((entry) => entry.event)), ["highlight:ship", "reply:early"]);
    assert.equal("preview" in sourceEntries.find((entry) => entry.event === "reply:early")!, false);
    const other = state.items
        .flatMap((item) => item.entries)
        .find((entry) => entry.source === second && entry.message === "cut")!;
    assert.equal(other.preview, "Second preview");
    assert.equal(state.versions[eventKey(source, "reply:legacy")], -1);
});
