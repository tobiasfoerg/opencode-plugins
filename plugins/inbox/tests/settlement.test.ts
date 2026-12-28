import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { put } from "../src/lib/attention.ts";
import { service } from "../src/lib/service.ts";
import { emptyState } from "../src/lib/store.ts";
import type { Entry, State, Store } from "../src/lib/types.ts";

const sessionID = "ses_inbox";
const second = "ses_second";
const other = "ses_other";
const query = { sessionID };
const config = { sessions: [sessionID, second], grants: [] };

function at(offset = 0): number {
    return Date.now() + 1000 + offset;
}

function permission(id: string, source = sessionID, when = at()): Entry {
    return {
        source,
        event: `permission:${id}`,
        version: 1,
        at: when,
        kind: "request",
        action: { kind: "permission", id },
    };
}

function form(id: string, source = sessionID, when = at()): Entry {
    return {
        source,
        event: `form:${id}`,
        version: 1,
        at: when,
        kind: "request",
        action: { kind: "form", id },
    };
}

function fixture() {
    const location = { project: { id: "project" }, directory: "/fixture" };
    const calls = {
        permissionList: [] as string[],
        formGet: [] as string[],
        formList: [] as string[],
        mutations: 0,
        transcripts: 0,
    };
    const host: {
        permissionList: (sessionID: string) => unknown;
        formGet: (sessionID: string, formID: string) => unknown;
        formList: (sessionID: string) => unknown;
    } = {
        permissionList: () => [],
        formGet: (source, formID) => ({ id: formID, sessionID: source, state: { status: "pending" } }),
        formList: () => [],
    };
    const ctx = {
        location,
        options: {},
        permission: {
            async list({ sessionID: source }: { sessionID: string }) {
                calls.permissionList.push(source);
                return await host.permissionList(source);
            },
            async reply() {
                calls.mutations++;
                throw new Error("Mutation is forbidden");
            },
        },
        session: {
            async list() {
                calls.transcripts++;
                throw new Error("Transcript scan is forbidden");
            },
            async messages() {
                calls.transcripts++;
                throw new Error("Transcript scan is forbidden");
            },
            async get({ sessionID: source }: { sessionID: string }) {
                return {
                    id: source,
                    time: { created: 1 },
                    projectID: "project",
                    location,
                };
            },
            form: {
                async get({ sessionID: source, formID }: { sessionID: string; formID: string }) {
                    calls.formGet.push(formID);
                    return await host.formGet(source, formID);
                },
                async list({ sessionID: source }: { sessionID: string }) {
                    calls.formList.push(source);
                    return await host.formList(source);
                },
                async reply() {
                    calls.mutations++;
                    throw new Error("Mutation is forbidden");
                },
                async cancel() {
                    calls.mutations++;
                    throw new Error("Mutation is forbidden");
                },
            },
        },
    } as unknown as Plugin.Context;
    let state = emptyState();
    const store: Store = {
        async read(fn) {
            return await fn(structuredClone(state));
        },
        async update(fn) {
            const draft = structuredClone(state);
            const result = await fn(draft);
            state = draft;
            return result;
        },
    };
    const resetCalls = () => {
        calls.permissionList.length = 0;
        calls.formGet.length = 0;
        calls.formList.length = 0;
        calls.mutations = 0;
        calls.transcripts = 0;
    };
    const seed = async (...entries: Entry[]) => {
        await store.update((state) => {
            for (const entry of entries) assert.equal(put(state, entry), true);
        });
    };
    const open = (configured: State["settings"] = config, trusted = false, enrollment = false) =>
        service(ctx, store, configured, new AbortController().signal, trusted, enrollment);
    const events = () => state.items.flatMap((item) => item.entries.map((entry) => entry.event)).sort();
    const version = (source: string, event: string) => state.versions[JSON.stringify([source, event])];
    return { calls, host, store, seed, open, resetCalls, events, version };
}

test("settlement tombstones settle-before-created replays for exact source, kind and id", async () => {
    const f = fixture();
    const first = await f.open();
    await first.sink.settle(sessionID, "form", "shared");
    assert.equal(f.version(sessionID, "form:shared"), -1);

    // Different kind, source or id are not affected by the tombstone.
    await first.sink.put(permission("shared"));
    await first.sink.put(form("shared", second, at(1)));
    await first.sink.put(form("other", sessionID, at(2)));
    assert.deepEqual(f.events(), ["form:other", "form:shared", "permission:shared"]);

    // A replayed creation for the settled exact tuple is rejected, including after restart.
    await first.sink.put(form("shared"));
    assert.equal(f.version(sessionID, "form:shared"), -1);
    assert.deepEqual(f.events(), ["form:other", "form:shared", "permission:shared"]);

    f.host.permissionList = (source) => [{ id: "shared", sessionID: source }];
    const restarted = await f.open();
    await restarted.sink.put({ ...form("shared"), at: at(3) });
    assert.deepEqual(f.events(), ["form:other", "form:shared", "permission:shared"]);

    // Settling an existing request retracts it and keeps its tombstone.
    await restarted.sink.settle(sessionID, "form", "other");
    assert.equal(f.version(sessionID, "form:other"), -1);
    await restarted.sink.put({ ...form("other"), at: at(4) });
    assert.deepEqual(f.events(), ["form:shared", "permission:shared"]);
    assert.equal(f.version(sessionID, "form:other"), -1);
});

test("enrollment permission alone never collects settlement IDs outside a subscription", async () => {
    const f = fixture();
    const { sink } = await f.open(config, true, true);
    await sink.settle(other, "form", "private");
    assert.equal(f.version(other, "form:private"), undefined);
});

test("startup reconciles offline settlements once per source and keeps pending requests", async () => {
    const f = fixture();
    await f.seed(
        permission("p_live"),
        permission("p_gone"),
        form("f_live"),
        form("f_answered"),
        form("f_expired"),
        permission("p_second_gone", second),
    );
    f.host.permissionList = (source) =>
        source === sessionID
            ? [
                  {
                      id: "p_live",
                      sessionID: source,
                      action: "bash",
                      resources: ["/private"],
                      message: "SECRET_PERMISSION",
                  },
                  { id: "p_orphan", sessionID: source },
              ]
            : [];
    f.host.formGet = (source, formID) => {
        if (formID === "f_live")
            return {
                id: formID,
                sessionID: source,
                title: "SECRET_FORM_TITLE",
                metadata: { kind: "question", secret: "SECRET_METADATA" },
                fields: [{ key: "secret" }],
                state: { status: "pending" },
            };
        if (formID === "f_answered")
            return {
                id: formID,
                sessionID: source,
                state: { status: "answered", answer: { secret: "SECRET_ANSWER" } },
            };
        throw new Error("Expired from the detail cache");
    };
    f.host.formList = (source) => [
        {
            id: "f_live",
            sessionID: source,
            title: "SECRET_LIST_TITLE",
            metadata: { secret: "SECRET_LIST_METADATA" },
            fields: [{ key: "secret" }],
        },
    ];

    const { review } = await f.open();
    assert.deepEqual(f.events(), ["form:f_live", "permission:p_live"]);
    assert.deepEqual([...f.calls.permissionList].sort(), [second, sessionID].sort());
    assert.deepEqual([...f.calls.formGet].sort(), ["f_answered", "f_expired", "f_live"]);
    assert.deepEqual(f.calls.formList, [sessionID]);
    assert.equal(f.calls.mutations, 0);
    assert.equal(f.calls.transcripts, 0);
    assert.equal(f.version(sessionID, "permission:p_gone"), -1);
    assert.equal(f.version(sessionID, "form:f_answered"), -1);
    assert.equal(f.version(sessionID, "form:f_expired"), -1);
    assert.equal(f.version(second, "permission:p_second_gone"), -1);
    assert.equal(f.version(sessionID, "form:f_live"), 1);

    const serialized = await f.store.read((state) => JSON.stringify(state));
    assert.doesNotMatch(serialized, /SECRET_|private/);
    const view = await review.list(query);
    assert.equal(view.enabled, true);
    assert.equal(view.gap, false);
    assert.deepEqual(view.rows.map((row) => row.action ?? "").sort(), ["form", "permission"]);
});

test("startup preserves requests when host settlement data is unverified", async () => {
    for (const mode of ["unavailable", "malformed", "cross-scope"] as const) {
        const f = fixture();
        await f.seed(permission("p"), form("f"));
        f.host.permissionList = () => {
            if (mode === "unavailable") throw new Error("Offline");
            if (mode === "malformed") return "not-a-list";
            return [{ id: "p", sessionID: other }];
        };
        f.host.formGet = (source, formID) => {
            if (mode === "unavailable") throw new Error("Offline");
            if (mode === "malformed") return { id: formID, sessionID: source, state: { status: "mystery" } };
            return { id: "different", sessionID: source, state: { status: "answered" } };
        };
        f.host.formList = () => {
            if (mode === "unavailable") throw new Error("Offline");
            if (mode === "malformed") return "not-a-list";
            return [{ id: "f", sessionID: other }];
        };

        await f.open();
        assert.deepEqual(f.events(), ["form:f", "permission:p"], mode);
        assert.equal(f.version(sessionID, "permission:p"), 1, mode);
        assert.equal(f.version(sessionID, "form:f"), 1, mode);
        assert.equal(await f.store.read((state) => state.gap), true, mode);
    }
});

test("list reconciliation batches calls per source and settles only verified requests", async () => {
    const f = fixture();
    f.host.permissionList = () => [
        { id: "p1", sessionID },
        { id: "p2", sessionID },
    ];
    const { sink, review } = await f.open();
    await sink.put(permission("p1"));
    await sink.put(permission("p2"));
    await sink.put(form("f1"));
    await sink.put(form("f2"));
    f.resetCalls();

    const initial = await review.list(query);
    assert.equal(initial.rows.length, 4);
    assert.deepEqual(f.calls.permissionList, [sessionID]);
    assert.deepEqual([...f.calls.formGet].sort(), ["f1", "f2"]);
    assert.deepEqual(f.calls.formList, []);

    // p1 and f1 settled while offline; p2 and f2 remain pending.
    f.host.permissionList = () => [{ id: "p2", sessionID }];
    f.host.formGet = (source, formID) =>
        formID === "f1"
            ? { id: formID, sessionID: source, state: { status: "answered" } }
            : { id: formID, sessionID: source, state: { status: "pending" } };
    f.resetCalls();
    const partial = await review.list(query);
    assert.deepEqual(partial.rows.map((row) => row.action ?? "").sort(), ["form", "permission"]);
    assert.deepEqual(f.events(), ["form:f2", "permission:p2"]);
    assert.deepEqual(f.calls.permissionList, [sessionID]);
    assert.deepEqual([...f.calls.formGet].sort(), ["f1", "f2"]);
    assert.deepEqual(f.calls.formList, []);

    // Detail lookups fail for f2; one scoped pending list keeps it live.
    f.host.formGet = () => {
        throw new Error("Detail cache unavailable");
    };
    f.host.formList = () => [{ id: "f2", sessionID }];
    f.resetCalls();
    const fallbackPending = await review.list(query);
    assert.equal(fallbackPending.rows.length, 2);
    assert.deepEqual(f.calls.permissionList, [sessionID]);
    assert.deepEqual(f.calls.formGet, ["f2"]);
    assert.deepEqual(f.calls.formList, [sessionID]);

    // The same fallback now proves absence and settles p2 and f2 together.
    f.host.permissionList = () => [];
    f.host.formList = () => [];
    f.resetCalls();
    const settled = await review.list(query);
    assert.deepEqual(settled.rows, []);
    assert.deepEqual(f.calls.permissionList, [sessionID]);
    assert.deepEqual(f.calls.formGet, ["f2"]);
    assert.deepEqual(f.calls.formList, [sessionID]);
    assert.equal(f.version(sessionID, "permission:p2"), -1);
    assert.equal(f.version(sessionID, "form:f2"), -1);
});

test("list distinguishes unavailable, malformed and cross-scope settlement data", async () => {
    const f = fixture();
    f.host.permissionList = (source) => [{ id: "p", sessionID: source }];
    const { sink, review } = await f.open();
    await sink.put(permission("p"));
    await sink.put(form("f"));

    // Unavailable endpoints disclose a gap and preserve both requests.
    f.host.permissionList = () => {
        throw new Error("Offline");
    };
    f.host.formGet = () => {
        throw new Error("Offline");
    };
    f.host.formList = () => {
        throw new Error("Offline");
    };
    f.resetCalls();
    const offline = await review.list(query);
    assert.equal(offline.enabled, true);
    assert.equal(offline.unavailable, undefined);
    assert.equal(offline.gap, true);
    assert.equal(offline.rows.length, 2);
    assert.deepEqual(f.events(), ["form:f", "permission:p"]);
    assert.deepEqual(f.calls.permissionList, [sessionID]);
    assert.deepEqual(f.calls.formGet, ["f"]);
    assert.deepEqual(f.calls.formList, [sessionID]);

    // Malformed successes are not empty lists and never settle requests.
    for (const permissionRows of [null, "bad", [null], [{ id: "p" }], [{ id: "", sessionID }]]) {
        f.host.permissionList = () => permissionRows;
        f.host.formGet = () => ({ id: "f", sessionID, state: null });
        const malformed = await review.list(query);
        assert.equal(malformed.enabled, true);
        assert.equal(malformed.gap, true);
        assert.equal(malformed.rows.length, 2);
        assert.deepEqual(f.events(), ["form:f", "permission:p"]);
    }

    f.host.permissionList = () => [{ id: "p", sessionID }];
    f.host.formGet = () => {
        throw new Error("Detail unavailable");
    };
    f.host.formList = () => [{ id: "f" }];
    const malformedList = await review.list(query);
    assert.equal(malformedList.enabled, true);
    assert.equal(malformedList.gap, true);
    assert.equal(malformedList.rows.length, 2);
    assert.deepEqual(f.events(), ["form:f", "permission:p"]);

    // Foreign ownership fails closed while preserving stored state.
    f.host.permissionList = () => [{ id: "p", sessionID: other }];
    f.host.formGet = () => ({ id: "f", sessionID, state: { status: "pending" } });
    const foreignPermission = await review.list(query);
    assert.deepEqual(foreignPermission, { enabled: false, unavailable: true, gap: true, rows: [] });
    assert.deepEqual(f.events(), ["form:f", "permission:p"]);

    f.host.permissionList = () => [{ id: "p", sessionID }];
    f.host.formGet = () => ({ id: "f", sessionID: other, state: { status: "answered" } });
    const foreignForm = await review.list(query);
    assert.deepEqual(foreignForm, { enabled: false, unavailable: true, gap: true, rows: [] });
    assert.deepEqual(f.events(), ["form:f", "permission:p"]);

    f.host.formGet = () => {
        throw new Error("Detail unavailable");
    };
    f.host.formList = () => [{ id: "f", sessionID: other }];
    const foreignList = await review.list(query);
    assert.deepEqual(foreignList, { enabled: false, unavailable: true, gap: true, rows: [] });
    assert.deepEqual(f.events(), ["form:f", "permission:p"]);
    assert.equal(await f.store.read((state) => state.gap), true);

    // A later verified response recovers the rows without resurrecting tombstones.
    f.host.permissionList = (source) => [{ id: "p", sessionID: source }];
    f.host.formGet = (source, formID) => ({ id: formID, sessionID: source, state: { status: "pending" } });
    const recovered = await review.list(query);
    assert.equal(recovered.enabled, true);
    assert.equal(recovered.rows.length, 2);
});

test("read-only reconciliation uses metadata only, never mutates or scans transcripts", async () => {
    const f = fixture();
    await f.seed(permission("p"), form("f"));
    f.host.permissionList = (source) => [
        { id: "p", sessionID: source, action: "bash", resources: ["/private/path"], message: "SECRET_PERMISSION" },
    ];
    f.host.formGet = (source, formID) => ({
        id: formID,
        sessionID: source,
        title: "SECRET_TITLE",
        fields: [{ key: "field", placeholder: "SECRET_FIELD" }],
        state: { status: "pending" },
    });
    const { sink, review } = await f.open(config, false);
    assert.equal(review.change, undefined);
    assert.equal(review.subscription, undefined);

    const pendingView = await review.list(query);
    assert.equal(pendingView.enabled, true);
    assert.equal(pendingView.writable, false);
    assert.equal(pendingView.rows.length, 2);

    f.host.permissionList = () => [];
    f.host.formGet = (source, formID) => ({
        id: formID,
        sessionID: source,
        title: "SECRET_TITLE",
        state: { status: "cancelled", message: "SECRET_MESSAGE" },
    });
    const settledView = await review.list(query);
    assert.equal(settledView.enabled, true);
    assert.equal(settledView.rows.length, 0);
    assert.equal(f.calls.mutations, 0);
    assert.equal(f.calls.transcripts, 0);
    assert.deepEqual(f.events(), []);
    assert.equal(f.version(sessionID, "permission:p"), -1);
    assert.equal(f.version(sessionID, "form:f"), -1);
    const serialized = await f.store.read((state) => JSON.stringify(state));
    assert.doesNotMatch(serialized, /SECRET_/);
    assert.equal(typeof (await sink.subscribed(sessionID, at())), "number");
});
