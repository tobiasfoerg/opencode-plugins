import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { reports } from "../src/lib/server-reports.ts";
import { summarize, type Fact } from "../src/lib/report.ts";

const sessionID = "private-session";
const query = { sessionID };
const facts: Fact[] = [];
function push(data: Omit<Fact, "at" | "id" | "session"> & Record<string, unknown>) {
    facts.push({ ...data, id: String(facts.length), at: 100 + facts.length, session: sessionID } as Fact);
}
push({ kind: "begin", child: true, selected: "a/m" });
push({ kind: "hop", agent: "build", from: "a/m", to: "b/m", reason: "HTTP 429", attempt: 1 });
push({ kind: "retry", attempt: 1, message: "m" });
push({ kind: "hop", agent: "build", from: "b/m", to: "c/m#high", reason: "HTTP 503", attempt: 2 });
push({ kind: "retry", attempt: 2, message: "m" });
push({ kind: "start", agent: "build", model: "c/m#high", message: "m" });
push({ kind: "end", ok: true, message: "m", tokens: 30, cost: null });
push({ kind: "success" });
function summary(events: Fact[]) {
    return summarize(
        { enabled: true, days: 7, since: 90, gaps: 0, facts: events },
        { ...query, range: "custom", from: 100, to: 110 },
        sessionID,
        112,
    );
}
test("multi-hop recovery requires an observed matching backup and terminal success", () => {
    const r = summary(facts);
    assert.deepEqual(
        [r.executions, r.affected, r.hops, r.recovered, r.recoveryMs, r.nativeRetries],
        [1, 1, 2, 1, 5, 0],
    );
    assert.equal(r.models[0].selected, "a/m");
    assert.equal(r.agents[0].child, true);
    assert.equal(r.cost, null);
    assert.equal(r.tokens, 30);
    for (const index of [2, 4, 5, 6, 7]) assert.equal(summary(facts.filter((_, i) => i !== index)).unknown, 1);
    const later = summary([...facts.slice(0, 7), { ...facts[4], id: "later", at: 107 }, facts[7]]);
    assert.equal(later.nativeRetries, 1);
    assert.equal(later.recoveryMs, 5);
    const wrongID = facts.map((f) => (f.kind === "start" ? { ...f, message: "other" } : f));
    assert.equal(summary(wrongID).unknown, 1);
    assert.equal(summary([...facts.slice(0, 7), { ...facts[7], at: 110 }]).unknown, 1);
    for (const kind of ["manual", "cooldown", "gap"] as const) {
        assert.equal(
            summary([...facts.slice(0, 5), { kind, id: "extra", at: 104, session: sessionID }, ...facts.slice(5)])
                .unknown,
            1,
        );
    }
    for (const kind of ["failure", "interrupt"] as const) {
        const out = summary([...facts.slice(0, -1), { kind, id: "terminal", at: 107, session: sessionID }]);
        assert.equal(out.recovered, 0);
        assert.equal(out[kind === "failure" ? "failed" : "interrupted"], 1);
    }
    assert.equal(summary([facts[0], facts[2], ...facts.slice(5)]).nativeRetries, 1);
    assert.equal(summary([facts[0], facts[2], ...facts.slice(5)]).affected, 0);
    const paused = summary([
        ...facts.slice(0, 7),
        { kind: "gap", id: "pause", at: 107, session: sessionID },
        { kind: "failure", id: "later", at: 108, session: sessionID },
    ]);
    assert.deepEqual([paused.unknown, paused.failed], [1, 0]);
});

test("standalone blocks count without affecting recovery; blocks after a hop replace technical outcomes", () => {
    const trace: Fact[] = [facts[0], facts[1], { kind: "blocked", id: "x", at: 103, session: sessionID }];
    for (let mask = 0; mask < 8; mask++) {
        const r = summary(trace.filter((_, i) => mask & (1 << i)));
        assert.equal(r.affected, Number((mask & 3) === 3));
        assert.equal(r.unknown, Number(mask === 3));
        assert.equal(r.failed + r.interrupted + r.recovered, 0);
        assert.equal(r.blocked, Number((mask & 5) === 5));
        assert.ok(r.blocked <= r.executions);
    }
});

test("all 256 subsets of a recovery trace balance, including missing events", () => {
    for (let mask = 0; mask < 256; mask++) {
        const r = summary(facts.filter((_, i) => mask & (1 << i)));
        assert.equal(r.affected, r.recovered + r.failed + r.interrupted + r.unknown);
        assert.ok(r.affected <= r.executions);
        for (const rows of [r.models, r.agents])
            assert.equal(
                rows.reduce((n, row) => n + row.steps, 0),
                r.steps,
            );
        assert.equal(
            r.fallbacks.reduce((n, row) => n + row.count, 0),
            r.hops + r.exhausted,
        );
    }
});

test("default-on, scoped, serialized, deduplicated and sanitized reports survive missing storage writes", async () => {
    const directory = "/secret/path";
    const location = { directory, project: { id: "project" } };
    const store = new Map<string, unknown>();
    let fail = false;
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const controller = new AbortController();
    const ctx = {
        location,
        session: {
            async get({ sessionID: id }: { sessionID: string }) {
                return {
                    location: id === "elsewhere" ? { ...location, workspaceID: "other" } : location,
                    projectID: "project",
                    title: "secret-title",
                    parentID: id === "child" ? sessionID : undefined,
                };
            },
        },
        storage: {
            async get(key: string) {
                return structuredClone(store.get(key));
            },
            async set(key: string, value: unknown) {
                if (fail) throw new Error("storage");
                store.set(key, structuredClone(value));
            },
        },
        event: { subscribe: () => stream.readable },
    };
    const api = reports(ctx as unknown as Parameters<typeof reports>[0], controller.signal);
    const event = async (type: string, id: string, extra = {}) => {
        const value = {
            type: `session.${type}`,
            location: type.startsWith("execution.") ? undefined : location,
            created: Date.now(),
            id: `${id}-${type}`,
            data: {
                sessionID: id,
                agent: "build",
                assistantMessageID: "secret-message",
                credentialID: "secret-key",
                native: "secret-output",
                error: "secret-error",
                model: { id: "test", providerID: "stub" },
                ...extra,
            },
        };
        await writer.write(value);
        await writer.write(value);
    };
    await Promise.all(
        [sessionID, "child"].map(async (id) => {
            await event("execution.started", id);
            await event("step.started", id);
            await event("step.ended", id, {
                finish: "stop",
                tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
            });
            await event("execution.succeeded", id);
        }),
    );
    const report = await api.read(query);
    assert.equal(report.enabled, true);
    assert.equal(report.gaps, 0);
    assert.equal(report.steps, 1);
    assert.equal(report.tokens, 15);
    assert.equal(report.cost, null);
    const project = { ...query, scope: "project" as const };
    assert.equal((await api.read(project)).agents.length, 2);
    const other = reports(
        {
            ...ctx,
            location: { ...location, workspaceID: "other" },
            event: { subscribe: () => [] },
        } as unknown as Parameters<typeof reports>[0],
        controller.signal,
    );
    const elsewhere = { ...project, sessionID: "elsewhere" };
    await assert.rejects(other.read(project), /Open a session/);
    await assert.rejects(api.change({ ...elsewhere, clear: true }), /Open a session/);
    assert.equal((await other.read(elsewhere)).enabled, true);
    await other.change({ ...elsewhere, enabled: false });
    assert.equal((await api.read(query)).enabled, true);
    assert.equal((await other.read(elsewhere)).steps, 0);
    assert.doesNotMatch(JSON.stringify([...store]), /secret|private-session/);
    await event("execution.started", "gap");
    api.hop("gap", "build", "stub/first", "stub/test", "HTTP 429", 1, Date.now());
    await api.read(query);
    fail = true;
    api.mark("gap", "manual");
    await assert.rejects(api.change({ ...query, days: 3 }), /storage/);
    fail = false;
    assert.ok((await api.read(query)).gaps > 0);
    await event("retry.scheduled", "gap", { attempt: 1 });
    await event("step.started", "gap");
    await event("step.ended", "gap", { finish: "stop", cost: 0 });
    await event("execution.succeeded", "gap");
    const partial = await api.read({ sessionID: "gap" });
    assert.equal(partial.unknown, 1);
    assert.equal(partial.cost, null);
    api.remove("gap");
    await api.change({ ...query, enabled: false });
    api.remove("child");
    assert.equal((await api.read(project)).steps, 1);
    await api.change({ ...query, clear: true });
    assert.equal((await api.read(project)).steps, 0);
    await api.change({ ...query, enabled: true });
    let writes = 0;
    const set = ctx.storage.set.bind(ctx.storage);
    ctx.storage.set = async (key, value) => {
        writes++;
        await set(key, value);
    };
    for (let i = 0; i < 100; i++) api.mark(sessionID, "cooldown");
    assert.equal((await api.read(query)).cooldown, 100);
    assert.equal(writes, 1);
    await api.change({ ...query, clear: true });
    assert.equal((await api.read(query)).cooldown, 0);
    await event("execution.started", "filtered");
    await event("execution.failed", "filtered", {
        error: {
            type: "provider.content-filter",
            status: 200,
            message: "cyber_policy",
            response: { body: "raw-fixture" },
        },
    });
    assert.equal((await api.read(project)).blocked, 1);
    assert.doesNotMatch(JSON.stringify([...store]), /cyber_policy|raw-fixture/);
    await event("execution.started", "overflow");
    api.hop("overflow", "build", "stub/first", "stub/test", "HTTP 429", 1, Date.now());
    await api.read(query);
    // Drop a selection while a full batch is already being written.
    const get = ctx.session.get.bind(ctx.session);
    ctx.session.get = async (input) => {
        if (input.sessionID === "trigger") api.mark("overflow", "manual");
        return get(input);
    };
    api.mark("trigger", "manual");
    for (let i = 0; i < 255; i++) api.mark(sessionID, "cooldown");
    await api.read(query);
    await event("retry.scheduled", "overflow", { attempt: 1 });
    await event("step.started", "overflow");
    await event("step.ended", "overflow", { finish: "stop" });
    await event("execution.succeeded", "overflow");
    const overflow = await api.read({ sessionID: "overflow" });
    assert.deepEqual([overflow.unknown, overflow.recovered], [1, 0]);
    await writer.close();
    controller.abort();
});

test("policy notices verify both sessions and never copy error data, even when Reports is off", async () => {
    const location = { directory: "/blocked", project: { id: "project" } };
    const controller = new AbortController();
    const messages: { id: string; sessionID: string; resume: boolean }[] = [];
    const store: unknown[] = [];
    const error = {
        type: "provider.content-filter",
        status: 200,
        message: "cyber_policy",
        response: { body: "raw-fixture" },
    };
    const failure = (sessionID: string) => ({
        id: `event-${sessionID}`,
        type: "session.execution.failed",
        created: Date.now(),
        location,
        data: { sessionID, error },
    });
    const ctx = {
        location,
        session: {
            async get({ sessionID: id }: { sessionID: string }) {
                if (id === "missing") throw new Error("No parent");
                return {
                    id,
                    location: id === "foreign" ? { ...location, workspaceID: "elsewhere" } : location,
                    projectID: id === "other" ? "another" : "project",
                    parentID: (
                        {
                            child: "parent",
                            orphan: "missing",
                            fork: "parent",
                            cross: "foreign",
                            outside: "other",
                        } as Record<string, string>
                    )[id],
                    fork: id === "fork" ? {} : undefined,
                };
            },
            async synthetic(input: (typeof messages)[number]) {
                messages.push(input);
            },
        },
        storage: {
            async get() {
                return { enabled: false, days: 30, since: null, gaps: 0, facts: [] };
            },
            async set(_: string, value: unknown) {
                store.push(value);
            },
        },
        event: {
            subscribe: () => ["child", "child", "orphan", "fork", "cross", "outside", "foreign", "other"].map(failure),
        },
    };
    const api = reports(ctx as unknown as Parameters<typeof reports>[0], controller.signal);
    try {
        await new Promise((resolve) => setImmediate(resolve));
        const distinct = new Map(messages.map((m) => [m.id, m.sessionID]));
        assert.deepEqual([...distinct.values()].sort(), ["child", "cross", "fork", "orphan", "outside", "parent"]);
        assert(messages.every((m) => m.resume === false));
        assert.doesNotMatch(JSON.stringify(messages), /cyber_policy|raw-fixture/);
        assert.equal((await api.read({ sessionID: "child" })).blocked, 0);
        assert.deepEqual(store, []);
    } finally {
        controller.abort();
    }
});

test("startup queues observations until the saved choice is known and preserves retention", async () => {
    for (const choice of [undefined, false, true]) {
        const location = { directory: `/startup-${String(choice)}`, project: { id: "scope" } };
        const controller = new AbortController();
        let release!: () => void;
        const ready = new Promise<void>((resolve) => {
            release = resolve;
        });
        let value: unknown = {
            days: 17,
            since: null,
            gaps: 0,
            facts: [],
            ...(choice === undefined ? {} : { enabled: choice }),
        };
        const api = reports(
            {
                location,
                session: {
                    async get() {
                        return { location, projectID: "scope" };
                    },
                },
                storage: {
                    async get() {
                        await ready;
                        return structuredClone(value);
                    },
                    async set(_: string, data: unknown) {
                        value = structuredClone(data);
                    },
                },
                event: { subscribe: () => [] },
            } as unknown as Parameters<typeof reports>[0],
            controller.signal,
        );
        api.mark(sessionID, "cooldown");
        release();
        const result = await api.read(query);
        assert.equal(result.enabled, choice ?? true);
        assert.equal(result.days, 17);
        assert.equal(result.cooldown, choice === false ? 0 : 1);
        assert.equal(result.gaps, 0);
        controller.abort();
    }
});

test("retention prunes expired events and bounds busy projects without touching routing keys", async () => {
    const now = Date.now();
    const location = { directory: "/retention", project: { id: "retention" } };
    let data = {
        enabled: false,
        days: 30,
        since: now - 2 * 86400000,
        gaps: 0,
        facts: Array.from({ length: 2050 }, (_, i) => ({
            id: String(i),
            session: "s",
            at: now - (i < 100 ? 2 * 86400000 : 10),
            kind: "manual",
        })),
    };
    const controller = new AbortController();
    const api = reports(
        {
            location,
            session: {
                async get() {
                    return { location, projectID: "retention" };
                },
            },
            storage: {
                async get(key: string) {
                    assert.match(key, /^reports\/v1\//);
                    return structuredClone(data);
                },
                async set(key: string, value: typeof data) {
                    assert.match(key, /^reports\/v1\//);
                    data = value;
                },
            },
            event: { subscribe: () => [] },
        } as unknown as Parameters<typeof reports>[0],
        controller.signal,
    );
    const first = await api.read({ ...query, scope: "project" });
    assert.equal(first.manual, 2048);
    assert.ok(first.gaps > 0);
    await api.change({ ...query, days: 1 });
    assert.equal(data.facts.length, 1950);
    assert.equal(data.since, now - 10);
    await assert.rejects(api.change({ ...query, days: 91 }), /Invalid/);
    await assert.rejects(api.read({ ...query, range: "custom", from: 1, to: 1 }), /valid date/);
    controller.abort();
});
