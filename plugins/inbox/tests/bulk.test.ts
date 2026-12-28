import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { put } from "../src/lib/attention.ts";
import { createStore } from "../src/lib/store.ts";
import { service } from "../src/lib/service.ts";
import rpc from "../src/lib/rpc.ts";
import type { BulkInput, Entry, Filter, Item, Row, Settings, Store, View } from "../src/lib/types.ts";

const sessionID = "ses_inbox";
const second = "ses_second";
const source = "ses_source";
const config = { sessions: [sessionID, second], grants: [] };

function fixture() {
    const location = { project: { id: "project" }, directory: "/fixture" };
    const missing = new Set<string>();
    const foreign = new Set<string>();
    const offline = new Set<string>();
    const permissions = new Set<string>();
    const data = new Map<string, unknown>();
    const ctx = {
        location,
        options: {},
        permission: {
            async list({ sessionID }: { sessionID: string }) {
                if (offline.has("permissions")) throw new Error("Permission service unavailable");
                return Array.from(permissions, (id) => ({ sessionID, id }));
            },
        },
        session: {
            async get({ sessionID: id }: { sessionID: string }) {
                if (missing.has(id)) throw { _tag: "Session.NotFoundError", sessionID: id };
                if (offline.has(id)) throw new Error("Temporary outage");
                return {
                    id,
                    time: { created: 1 },
                    projectID: "project",
                    location: foreign.has(id) ? { ...location, workspaceID: "elsewhere" } : location,
                };
            },
            form: {
                async list() {
                    return [];
                },
                async get({ sessionID, formID }: { sessionID: string; formID: string }) {
                    return { sessionID, id: formID, state: { status: "pending" } };
                },
            },
        },
        storage: {
            async get(key: string) {
                return structuredClone(data.get(key));
            },
            async set(key: string, value: unknown) {
                data.set(key, structuredClone(value));
            },
        },
    } as unknown as Plugin.Context;
    const backing = createStore(ctx.storage, "scope");
    let updates = 0;
    const store: Store = {
        read: (fn) => backing.read(fn),
        update: (fn) => {
            updates++;
            return backing.update(fn);
        },
    };
    const open = (
        options: Settings = config,
        trusted = true,
        enrollment = false,
        signal: AbortSignal = new AbortController().signal,
    ) => service(ctx, store, options, signal, trusted, enrollment);
    return { open, store, offline, permissions, updates: () => updates, resetUpdates: () => (updates = 0) };
}

function reply(id: string, owner = sessionID, at = Date.now()): Entry {
    return { source: owner, event: `reply:${id}`, message: id, version: 1, at, kind: "reply" };
}

function targets(view: View, op: "read" | "unread") {
    return view.rows
        .filter((row) => (op === "read" ? row.unread : !row.unread))
        .map((row) => ({ id: row.id, revision: row.revision, edit: row.edit! }));
}

function payload(filter: Filter, op: "read" | "unread", items: BulkInput["items"]) {
    return { filter, op, items };
}

async function listRows(
    review: { list: (query: { sessionID: string; filter?: Filter }) => Promise<View> },
    filter: Filter,
) {
    return review.list({ sessionID, filter });
}

test("rpc registers bulk with an unbounded items array and trusted review exposes it", async () => {
    const methods = rpc.methods as Record<string, { input: Record<string, unknown> }>;
    assert.ok(methods.bulk);
    assert.deepEqual(methods.bulk.input.required, ["sessionID", "filter", "op", "items"]);
    const properties = methods.bulk.input.properties as Record<string, Record<string, unknown>>;
    assert.equal(properties.items.type, "array");
    assert.equal("maxItems" in properties.items, false);
    assert.equal("maxItems" in (properties.items.items as Record<string, unknown>), false);

    const f = fixture();
    const open = await f.open();
    assert.equal(open.review.bulk, open.bulk);
    assert.equal((await f.open(config, false)).review.bulk, undefined);
});

test("trusted bulk reads every unread row including offscreen items in one store lock and records activity", async () => {
    const f = fixture();
    const { sink, review, bulk } = await f.open();
    await f.store.update((state) => {
        for (let index = 0; index < 120; index++) put(state, reply(`msg_${index}`, sessionID, 100 + index));
    });
    const unread = await listRows(review, "unread");
    assert.equal(unread.rows.length, 120);
    const items = targets(unread, "read");
    assert.equal(items.length, 120);

    const before = Date.now();
    f.resetUpdates();
    assert.equal(await bulk(sessionID, payload("unread", "read", items)), true);
    const after = Date.now();
    assert.equal(f.updates(), 1, "bulk commits inside one store update");

    assert.equal((await listRows(review, "unread")).rows.length, 0);
    const all = await listRows(review, "all");
    assert.equal(all.rows.length, 120);
    assert(all.rows.every((row) => !row.unread && row.edit === 1));
    const state = await f.store.read((s) => structuredClone(s));
    for (const item of state.items) {
        assert.equal(item.read, item.revision);
        assert.equal(item.edit, 1);
        assert.equal(item.saved, false);
        assert.equal(item.archived, false);
        assert.equal(item.snooze, 0);
        const clock = "attended:" + JSON.stringify([item.id, item.revision, 1]);
        const recorded = state.versions[clock];
        assert.ok(Number.isSafeInteger(recorded) && recorded >= before && recorded <= after);
    }
    await sink.put(reply("msg_after"));
    assert.equal((await listRows(review, "unread")).rows.length, 1, "later arrivals stay unread");
});

test("bulk unread targets only read rows in the displayed filter and rejects wrong direction or missing rows", async () => {
    const f = fixture();
    const { sink, review, bulk } = await f.open();
    await sink.put(reply("msg_A"));
    await sink.put(reply("msg_B"));
    await sink.put(reply("msg_C"));
    await sink.put(reply("msg_D"));
    const all = await listRows(review, "all");
    const allItems = targets(all, "read");
    assert.equal(allItems.length, 4);
    // Mark two rows read individually.
    for (const row of all.rows.slice(0, 2)) {
        assert.equal(
            await review.change!(sessionID, { id: row.id, revision: row.revision, edit: row.edit, op: "read" }),
            true,
        );
    }
    const current = await listRows(review, "all");
    const needUnread = targets(current, "unread");
    assert.equal(needUnread.length, 2);
    const needRead = targets(current, "read");
    assert.equal(needRead.length, 2);
    assert.notDeepEqual(needUnread, needRead);
    const snapshot = await f.store.read((s) => structuredClone(s.items));

    // Wrong direction: read on already-read rows.
    assert.equal(await bulk(sessionID, payload("all", "read", needUnread)), false);
    // Mismatched filter: those read rows are not unread rows.
    assert.equal(await bulk(sessionID, payload("unread", "unread", needUnread)), false);
    // Missing row from exact filter set.
    assert.equal(await bulk(sessionID, payload("all", "read", needRead.slice(1))), false);
    assert.equal(await bulk(sessionID, payload("all", "unread", needUnread.slice(1))), false);
    assert.deepEqual(await f.store.read((s) => structuredClone(s.items)), snapshot);

    assert.equal(await bulk(sessionID, payload("all", "unread", needUnread)), true);
    const after = await listRows(review, "all");
    assert.equal(after.rows.length, 4);
    assert.equal(after.rows.filter((row) => row.unread).length, 4);
    assert.equal(after.rows.filter((row) => row.edit === 2).length, 2);

    const saved = await listRows(review, "saved");
    assert.equal(saved.rows.length, 0);
    // Filter scope: only rows in the named displayed filter are eligible.
    const first = after.rows[0];
    assert.equal(
        await review.change!(sessionID, { id: first.id, revision: first.revision, edit: first.edit, op: "save" }),
        true,
    );
    const savedNow = await listRows(review, "saved");
    assert.equal(savedNow.rows.length, 1);
    assert.equal(await bulk(sessionID, payload("all", "read", targets(savedNow, "read"))), false);
    assert.equal(await bulk(sessionID, payload("saved", "read", targets(after, "read"))), false);
    assert.equal(await bulk(sessionID, payload("saved", "read", targets(savedNow, "read"))), true);
    assert.equal((await listRows(review, "unread")).rows.length, 3);
});

test("bulk Undo restores just the original mixed set, even after rows leave the filter or new ones arrive", async () => {
    for (const op of ["read", "unread"] as const) {
        const f = fixture();
        const { sink, review, bulk, undoBulk } = await f.open();
        for (const id of ["A", "B", "C", "D"]) await sink.put(reply(id));
        const all = () => listRows(review, "all");
        for (const item of targets(await all(), "read").slice(0, 2))
            assert(await review.change!(sessionID, { ...item, op: "read" }));
        const before = await all();
        const filter = op === "read" ? "unread" : "all";
        const input = payload(filter, op, targets(before, op));
        const post = payload(
            filter,
            op,
            input.items.map((item) => ({ ...item, edit: item.edit + 1 })),
        );
        assert.equal(await undoBulk(sessionID, post), false);
        assert(await bulk(sessionID, input));
        if (op === "read") assert.equal((await listRows(review, filter)).rows.length, 0);
        await sink.put(reply("new"));
        assert.equal(await undoBulk(sessionID, input), false);
        assert.equal(await undoBulk(second, post), false);
        assert.equal(await undoBulk(sessionID, { ...post, items: post.items.slice(1) }), false);
        assert.equal(await undoBulk(sessionID, { ...post, filter: "saved" }), false);
        f.resetUpdates();
        assert(await undoBulk(sessionID, post));
        assert.equal(f.updates(), 1);
        assert.equal(await undoBulk(sessionID, post), false);
        const after = await all();
        for (const row of before.rows) {
            const changed = input.items.some((target) => target.id === row.id);
            assert.deepEqual(
                after.rows.find((item) => item.id === row.id),
                { ...row, edit: row.edit! + (changed ? 2 : 0) },
            );
        }
        assert.equal(after.rows.find((item) => item.message === "new")?.unread, true);
    }
});

test("bulk Undo refuses the whole batch after an edit, content revision, restart or loss of access", async () => {
    for (const mode of ["edit", "revision", "restart", "offline"]) {
        const f = fixture();
        const { sink, review, bulk, undoBulk } = await f.open();
        await sink.put(reply("A"));
        await sink.put(reply("B"));
        const input = payload("review", "read", targets(await listRows(review, "review"), "read"));
        assert(await bulk(sessionID, input));
        const post = payload(
            "review",
            "read",
            input.items.map((item) => ({ ...item, edit: item.edit + 1 })),
        );
        if (mode === "edit") assert(await review.change!(sessionID, { ...post.items[1], op: "save" }));
        if (mode === "revision") await sink.put({ ...reply("B"), version: 2 });
        if (mode === "offline") f.offline.add(sessionID);
        const undo = mode === "restart" ? (await f.open()).undoBulk : undoBulk;
        const before = await f.store.read((state) => structuredClone(state));
        assert.equal(await undo(sessionID, post), false);
        assert.deepEqual(await f.store.read((state) => state), before);
    }
});

test("a partially visible merged receipt stays read-only and cannot block an unrelated editable row", async () => {
    const f = fixture();
    const { sink, review, bulk } = await f.open({ ...config, coordinator: second, grants: [{ source: sessionID }] });
    await sink.put(reply("shared"));
    await sink.put(reply("normal"));
    await f.store.update((state) =>
        put(state, {
            source: sessionID,
            event: "highlight:h",
            kind: "highlight",
            version: 1,
            at: Date.now(),
            message: "shared",
            text: "private",
        }),
    );
    const all = await listRows(review, "all");
    const shared = all.rows.find((item) => item.message === "shared")!;
    assert.equal(shared.edit, undefined);
    const normal = targets(all, "read").filter((item) => item.id !== shared.id);
    assert.equal(await bulk(sessionID, payload("all", "read", normal)), true);
    assert.equal((await review.list({ sessionID: second })).rows[0].unread, true);
    assert.equal((await listRows(review, "unread")).rows[0].id, shared.id);
});

test("bulk rejects malformed, duplicate and out-of-range items before touching state", async () => {
    const f = fixture();
    const { sink, review, bulk } = await f.open();
    await sink.put(reply("msg_A"));
    await sink.put(reply("msg_B"));
    const rows = (await listRows(review, "unread")).rows;
    const valid = targets({ ...(await listRows(review, "unread")) }, "read");
    const snapshot = await f.store.read((s) => structuredClone(s));
    const reject = async (input: unknown) =>
        assert.equal(
            await bulk(sessionID, input as Omit<BulkInput, "sessionID">),
            false,
            `expected rejection for ${JSON.stringify(input)}`,
        );

    await reject(null);
    await reject([]);
    await reject({ ...payload("unread", "read", valid), extra: true });
    await reject({ filter: "bogus", op: "read", items: valid });
    await reject({ filter: "unread", op: "save", items: valid });
    await reject({ filter: "unread", op: "read", items: "nope" });
    await reject(payload("unread", "read", []));
    await reject({ filter: "unread", op: "read", items: [{ id: rows[0].id, revision: rows[0].revision }] });
    await reject({
        filter: "unread",
        op: "read",
        items: [{ ...valid[0], extra: true }],
    });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], id: "" }] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], id: 7 }] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], revision: 0 }] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], revision: 1.5 }] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], edit: -1 }] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], edit: Number.NaN }] });
    await reject({ filter: "unread", op: "read", items: [valid[0], valid[0]] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], revision: valid[0].revision + 1 }] });
    await reject({ filter: "unread", op: "read", items: [{ ...valid[0], edit: valid[0].edit + 1 }] });
    await reject({ filter: "unread", op: "read", items: [...valid, { id: "item_missing", revision: 1, edit: 0 }] });
    assert.deepEqual(await f.store.read((s) => structuredClone(s)), snapshot);
});

test("bulk is all-or-none across stale rows, new arrivals, authorization failures, expiry and aborts", async () => {
    const f = fixture();
    const controller = new AbortController();
    const { sink, review, bulk } = await f.open(config, true, false, controller.signal);
    await sink.put(reply("msg_A"));
    await sink.put(reply("msg_B"));
    const initial = await listRows(review, "unread");
    const batch = targets(initial, "read");
    assert.equal(batch.length, 2);
    const snapshot = await f.store.read((s) => structuredClone(s.items));

    // A new arrival invalidates the displayed batch as an incomplete filter set.
    await sink.put(reply("msg_C"));
    assert.equal(await bulk(sessionID, payload("unread", "read", batch)), false);
    const grown = await listRows(review, "unread");
    assert.equal(grown.rows.length, 3);
    assert.deepEqual(
        (await f.store.read((s) => s.items)).map((item) => [item.read, item.edit]),
        Array.from({ length: 3 }, () => [0, undefined]),
    );
    const grownBatch = targets(grown, "read");
    const beforeExpiry = await f.store.read((s) => structuredClone(s.items));
    assert.equal(await bulk(sessionID, payload("unread", "read", grownBatch), Date.now() - 1), false);
    assert.deepEqual(await f.store.read((s) => s.items), beforeExpiry);

    // Wrong viewer scope cannot apply another session's batch.
    assert.equal(await bulk(second, payload("unread", "read", grownBatch)), false);
    assert.equal(await bulk("ses_unknown", payload("unread", "read", grownBatch)), false);

    // One inaccessible item source rejects the whole batch.
    const shared = { sessions: [sessionID], grants: [{ source, event: "delivery" }] };
    const g = fixture();
    const opened = await g.open(shared);
    await opened.sink.put(reply("msg_D"));
    await g.store.update((state) =>
        put(state, {
            kind: "highlight",
            source,
            event: "highlight:delivery",
            version: 1,
            at: Date.now(),
            text: "private",
        }),
    );
    const visible = await listRows(opened.review, "all");
    assert.equal(visible.rows.length, 2);
    const sharedBatch = targets(visible, "read");
    const sharedBefore = await g.store.read((s) => structuredClone(s.items));
    g.offline.add(source);
    assert.equal(await opened.bulk(sessionID, payload("all", "read", sharedBatch)), false);
    assert.deepEqual(await g.store.read((s) => s.items), sharedBefore);
    g.offline.clear();
    controller.abort();
    assert.equal(await bulk(sessionID, payload("unread", "read", grownBatch)), false);
    const final = await f.store.read((s) => s.items);
    assert.deepEqual(final, beforeExpiry, "no rejected batch changed any item");
    assert.equal(snapshot.length, 2);
});

test("bulk rejects unauthorized or revoked scope and never partially applies a stale edit", async () => {
    const f = fixture();
    const { sink, review, bulk } = await f.open();
    await sink.put(reply("msg_A"));
    await sink.put(reply("msg_B"));
    await sink.put(reply("msg_other", second));
    const rows = (await listRows(review, "unread")).rows;
    assert.equal(rows.length, 2);
    const batch = targets({ ...(await listRows(review, "unread")) }, "read");

    const secondView = await review.list({ sessionID: second });
    assert.equal(secondView.rows.length, 1);
    const unauthorized = targets(secondView, "read");
    assert.equal(await bulk(sessionID, payload("all", "read", unauthorized)), false);
    assert.equal(await bulk(sessionID, payload("unread", "read", [...batch.slice(0, 1), ...unauthorized])), false);
    assert.deepEqual(
        (await f.store.read((s) => s.items)).filter((item) => item.entries[0].source === sessionID).map((i) => i.read),
        [0, 0],
    );

    // Another item's newer revision makes the original batch stale as a whole.
    const bId = rows.find((row) => row.message === "msg_B")!.id;
    await sink.put({ ...reply("msg_B"), version: 2, at: Date.now() });
    const afterUpdate = await listRows(review, "unread");
    assert.equal(afterUpdate.rows.find((row) => row.id === bId)?.revision, 2);
    assert.equal(await bulk(sessionID, payload("unread", "read", batch)), false);
    assert.deepEqual(
        (await f.store.read((s) => s.items))
            .filter((item) => item.entries[0].source === sessionID)
            .map((item) => [item.read, item.edit]),
        [
            [0, undefined],
            [0, undefined],
        ],
    );

    // Revocation and untrusted operation fail closed.
    const stale = targets(afterUpdate, "read");
    await f.open({ sessions: [], grants: [] });
    assert.equal(await bulk(sessionID, payload("unread", "read", stale)), false);
    const untrusted = fixture();
    const readOnly = await untrusted.open(config, false);
    await readOnly.sink.put(reply("msg_U"));
    const untrustedView = await listRows(readOnly.review, "unread");
    assert.equal(readOnly.review.bulk, undefined);
    assert.equal(await readOnly.bulk(sessionID, payload("unread", "read", targets(untrustedView, "read"))), false);
    const raw = await untrusted.store.read((s) => s.items);
    assert.equal(raw[0].read, 0);
});

test("bulk read/unread preserves approvals, pending handoffs and unrelated item fields", async () => {
    const f = fixture();
    f.permissions.add("per_active");
    const { sink, review, bulk } = await f.open();
    await sink.put(reply("msg_A"));
    await sink.put({
        source: sessionID,
        event: "permission:per_active",
        version: 1,
        at: Date.now(),
        kind: "request",
        action: { kind: "permission", id: "per_active" },
    });
    await f.store.update((state) => {
        const item = state.items.find((candidate) => candidate.id === "item_1")!;
        item.saved = true;
        item.snooze = Date.now() + 60_000;
    });
    const view = await listRows(review, "all");
    assert.equal(view.rows.length, 2);
    const action = view.rows.find((row) => row.action === "permission")!;
    assert(action);
    const batch = targets(view, "read");
    assert.equal(batch.length, 2);
    const before = await f.store.read((s) => structuredClone(s));
    assert.equal(await bulk(sessionID, payload("all", "read", batch)), true);
    const after = await f.store.read((s) => structuredClone(s));

    assert.deepEqual(after.pending, before.pending);
    assert.deepEqual(after.settings, before.settings);
    assert.equal(after.gap, before.gap);
    assert.equal(after.sequence, before.sequence);
    assert(f.permissions.has("per_active"));
    const permission = after.items.find((item) => item.id === action.id)!;
    assert.deepEqual(permission.entries, before.items.find((item) => item.id === action.id)!.entries);
    assert.equal(permission.entries[0].action?.kind, "permission");
    const saved = after.items.find((item) => item.id === "item_1")!;
    assert.equal(saved.saved, true);
    assert.equal(saved.snooze, before.items.find((item) => item.id === "item_1")!.snooze);
    assert.equal(saved.archived, false);
    for (const item of after.items) {
        assert.equal(item.read, item.revision);
        assert.equal(item.edit, 1);
        assert.equal(item.revision, 1);
    }
    assert.equal(
        Object.keys(after.versions).some((key) => key.startsWith("permission:") && after.versions[key] < 0),
        false,
    );

    const unread = targets(await listRows(review, "all"), "unread");
    assert.equal(unread.length, 2);
    assert.equal(await bulk(sessionID, payload("all", "unread", unread)), true);
    const restored = await f.store.read((s) => structuredClone(s));
    assert.deepEqual(
        restored.items.map((item: Item) => [item.read, item.edit]),
        [
            [0, 2],
            [0, 2],
        ],
    );
    assert.equal(restored.items.find((item) => item.id === action.id)!.entries[0].action?.kind, "permission");
    assert(f.permissions.has("per_active"));
});

test("bulk exact set includes only rows in the chosen filter, including saved, archived and snoozed", async () => {
    const f = fixture();
    const { sink, review, bulk } = await f.open();
    await sink.put(reply("msg_saved_unread"));
    await sink.put(reply("msg_unsaved_unread"));
    await sink.put(reply("msg_archived_unread"));
    await sink.put(reply("msg_snoozed_unread"));
    const all = await listRows(review, "all");
    const byMessage = (message: string) => all.rows.find((row) => row.message === message)!;
    const savedRow = byMessage("msg_saved_unread");
    const archivedRow = byMessage("msg_archived_unread");
    const snoozedRow = byMessage("msg_snoozed_unread");
    const make = (row: Row, op: "save" | "archive" | "snooze" | "read") =>
        review.change!(sessionID, {
            id: row.id,
            revision: row.revision,
            edit: row.edit,
            op,
            ...(op === "snooze" ? { until: Date.now() + 60_000 } : {}),
        });
    assert.equal(await make(savedRow, "save"), true);
    assert.equal(await make(archivedRow, "archive"), true);
    assert.equal(await make(snoozedRow, "snooze"), true);

    for (const [filter, message] of [
        ["saved", "msg_saved_unread"],
        ["archived", "msg_archived_unread"],
        ["snoozed", "msg_snoozed_unread"],
    ] as const) {
        const filtered = await listRows(review, filter);
        assert.equal(filtered.rows.length, 1);
        assert.equal(filtered.rows[0].id, byMessage(message).id);
        const needed = targets(filtered, "read");
        assert.equal(needed.length, 1);
        // A row from another displayed filter is rejected as a mismatched batch.
        const currentAll = await listRows(review, "all");
        const extra = targets(currentAll, "read").find((row) => row.id !== needed[0].id)!;
        assert.equal(await bulk(sessionID, payload(filter, "read", [needed[0], extra])), false);
        assert.equal(await bulk(sessionID, payload(filter, "read", needed)), true);
    }
    const remaining = await listRows(review, "unread");
    assert.deepEqual(
        remaining.rows.map((row) => row.id),
        [byMessage("msg_unsaved_unread").id],
    );
});
