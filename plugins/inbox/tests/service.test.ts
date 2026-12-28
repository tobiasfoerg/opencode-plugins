import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { put } from "../src/lib/attention.ts";
import { applyHandoff } from "../src/lib/handoff.ts";
import { createStore } from "../src/lib/store.ts";
import { service } from "../src/lib/service.ts";
import { granted, policy, settings } from "../src/lib/scope.ts";
import rpc from "../src/lib/rpc.ts";
import type { Entry, Settings } from "../src/lib/types.ts";

const sessionID = "ses_inbox";
const second = "ses_second";
const source = "ses_source";
const query = { sessionID };
const config = { sessions: [sessionID, second], grants: [] };

function fixture(options: Record<string, unknown> = {}) {
    const location = { project: { id: "project" }, directory: "/fixture" };
    const missing = new Set<string>();
    const foreign = new Set<string>();
    const offline = new Set<string>();
    const answered = new Set<string>();
    const permissions = new Set<string>();
    const data = new Map<string, unknown>();
    const created = new Map<string, number>();
    const children = new Set<string>();
    const titles = new Map<string, string>();
    const ctx = {
        location,
        options,
        permission: {
            async list({ sessionID }: { sessionID: string }) {
                if (offline.has("permissions")) throw new Error("Permission service unavailable");
                return Array.from(permissions, (id) => ({ sessionID, id }));
            },
        },
        session: {
            async get({ sessionID: id }: { sessionID: string }) {
                if (missing.has(id)) throw { _tag: "Session.NotFoundError", sessionID: id };
                if (offline.has("malformed")) throw { _tag: "Session.NotFoundError" };
                if (offline.has(id)) throw new Error("Temporary outage");
                return {
                    id,
                    time: { created: created.get(id) ?? 1 },
                    parentID: children.has(id) ? "ses_parent" : undefined,
                    projectID: "project",
                    location: foreign.has(id) ? { ...location, workspaceID: "elsewhere" } : location,
                    ...(titles.has(id) ? { title: titles.get(id) } : {}),
                };
            },
            form: {
                async list() {
                    if (offline.has("forms")) throw new Error("Offline");
                    return [];
                },
                async get({ sessionID, formID }: { sessionID: string; formID: string }) {
                    if (formID === "expired") throw new Error("Cache miss");
                    return { sessionID, id: formID, state: { status: answered.has(formID) ? "answered" : "pending" } };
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
    const store = createStore(ctx.storage, "scope");
    const open = (options: Settings = config, trusted = false, enrollment = false) =>
        service(ctx, store, options, new AbortController().signal, trusted, enrollment);
    return { open, missing, foreign, offline, answered, permissions, store, created, children, titles };
}

test("verified session names accompany only authorized conversations visible to the view", async () => {
    const f = fixture();
    f.titles.set(sessionID, "  Project \n planning  ");
    f.titles.set(second, "Design review");
    f.titles.set(source, "Unrelated source");
    const { sink, review } = await f.open(config);
    await sink.put(reply("msg_A"));
    const view = await review.list(query);
    assert.equal(view.names?.[sessionID], "Project planning");
    assert.equal(view.names?.[second], undefined, "other sessions are not resolved for a scoped view");
    assert.equal(view.names?.[source], undefined);
    assert.doesNotMatch(JSON.stringify(view), /Unrelated source|Design review/);

    const granted = { sessions: [sessionID], grants: [{ source, event: "ship" }] };
    const visible = await f.open(granted);
    await f.store.update((state) =>
        put(state, {
            source,
            event: "highlight:ship",
            version: 1,
            at: Date.now(),
            kind: "highlight",
            text: "private",
        }),
    );
    const shared = await visible.review.list(query);
    assert.equal(shared.names?.[sessionID], "Project planning");
    assert.equal(shared.names?.[source], "Unrelated source");
    assert.doesNotMatch(JSON.stringify(shared), /private/);

    f.missing.add(source);
    const hidden = await visible.review.list(query);
    assert.equal(hidden.names?.[source], undefined);
    assert.equal(hidden.names?.[sessionID], "Project planning");
    f.missing.clear();

    const moved = fixture();
    moved.titles.set(sessionID, "Foreign title");
    moved.titles.set(second, "Foreign other");
    const movedView = await moved.open(config);
    moved.foreign.add(sessionID);
    const foreign = await movedView.review.list(query);
    assert.equal(foreign.enabled, false);
    assert.equal(foreign.names, undefined);
    assert.doesNotMatch(JSON.stringify(foreign), /Foreign title|Foreign other/);

    const managed = fixture();
    managed.titles.set(sessionID, "x".repeat(200));
    const managedView = await managed.open({ sessions: [], grants: [] }, true, true);
    const long = await managedView.review.list(query);
    assert.equal(long.names?.[sessionID]?.length, 120);
    assert(long.names?.[sessionID]?.endsWith("…"));
    assert.equal(long.names?.[second], undefined);
});

test("highlight visibility rejects eventless grants without a coordinator", () => {
    const highlight: Entry = {
        source,
        event: "highlight:ship",
        version: 1,
        at: 1,
        kind: "highlight",
        text: "private",
    };
    assert.equal(granted({ sessions: [sessionID], grants: [{ source }] }, highlight), false);
    assert.equal(granted({ sessions: [sessionID], coordinator: second, grants: [{ source }] }, highlight), true);
    assert.equal(granted({ sessions: [sessionID], grants: [{ source, event: "ship" }] }, highlight), true);
    assert.equal(granted({ sessions: [sessionID], grants: [{ source, event: "other" }] }, highlight), false);
    assert.equal(
        granted(
            { sessions: [sessionID], grants: [{ source, event: "ship", work: "w1" }] },
            { ...highlight, work: "w2" },
        ),
        false,
    );
});

test("operator scope is independent of subscriptions; auto only covers future top-level sessions", async () => {
    const f = fixture({
        sessions: [sessionID],
        enrollment: "current-location",
        autoSubscribe: true,
        personal: "trusted-single-owner",
    });
    const blank = { sessions: [], grants: [] };
    assert.equal((await f.open(blank, true)).review.subscription, undefined);
    assert.equal((await f.open(blank, false, true)).review.subscription, undefined);
    const { review, sink } = await f.open(blank, true, true);
    const first = await review.list(query);
    assert.equal(first.enabled, false);
    assert.equal(first.subscriptions?.autoSubscribe, false);
    const input = { sessionID, op: "enable" as const, revision: first.subscriptions!.revision };
    assert.equal(await review.subscription!(input, 1), false);
    f.foreign.add(second);
    assert.equal(await review.subscription!({ ...input, target: second }), false);
    assert.equal(await review.subscription!(input), true);
    assert.equal(await review.subscription!(input), false);
    await sink.put({ ...reply("before"), at: 1 });
    assert.deepEqual((await review.list(query)).rows, []);
    const mutate = async (op: "autoOn" | "disable", target?: string) =>
        review.subscription!({ sessionID, revision: (await review.list(query)).subscriptions!.revision, op, target });
    assert.equal(await mutate("autoOn"), true);
    const future = Date.now() + 100;
    await sink.created!(source, future);
    assert.equal((await review.list({ sessionID: source })).enabled, false, "pre-existing session");
    f.created.set(source, future);
    f.children.add(source);
    await sink.created!(source, future);
    assert.equal((await review.list({ sessionID: source })).enabled, false, "child");
    f.children.clear();
    await sink.created!(source, future);
    assert.equal((await review.list({ sessionID: source })).enabled, true);
    assert.equal(await mutate("disable", source), true);
    const restarted = await f.open(blank, true, true);
    await restarted.sink.created!(source, future);
    assert.equal((await restarted.review.list({ sessionID: source })).enabled, false, "excluded");
    assert.equal((await restarted.review.list(query)).enabled, true);
    assert.equal((await (await f.open(blank, true)).review.list(query)).enabled, false);
});

test("old state without preferences keeps defaults, old items have no preview", async () => {
    const f = fixture();
    const opened = await f.open(config);
    await opened.sink.put(reply("msg_old"));
    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(view.preferences?.previewReplies, true);
    assert.equal(view.preferences?.sources.previewReplies, "default");
    assert.equal(Object.hasOwn(view.rows[0], "preview"), false);
    assert.equal(await f.store.read((state) => state.preferences), undefined);
});

test("preference overrides and resets cannot broaden grants or silently subscribe", async () => {
    const options = { defaultFilter: "saved", snoozeMinutes: 15 };
    const f = fixture(options);
    const { review, preference } = await f.open(config, true);
    const read = async () => (await review.list(query)).preferences!;
    const first = await read();
    assert.deepEqual(first.sources, {
        defaultFilter: "options",
        snoozeMinutes: "options",
        previewReplies: "default",
    });
    assert.equal(first.previewReplies, true);
    const input = { sessionID, revision: first.revision, key: "snoozeMinutes" as const, value: 15 };
    assert(await preference(input));
    assert.equal(await preference(input), false);
    options.defaultFilter = "actions";
    options.snoozeMinutes = 60;
    const current = await read();
    assert.equal(current.defaultFilter, "actions");
    assert.equal(current.snoozeMinutes, 15);
    assert.equal(current.sources.snoozeMinutes, "ui");
    assert.equal(await preference({ ...input, sessionID: source, revision: current.revision }), false);
    assert.equal(await preference({ ...input, value: 0, revision: current.revision }), false);
    assert(await preference({ sessionID, key: "all", revision: current.revision }));
    assert.equal((await read()).snoozeMinutes, 60);
    assert.deepEqual(await f.store.read((s) => s.settings), config);
});

function reply(id: string, owner = sessionID): Entry {
    return { source: owner, event: `reply:${id}`, message: id, version: 1, at: Date.now(), kind: "reply" };
}

test("personal controls require separate operator trust; RPC cannot edit grants or settle requests", async () => {
    assert.deepEqual(policy(undefined), { sessions: [], grants: [] });
    assert.throws(() => policy(JSON.stringify(config)));
    assert.deepEqual(policy(JSON.stringify({ ...config, review: "session-references" })), config);
    assert.throws(() => settings({ sessions: ["*"] }));
    assert.throws(() => settings({ sessions: [sessionID], grants: [{ source }] }));
    assert.throws(() => settings({ sessions: [sessionID], grants: [{ source, event: "event", typo: "work" }] }));
    assert.deepEqual(Object.keys(rpc.methods).sort(), [
        "bulk",
        "change",
        "list",
        "preferences",
        "subscription",
        "undoBulk",
    ]);
    const allow = { ...config, review: "session-references", personal: "trusted-single-owner" };
    assert.equal(policy(JSON.stringify(allow)).trusted, true);
    assert.throws(() => policy(JSON.stringify({ ...allow, personal: true })));
    const { review, sink, apply } = await fixture().open();
    await sink.put(reply("msg_A"));
    assert.equal(review.change, undefined);
    const view = await review.list(query);
    assert.equal(view.writable, false);
    assert.equal(await apply(sessionID, { id: view.rows[0].id, revision: 1, edit: 0, op: "save" }), false);
});

test("inactivity starts at read, survives restart, and archives once with guarded Restore and no preview replay", async () => {
    const now = Date.now();
    const month = 30 * 86_400_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const f = fixture();
        const { sink, apply } = await f.open(config, true);
        const entry = { ...reply("old"), preview: "Old excerpt" };
        await sink.put(entry);
        await sink.put({ ...reply("other"), preview: "Separate reply" });
        clock.mockReturnValue(now + month);
        const receipt = { id: "item_1", revision: 1, edit: 0, op: "read" as const };
        assert(await apply(sessionID, receipt));
        clock.mockReturnValue(now + 2 * month - 1);
        const restarted = await f.open(config, true);
        const archived = () => restarted.review.list({ sessionID, filter: "archived" });
        assert.deepEqual((await archived()).rows, []);
        clock.mockReturnValue(now + 2 * month);
        const [row] = (await archived()).rows;
        assert.equal(row.edit, 2);
        assert.equal(row.unread, false);
        assert.equal(row.message, "old");
        assert.equal(row.preview, undefined);
        assert.equal(await restarted.apply(sessionID, { ...receipt, edit: 1, op: "unread" }), false);
        await restarted.sink.put(entry);
        assert.deepEqual((await archived()).rows, [row]);
        assert.equal((await restarted.review.list(query)).rows[0].preview, "Separate reply");
        assert.equal((await restarted.review.list({ sessionID, filter: "all" })).rows.length, 2);
        assert(!JSON.stringify(await f.store.read((s) => s)).includes("Old excerpt"));
        assert(await restarted.apply(sessionID, { ...receipt, edit: 2, op: "restore" }));
        assert.deepEqual((await archived()).rows, []);
        clock.mockReturnValue(now + 3 * month);
        await restarted.sink.put(reply("new"));
        assert.equal(await f.store.read((s) => s.items[0].archived), true);
    } finally {
        clock.mockRestore();
    }
});

test("saved and snoozed reads get a fresh grace period after unsave or expiry; mixed items and actions stay", async () => {
    const now = Date.now();
    const month = 30 * 86_400_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const f = fixture();
        const { sink, apply, review } = await f.open(
            { ...config, coordinator: sessionID, grants: [{ source: sessionID }] },
            true,
        );
        for (const id of ["saved", "sleep", "shared", "manual"]) await sink.put(reply(id));
        await f.store.update((state) => {
            for (const id of ["shared", "manual"])
                put(state, {
                    source: sessionID,
                    event: `highlight:${id}`,
                    kind: "highlight",
                    message: id,
                    at: now,
                    version: 1,
                    ...(id === "manual" ? { action: { kind: "manual" as const } } : {}),
                });
        });
        const all = () => review.list({ sessionID, filter: "all" });
        for (const { id, revision, edit } of (await all()).rows)
            assert(await apply(sessionID, { id, revision, edit, op: "read" }));
        assert(await apply(sessionID, { id: "item_1", revision: 1, edit: 1, op: "save" }));
        assert(await apply(sessionID, { id: "item_2", revision: 1, edit: 1, op: "snooze", until: now + 2 * month }));
        clock.mockReturnValue(now + 2 * month - 1);
        assert((await all()).rows.every((item) => !item.archived));
        clock.mockReturnValue(now + 2 * month);
        assert(await apply(sessionID, { id: "item_1", revision: 1, edit: 2, op: "unsave" }));
        clock.mockReturnValue(now + 3 * month - 1);
        assert((await all()).rows.every((item) => !item.archived));
        clock.mockReturnValue(now + 3 * month);
        const rows = (await all()).rows;
        assert.deepEqual(
            rows.filter((item) => item.archived).map((item) => item.message),
            ["saved", "sleep"],
        );
        assert.equal(rows.find((item) => item.message === "manual")?.action, "manual");
    } finally {
        clock.mockRestore();
    }
});

test("legacy read replies get grace; read-only review and outages cannot age them", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const f = fixture();
        await f.open(config);
        await f.store.update((state) => {
            put(state, { ...reply("legacy"), at: 1 });
            state.items[0].read = 1;
        });
        const readOnly = await f.open(config);
        clock.mockReturnValue(now + 40 * 86_400_000);
        await readOnly.review.list(query);
        const { review } = await f.open(config, true);
        assert.equal(await f.store.read((s) => s.items[0].archived), false);
        clock.mockReturnValue(now + 70 * 86_400_000);
        f.offline.add(sessionID);
        assert.equal((await review.list(query)).unavailable, true);
        assert.equal(await f.store.read((s) => s.items[0].archived), false);
        f.offline.clear();
        assert.equal((await review.list({ sessionID, filter: "archived" })).rows.length, 1);
    } finally {
        clock.mockRestore();
    }
});

test("Rune turn anchors are short-lived metadata for the exact trusted reply and never reach storage", async () => {
    const f = fixture();
    const { sink, review } = await f.open(config, true);
    await sink.put(reply("last"), "first-assistant");
    assert.equal((await review.list(query)).rows[0].turnAnchor, "first-assistant");
    assert(!JSON.stringify(await f.store.read((state) => state)).includes("first-assistant"));
    await sink.put({ ...reply("last"), version: 2 });
    assert.equal((await review.list(query)).rows[0].turnAnchor, undefined);
});

test("a missing-session error without source identity cannot purge a reply", async () => {
    const f = fixture();
    const { sink, review } = await f.open(config, true);
    await sink.put(reply("keep"));
    f.offline.add("malformed");
    assert.equal((await review.list(query)).unavailable, true);
    f.offline.clear();
    assert.equal((await review.list(query)).rows[0].message, "keep");
});

test("committed revert only tombstones the named boundary reply, preserving distinct unread siblings", async () => {
    const f = fixture();
    const { sink, review } = await f.open(config, true);
    await sink.put(reply("same"));
    await sink.put(reply("same", second));
    await sink.put(reply("after"));
    await sink.reverted!(sessionID, "same");
    await sink.put(reply("same"));
    assert.deepEqual(
        (await review.list(query)).rows.map((r) => r.message),
        ["after"],
    );
    assert.equal((await review.list({ sessionID: second })).rows[0].message, "same");
});

test("native receipt checks the open detail after waiting for the store and rejects a withdrawn form", async () => {
    const f = fixture();
    const { sink, review } = await f.open(config, true);
    await sink.put(reply("msg_A"));
    const [item] = (await review.list(query)).rows;
    const receipt = { op: "read" as const, id: item.id, revision: item.revision, edit: item.edit };
    let open = true;
    let checks = 0;
    const guard = async () => {
        checks++;
        return open;
    };
    let release!: () => void;
    const lock = new Promise<void>((resolve) => {
        release = resolve;
    });
    const held = f.store.update(async () => {
        await lock;
        open = false;
    });
    const pending = review.change!(sessionID, receipt, Infinity, guard);
    release();
    await held;
    assert.equal(await pending, false);
    assert.equal(checks, 1);
    assert.deepEqual((await review.list(query)).rows, [item]);
    open = true;
    assert.equal(await review.change!(sessionID, receipt, Infinity, guard), true);
    assert.equal(checks, 2);
});

test("two views share per-revision receipts; listing, navigating and stale submissions are inert", async () => {
    const f = fixture();
    const { sink, review, apply } = await f.open(config, true);
    assert.equal(review.change, apply);
    const a = reply("msg_A");
    const b = reply("msg_B");
    await sink.put({ ...a, event: "reply:past", message: "past", at: 1 });
    await sink.put(a);
    await sink.put(b);
    await sink.put(b);
    await sink.put(reply("other", second));
    await sink.put(reply("not-subscribed", source));
    const view = await review.list(query);
    assert.equal(view.rows.length, 2);
    assert(view.rows.every((row) => row.unread));
    const item = view.rows.find((row) => row.message === "msg_B")!;
    const receipt = { op: "read" as const, id: item.id, revision: item.revision, edit: item.edit };
    assert.equal(await apply(sessionID, receipt, Date.now() - 1), false);
    assert.equal(await apply(second, receipt), false);
    assert.equal(await apply(sessionID, receipt), true);
    const client = await f.open(config, true);
    const unread = { ...query, filter: "unread" as const };
    assert.deepEqual(
        (await client.review.list(unread)).rows.map((r) => r.message),
        ["msg_A"],
    );
    assert.equal((await client.review.list(unread)).gap, true);
    await client.sink.put({ ...b, version: 2 });
    await apply(sessionID, receipt);
    assert.equal((await client.review.list(unread)).rows.length, 2);
    assert.equal((await review.list({ sessionID: source })).enabled, false);
    await f.open({ sessions: [], grants: [] });
    assert.equal((await review.list(query)).enabled, false);
    assert.equal(await apply(sessionID, receipt), false);
    assert.equal((await f.store.read((s) => s.items)).length, 0);
});

test("manual undo persists and refuses stale, foreign, inaccessible or revoked changes", async () => {
    const f = fixture();
    const options = { sessions: [sessionID], grants: [{ source, event: "delivery" }] };
    const { review } = await f.open(options, true);
    await f.store.update((state) =>
        applyHandoff(
            state,
            source,
            { action: "submit", event: "delivery", version: 1, text: "decision", manual: true },
            Date.now(),
        ),
    );
    const [item] = (await review.list(query)).rows;
    const resolve = { id: item.id, revision: item.revision, edit: item.edit, op: "resolve" as const };
    assert.equal(await review.change!(sessionID, { ...resolve, edit: undefined }), false);
    assert.equal(await review.change!(sessionID, { ...resolve, until: 1000 }), false);
    assert.equal(await review.change!(source, resolve), false);
    f.offline.add(source);
    assert.equal(await review.change!(sessionID, resolve), false);
    f.offline.clear();
    assert.equal(await review.change!(sessionID, resolve), true);
    const restarted = await f.open(options, true);
    const [closed] = (await restarted.review.list({ ...query, filter: "all" })).rows;
    assert.equal(closed.resolved, true);
    assert.equal(closed.unread, true);
    const reopen = { ...resolve, edit: closed.edit, op: "reopen" as const };
    f.foreign.add(source);
    assert.equal(await restarted.apply(sessionID, reopen), false);
    f.foreign.clear();
    assert.equal(await restarted.apply(sessionID, reopen), true);
    assert.equal(await restarted.apply(sessionID, resolve), false);
    const [current] = (await restarted.review.list({ ...query, filter: "all" })).rows;
    assert.equal(current.action, "manual");
    await f.open({ sessions: [sessionID], grants: [] }, true);
    assert.equal(await restarted.apply(sessionID, { ...resolve, edit: current.edit }), false);
});

test("personal actions never settle a genuine permission", async () => {
    const f = fixture();
    const { sink, review } = await f.open(config, true);
    f.permissions.add("per_active");
    await sink.put({
        source: sessionID,
        event: "permission:per_active",
        at: Date.now(),
        version: 1,
        kind: "request",
        action: { kind: "permission", id: "per_active" },
    });
    for (const op of ["read", "save", "archive", "restore", "resolve", "reopen"] as const) {
        const [item] = (await review.list({ ...query, filter: "all" })).rows;
        assert.equal(item.action, "permission");
        assert.equal(
            await review.change!(sessionID, { id: item.id, revision: item.revision, edit: item.edit, op }),
            op !== "resolve" && op !== "reopen",
        );
    }
    assert.equal((await review.list(query)).rows[0].action, "permission");
    assert(f.permissions.has("per_active"));
});

test("authorized highlights stay scoped, omit private content, survive outage and purge on revocation", async () => {
    const f = fixture();
    const opts = { sessions: [sessionID], grants: [{ source, event: "ship" }] };
    const { review, sink } = await f.open(opts);
    await sink.put(reply("msg_A"));
    const entry: Entry = {
        kind: "highlight",
        source,
        event: "highlight:ship",
        version: 1,
        at: Date.now(),
        text: "sensitive-payload",
    };
    await f.store.update((s) => put(s, entry));
    const before = await review.list(query);
    assert.equal(before.rows.length, 2);
    assert.doesNotMatch(JSON.stringify(before), /sensitive-payload/);
    f.offline.add(source);
    assert.deepEqual(await review.list(query), { enabled: false, unavailable: true, gap: true, rows: [] });
    f.offline.clear();
    assert.deepEqual(await review.list(query), before);
    await f.open({ sessions: [sessionID], grants: [] });
    assert.doesNotMatch(await f.store.read((s) => JSON.stringify(s)), /sensitive-payload/);
    assert.equal((await review.list(query)).rows.length, 1);
    f.foreign.add(sessionID);
    assert.equal((await review.list(query)).enabled, false);
    assert.deepEqual(await f.store.read((s) => s.items), []);
});

test("permission lookup failure preserves the action until the host confirms it has gone", async () => {
    const f = fixture();
    const { sink, review } = await f.open();
    f.permissions.add("per_one");
    await sink.put({
        source: sessionID,
        event: "permission:per_one",
        version: 1,
        kind: "request",
        at: Date.now(),
        action: { kind: "permission", id: "per_one" },
    });
    assert.equal((await review.list(query)).rows[0].action, "permission");
    f.offline.add("permissions");
    f.permissions.clear();
    const lost = await review.list(query);
    assert.equal(lost.gap, true);
    assert.equal(lost.rows.length, 1);
    f.offline.clear();
    assert.deepEqual((await review.list(query)).rows, []);
});

test("regrant cannot resurrect a pending submission, even after restart", async () => {
    const f = fixture();
    const coordinated = { coordinator: sessionID, sessions: [], grants: [{ source }] };
    await f.open(coordinated);
    const submit = () =>
        f.store.update((state) =>
            applyHandoff(
                state,
                source,
                { action: "submit", event: "delivery", version: 1, text: "pending-private" },
                Date.now(),
            ),
        );
    assert.equal((await submit()).ok, true);
    await f.open({ sessions: [], grants: [] });
    assert.doesNotMatch(await f.store.read((state) => JSON.stringify(state)), /pending-private/);
    await f.open(coordinated);
    assert.equal((await submit()).ok, false);
    assert.deepEqual(await f.store.read((state) => state.pending), []);
});

test("an expired source form needs confirmation from the pending list", async () => {
    const f = fixture();
    const { sink, review } = await f.open();
    await sink.put({
        source: sessionID,
        event: "form:expired",
        version: 1,
        kind: "request",
        at: Date.now(),
        action: { kind: "form", id: "expired" },
    });
    f.offline.add("forms");
    assert.equal((await review.list(query)).rows.length, 1);
    f.offline.clear();
    assert.deepEqual((await review.list(query)).rows, []);
});

test("real decisions require source settlement; missing sources lose retained references", async () => {
    const f = fixture();
    const { review, sink, apply } = await f.open(config, true);
    await sink.put({
        source: sessionID,
        event: "form:one",
        at: Date.now(),
        version: 1,
        kind: "request",
        action: { kind: "form", id: "one" },
    });
    const [item] = (await review.list(query)).rows;
    assert.equal(item.action, "form");
    for (const op of ["resolve", "reopen"] as const)
        assert.equal(await apply(sessionID, { id: item.id, revision: item.revision, edit: item.edit, op }), false);
    assert.equal((await review.list(query)).rows.length, 1);
    f.answered.add("one");
    assert.deepEqual((await review.list(query)).rows, []);
    await sink.put(reply("msg_A"));
    f.missing.add(sessionID);
    assert.equal((await review.list(query)).enabled, false);
    assert.deepEqual(await f.store.read((s) => s.items), []);
});
