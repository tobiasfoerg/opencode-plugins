import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { test } from "vite-plus/test";
import { createStore, emptyState } from "../src/lib/store.ts";
import { preferences, setPreference } from "../src/lib/preferences.ts";
import type { Entry, Item, State } from "../src/lib/types.ts";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
type Stored = Awaited<ReturnType<Storage["get"]>>;

const scope = JSON.stringify({ directory: "/work/one", workspace: "/work/one" });
const keyFor = (value: string) => createHash("sha256").update(value).digest("hex");

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

async function tick() {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function memoryStorage(
    data = new Map<string, unknown>(),
    options: {
        clone?: boolean;
        onGet?: (key: string) => void;
        onSet?: (key: string, value: unknown) => void;
    } = {},
) {
    const calls = { gets: 0, sets: 0 };
    const storage: Storage = {
        async get(key) {
            calls.gets++;
            options.onGet?.(key);
            const value = data.get(key);
            return (options.clone ? structuredClone(value) : value) as Stored;
        },
        async set(key, value) {
            calls.sets++;
            options.onSet?.(key, value);
            const snapshot = options.clone ? structuredClone(value) : value;
            data.set(key, snapshot);
        },
    };
    return { data, calls, storage };
}

function reply(overrides: Partial<Entry> = {}): Entry {
    return {
        source: "session-a",
        event: "message-a",
        version: 1,
        at: 100,
        kind: "reply",
        ...overrides,
    };
}

function sampleItem(overrides: Partial<Item> = {}): Item {
    return {
        id: "group-a",
        revision: 2,
        entries: [
            reply({ message: "m-1", text: "first reply" }),
            {
                source: "project-a",
                event: "handoff-1",
                version: 3,
                at: 200,
                kind: "highlight",
                work: "work-1",
                text: "milestone reached",
            },
            {
                source: "project-a",
                event: "request-1",
                version: 1,
                at: 300,
                kind: "request",
                action: { kind: "permission", id: "permission-1" },
            },
        ],
        read: 1,
        saved: true,
        archived: false,
        snooze: 0,
        ...overrides,
    };
}

function sampleState(): State {
    return {
        schema: 1,
        settings: {
            sessions: ["session-a", "session-b"],
            grants: [
                { source: "session-a" },
                { source: "project-a", event: "handoff-1" },
                { source: "project-b", work: "work-1" },
            ],
            coordinator: "session-b",
        },
        since: { "session-a": 10, "project-a": 20 },
        items: [
            sampleItem(),
            {
                id: "manual-a",
                revision: 1,
                entries: [
                    {
                        source: "session-a",
                        event: "manual-1",
                        version: 1,
                        at: 400,
                        kind: "request",
                        action: { kind: "manual" },
                    },
                ],
                read: 0,
                saved: false,
                archived: true,
                snooze: 500,
            },
        ],
        pending: [reply({ message: "m-2", text: "queued", action: { kind: "form", id: "form-1" } })],
        versions: { "session-a": 2, "project-a": 3, retracted: -4 },
        gap: true,
        sequence: 7,
    };
}

test("emptyState returns a complete fresh state every time", () => {
    const first = emptyState();
    assert.deepEqual(first, {
        schema: 1,
        settings: { sessions: [], grants: [] },
        since: {},
        items: [],
        pending: [],
        versions: {},
        gap: false,
        sequence: 0,
    });
    first.settings.sessions.push("session-a");
    first.settings.grants.push({ source: "session-a" });
    first.since["session-a"] = 1;
    first.items.push(sampleItem());
    first.pending.push(reply());
    first.versions["session-a"] = 1;
    first.gap = true;
    first.sequence = 9;
    assert.deepEqual(emptyState(), {
        schema: 1,
        settings: { sessions: [], grants: [] },
        since: {},
        items: [],
        pending: [],
        versions: {},
        gap: false,
        sequence: 0,
    });
});

test("reads initialize empty state without writing and never leak mutable state", async () => {
    const mem = memoryStorage();
    const store = createStore(mem.storage, scope);

    const leaked = await store.read((state) => {
        state.settings.sessions.push("session-a");
        state.items.push(sampleItem());
        state.sequence = 4;
        return state;
    });
    assert.equal(leaked.sequence, 4);
    assert.deepEqual(mem.data, new Map());
    assert.equal(mem.calls.sets, 0);

    leaked.settings.sessions.push("session-b");
    leaked.sequence = 5;
    assert.deepEqual(await store.read((state) => state), emptyState());
    assert.equal(mem.calls.sets, 0);
});

test("update persists a validated detached state and new stores read it", async () => {
    const mem = memoryStorage(undefined, { clone: true });
    const store = createStore(mem.storage, scope);
    const desired = sampleState();

    const result = await store.update(async (state) => {
        await Promise.resolve();
        Object.assign(state, desired);
        return state.sequence;
    });
    assert.equal(result, 7);
    assert.equal(mem.calls.sets, 1);

    desired.settings.sessions.push("mutated-after-commit");
    desired.items[0].entries[0].text = "mutated text";
    desired.pending.length = 0;

    const reopened = createStore(mem.storage, scope);
    assert.deepEqual(await reopened.read((state) => state), sampleState());
});

test("update skips storage.set when state is unchanged", async () => {
    const mem = memoryStorage(undefined, { clone: true });
    const store = createStore(mem.storage, scope);

    assert.equal(
        await store.update((state) => {
            state.sequence = 3;
            state.since = { a: 1, b: 2 };
            return "changed";
        }),
        "changed",
    );
    assert.equal(mem.calls.sets, 1);
    const snapshot = mem.data.get(keyFor(scope));

    assert.deepEqual(
        await store.update((state) => ({ sequence: state.sequence, sessions: state.settings.sessions.length })),
        { sequence: 3, sessions: 0 },
    );
    assert.equal(mem.calls.sets, 1);

    assert.equal(
        await store.update((state) => {
            state.sequence = 3;
            state.settings.sessions = [];
            state.since = { b: 2, a: 1 };
            return "same";
        }),
        "same",
    );
    assert.equal(mem.calls.sets, 1);
    assert.equal(mem.data.get(keyFor(scope)), snapshot);

    await store.update((state) => {
        state.sequence = 4;
    });
    assert.equal(mem.calls.sets, 2);
});

test("update returns a callback copy detached from persisted state", async () => {
    const mem = memoryStorage();
    const store = createStore(mem.storage, scope);

    const callbackState = await store.update((state) => {
        state.sequence = 4;
        state.settings.sessions.push("session-a");
        return state;
    });
    assert.equal(mem.calls.sets, 1);
    callbackState.sequence = 99;
    callbackState.settings.sessions.push("leak");
    callbackState.settings.grants.push({ source: "leak" });
    callbackState.items.push(sampleItem());

    assert.deepEqual(await store.read((state) => state), {
        ...emptyState(),
        settings: { sessions: ["session-a"], grants: [] },
        sequence: 4,
    });

    const readState = await store.read((state) => state);
    readState.sequence = 100;
    readState.settings.sessions.push("leak");
    assert.deepEqual(await store.read((state) => state), {
        ...emptyState(),
        settings: { sessions: ["session-a"], grants: [] },
        sequence: 4,
    });
});

test("failed update callbacks and invalid resulting state write nothing", async () => {
    const mem = memoryStorage(undefined, { clone: true });
    const store = createStore(mem.storage, scope);
    await store.read(() => undefined);

    const baseline = await store.update((state) => {
        state.sequence = 1;
        state.settings.sessions.push("session-a");
        return state.sequence;
    });
    assert.equal(baseline, 1);
    assert.equal(mem.calls.sets, 1);

    await assert.rejects(
        store.update((state) => {
            state.sequence = 50;
            state.settings.sessions.push("rolled-back");
            throw new Error("callback failed");
        }),
        /callback failed/,
    );
    assert.equal(mem.calls.sets, 1);

    await assert.rejects(
        store.update(async (state) => {
            await Promise.resolve();
            state.sequence = 60;
            state.settings.sessions.push("rolled-back");
            throw new Error("async callback failed");
        }),
        /async callback failed/,
    );
    assert.equal(mem.calls.sets, 1);

    await assert.rejects(
        store.update((state) => {
            state.sequence = -1;
            return state;
        }),
        /Invalid Inbox state at sequence/,
    );
    assert.equal(mem.calls.sets, 1);

    await assert.rejects(
        store.update((state) => {
            state.items.push({ ...sampleItem(), saved: "yes" } as unknown as Item);
            return state;
        }),
        /Invalid Inbox state at items\[0\]\.saved/,
    );
    assert.equal(mem.calls.sets, 1);

    assert.deepEqual(await store.read((state) => state), {
        ...emptyState(),
        settings: { sessions: ["session-a"], grants: [] },
        sequence: 1,
    });
});

test("storage write failures propagate without poisoning later operations", async () => {
    let failSet = true;
    let failGet = false;
    const mem = memoryStorage(undefined, {
        clone: true,
        onGet() {
            if (failGet) throw new Error("read failed");
        },
        onSet() {
            if (failSet) throw new Error("write failed");
        },
    });
    const store = createStore(mem.storage, scope);

    await assert.rejects(
        store.update((state) => {
            state.sequence = 5;
            return state.sequence;
        }),
        /write failed/,
    );
    assert.equal(mem.calls.sets, 1);
    failSet = false;
    assert.equal(await store.read((state) => state.sequence), 0);

    failGet = true;
    await assert.rejects(
        store.read((state) => state),
        /read failed/,
    );
    await assert.rejects(
        store.update((state) => state),
        /read failed/,
    );
    failGet = false;

    assert.equal(
        await store.update((state) => {
            state.sequence = 5;
            return state.sequence;
        }),
        5,
    );
    assert.equal(await store.read((state) => state.sequence), 5);
});

test("invalid durable data fails closed without writing", async () => {
    const invalidStates: Array<[string, unknown]> = [
        ["null", null],
        ["array", []],
        ["string", "state"],
        ["custom prototype", Object.assign(Object.create({ inherited: true }), emptyState())],
        ["wrong schema", { ...emptyState(), schema: 2 }],
        ["missing field", { schema: 1 }],
        ["unknown state field", { ...emptyState(), extra: true }],
        ["bad settings", { ...emptyState(), settings: [] }],
        ["bad sessions", { ...emptyState(), settings: { sessions: [1], grants: [] } }],
        ["empty session", { ...emptyState(), settings: { sessions: [""], grants: [] } }],
        ["unknown settings field", { ...emptyState(), settings: { sessions: [], grants: [], extra: [] } }],
        ["bad grants", { ...emptyState(), settings: { sessions: [], grants: {} } }],
        ["empty grant source", { ...emptyState(), settings: { sessions: [], grants: [{ source: "" }] } }],
        ["bad grant event", { ...emptyState(), settings: { sessions: [], grants: [{ source: "s", event: 1 }] } }],
        ["bad coordinator", { ...emptyState(), settings: { sessions: [], grants: [], coordinator: 2 } }],
        ["nan since", { ...emptyState(), since: { s: Number.NaN } }],
        ["infinite since", { ...emptyState(), since: { s: Number.POSITIVE_INFINITY } }],
        ["negative since", { ...emptyState(), since: { s: -1 } }],
        ["bad since container", { ...emptyState(), since: [] }],
        ["negative sequence", { ...emptyState(), sequence: -1 }],
        ["fractional sequence", { ...emptyState(), sequence: 1.5 }],
        ["bad gap", { ...emptyState(), gap: 0 }],
        ["bad versions", { ...emptyState(), versions: { s: "1" } }],
        ["fractional version", { ...emptyState(), versions: { s: 1.5 } }],
        ["bad items", { ...emptyState(), items: {} }],
        ["bad item", { ...emptyState(), items: [{}] }],
        ["bad item id", { ...emptyState(), items: [{ ...sampleItem(), id: "" }] }],
        ["negative revision", { ...emptyState(), items: [{ ...sampleItem(), revision: -1 }] }],
        ["fractional revision", { ...emptyState(), items: [{ ...sampleItem(), revision: 1.2 }] }],
        ["bad entries", { ...emptyState(), items: [{ ...sampleItem(), entries: null }] }],
        ["bad saved", { ...emptyState(), items: [{ ...sampleItem(), saved: 1 }] }],
        ["bad archived", { ...emptyState(), items: [{ ...sampleItem(), archived: "no" }] }],
        ["bad read", { ...emptyState(), items: [{ ...sampleItem(), read: 0.5 }] }],
        ["negative snooze", { ...emptyState(), items: [{ ...sampleItem(), snooze: -1 }] }],
        [
            "bad entry kind",
            { ...emptyState(), items: [sampleItem({ entries: [reply({ kind: "other" as Entry["kind"] })] })] },
        ],
        ["empty entry source", { ...emptyState(), items: [sampleItem({ entries: [reply({ source: "" })] })] }],
        [
            "bad entry event",
            { ...emptyState(), items: [sampleItem({ entries: [reply({ event: 1 as unknown as string })] })] },
        ],
        ["zero entry version", { ...emptyState(), items: [sampleItem({ entries: [reply({ version: 0 })] })] }],
        ["negative entry version", { ...emptyState(), items: [sampleItem({ entries: [reply({ version: -1 })] })] }],
        ["fractional entry version", { ...emptyState(), items: [sampleItem({ entries: [reply({ version: 1.5 })] })] }],
        ["bad entry at", { ...emptyState(), items: [sampleItem({ entries: [reply({ at: Number.NaN })] })] }],
        [
            "bad message",
            { ...emptyState(), items: [sampleItem({ entries: [reply({ message: 4 as unknown as string })] })] },
        ],
        ["bad work", { ...emptyState(), items: [sampleItem({ entries: [reply({ work: "" })] })] }],
        ["bad text", { ...emptyState(), items: [sampleItem({ entries: [reply({ text: 5 as unknown as string })] })] }],
        [
            "bad action kind",
            { ...emptyState(), items: [sampleItem({ entries: [reply({ action: { kind: "other" } as never })] })] },
        ],
        [
            "manual action id",
            {
                ...emptyState(),
                items: [sampleItem({ entries: [reply({ action: { kind: "manual", id: "x" } as never })] })],
            },
        ],
        [
            "permission action missing id",
            { ...emptyState(), items: [sampleItem({ entries: [reply({ action: { kind: "permission" } as never })] })] },
        ],
        [
            "form action bad id",
            {
                ...emptyState(),
                items: [sampleItem({ entries: [reply({ action: { kind: "form", id: 1 } as never })] })],
            },
        ],
        [
            "bad entry field",
            { ...emptyState(), items: [sampleItem({ entries: [{ ...reply(), extra: true } as Entry] })] },
        ],
        ["bad pending", { ...emptyState(), pending: {} }],
        ["bad pending entry", { ...emptyState(), pending: [reply({ version: -1 })] }],
        ["string preview preference", { ...emptyState(), preferences: { version: 1, previewReplies: "false" } }],
        ["numeric preview preference", { ...emptyState(), preferences: { version: 1, previewReplies: 0 } }],
        ["null preview preference", { ...emptyState(), preferences: { version: 1, previewReplies: null } }],
        ["unknown preferences field", { ...emptyState(), preferences: { version: 1, extra: true } }],
    ];

    for (const [name, raw] of invalidStates) {
        const mem = memoryStorage();
        mem.data.set(keyFor(scope), raw);
        const store = createStore(mem.storage, scope);
        await assert.rejects(
            store.read((state) => state),
            /Invalid Inbox state/,
            name,
        );
        let called = false;
        await assert.rejects(
            store.update((state) => {
                called = true;
                return state;
            }),
            /Invalid Inbox state/,
            name,
        );
        assert.equal(called, false, name);
        assert.equal(mem.calls.sets, 0, name);
        assert.equal(mem.data.get(keyFor(scope)), raw, name);
    }
});

test("record keys are copied without prototype pollution", async () => {
    const mem = memoryStorage(undefined, { clone: true });
    const store = createStore(mem.storage, scope);
    const since = JSON.parse('{"__proto__":5,"session-a":6}') as Record<string, number>;

    await store.update((state) => {
        state.since = since;
        return state;
    });
    const saved = await store.read((state) => state.since);
    assert.equal(Object.getPrototypeOf(saved), Object.prototype);
    assert.equal(Object.hasOwn(saved, "__proto__"), true);
    assert.equal(saved["__proto__"], 5);
    assert.equal(saved["session-a"], 6);
    assert.deepEqual(saved, since);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("scope is hashed for the native storage key and separates locations", async () => {
    const mem = memoryStorage();
    const scopeA = JSON.stringify({ directory: "/work/a", workspace: "/work/a" });
    const scopeB = JSON.stringify({ directory: "/work/b", workspace: "/work/b" });
    const a = createStore(mem.storage, scopeA);
    const b = createStore(mem.storage, scopeB);

    const key = keyFor(scopeA);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.notEqual(key, scopeA);
    assert.equal(keyFor(scopeA), key);
    assert.notEqual(keyFor(scopeA), keyFor(scopeB));

    await a.update((state) => {
        state.sequence = 11;
    });
    assert.deepEqual([...mem.data.keys()], [key]);
    assert.equal(mem.data.has(scopeA), false);
    assert.equal(await b.read((state) => state.sequence), 0);

    await b.update((state) => {
        state.sequence = 22;
    });
    assert.deepEqual(new Set(mem.data.keys()), new Set([key, keyFor(scopeB)]));
    assert.equal(await a.read((state) => state.sequence), 11);
    assert.equal(await createStore(mem.storage, scopeA).read((state) => state.sequence), 11);
});

test("serializes async updates and reads across store instances sharing a scope", async () => {
    const mem = memoryStorage(undefined, { clone: true });
    const first = createStore(mem.storage, scope);
    const second = createStore(memoryStorage(mem.data, { clone: true }).storage, scope);
    const entered = deferred();
    const release = deferred();
    const order: string[] = [];

    const slow = first.update(async (state) => {
        state.sequence += 1;
        order.push("first-start");
        entered.resolve();
        await release.promise;
        state.settings.sessions.push("first");
        order.push("first-end");
        return state.sequence;
    });
    await entered.promise;

    let secondEntered = false;
    const fast = second.update(async (state) => {
        secondEntered = true;
        order.push("second-start");
        state.sequence += 1;
        state.settings.sessions.push("second");
        return state.sequence;
    });
    let readFinished = false;
    const read = first.read((state) => {
        readFinished = true;
        order.push("read");
        return { sequence: state.sequence, sessions: [...state.settings.sessions] };
    });

    await tick();
    assert.equal(secondEntered, false);
    assert.equal(readFinished, false);
    release.resolve();

    const [slowResult, fastResult, snapshot] = await Promise.all([slow, fast, read]);
    assert.equal(slowResult, 1);
    assert.equal(fastResult, 2);
    assert.deepEqual(snapshot, { sequence: 2, sessions: ["first", "second"] });
    assert.deepEqual(order, ["first-start", "first-end", "second-start", "read"]);
});

test("holds serialization for the duration of an async read callback", async () => {
    const mem = memoryStorage();
    const store = createStore(mem.storage, scope);
    await store.update((state) => {
        state.sequence = 1;
    });
    const entered = deferred();
    const release = deferred();
    let updateEntered = false;

    const read = store.read(async (state) => {
        entered.resolve();
        await release.promise;
        return state.sequence;
    });
    await entered.promise;
    const update = store.update((state) => {
        updateEntered = true;
        state.sequence += 1;
        return state.sequence;
    });
    await tick();
    assert.equal(updateEntered, false);
    release.resolve();

    assert.equal(await read, 1);
    assert.equal(await update, 2);
    assert.equal(await store.read((state) => state.sequence), 2);
});

test("legacy states without preferences or enrollment load without writes and keep stored data", async () => {
    const legacy = sampleState();
    delete legacy.preferences;
    delete legacy.enrollment;
    const mem = memoryStorage();
    mem.data.set(keyFor(scope), structuredClone(legacy));
    const store = createStore(mem.storage, scope);

    const read = await store.read((state) => ({
        state: structuredClone(state),
        prefs: preferences(state, {}),
    }));
    assert.deepEqual(read.state, legacy);
    assert.equal(read.prefs.previewReplies, true);
    assert.equal(read.prefs.sources.previewReplies, "default");
    assert.equal(mem.calls.sets, 0);

    const revision = read.prefs.revision;
    const saved = await store.update((state) =>
        setPreference(state, { sessionID: "session-a", revision, key: "previewReplies", value: false }, {}),
    );
    assert.equal(saved, true);
    assert.equal(mem.calls.sets, 1);

    const persisted = mem.data.get(keyFor(scope)) as State;
    assert.deepEqual(persisted.preferences, { version: 1, previewReplies: false });
    assert.equal(persisted.enrollment, undefined);
    assert.deepEqual(persisted.settings, legacy.settings);
    assert.deepEqual(persisted.items, legacy.items);
    assert.deepEqual(persisted.pending, legacy.pending);
    assert.deepEqual(persisted.since, legacy.since);
    assert.deepEqual(persisted.versions, legacy.versions);
    assert.equal(persisted.gap, legacy.gap);
    assert.equal(persisted.sequence, legacy.sequence);

    const reopened = createStore(mem.storage, scope);
    const effective = await reopened.read((state) => preferences(state, { previewReplies: true }));
    assert.equal(effective.previewReplies, false);
    assert.equal(effective.sources.previewReplies, "ui");
});

test("legacy preferences and enrollment without preview fields are preserved and default enabled", async () => {
    const legacy: State = {
        ...sampleState(),
        preferences: { version: 4, defaultFilter: "unread", snoozeMinutes: 15 },
        enrollment: { version: 2, included: ["ses_included"], excluded: ["ses_excluded"], autoSince: 123 },
    };
    const mem = memoryStorage(undefined, { clone: true });
    mem.data.set(keyFor(scope), structuredClone(legacy));
    const store = createStore(mem.storage, scope);

    const loaded = await store.read((state) => ({
        state: structuredClone(state),
        prefs: preferences(state, {}),
    }));
    assert.deepEqual(loaded.state, legacy);
    assert.equal(loaded.prefs.previewReplies, true);
    assert.equal(loaded.prefs.sources.previewReplies, "default");
    assert.equal(loaded.prefs.defaultFilter, "unread");
    assert.equal(loaded.prefs.sources.defaultFilter, "ui");
    assert.equal(loaded.prefs.snoozeMinutes, 15);
    assert.equal(mem.calls.sets, 0);

    const changed = await store.update((state) =>
        setPreference(
            state,
            { sessionID: "session-a", revision: loaded.prefs.revision, key: "previewReplies", value: false },
            {},
        ),
    );
    assert.equal(changed, true);
    const persisted = mem.data.get(keyFor(scope)) as State;
    assert.deepEqual(persisted.preferences, {
        version: 5,
        defaultFilter: "unread",
        snoozeMinutes: 15,
        previewReplies: false,
    });
    assert.deepEqual(persisted.enrollment, legacy.enrollment);
    assert.deepEqual(persisted.settings, legacy.settings);
    assert.deepEqual(persisted.items, legacy.items);
});

test("concurrent async updates from one store do not lose increments", async () => {
    const mem = memoryStorage(undefined, { clone: true });
    const store = createStore(mem.storage, scope);

    const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
            store.update(async (state) => {
                const current = state.sequence;
                await Promise.resolve();
                state.sequence = current + 1;
                state.settings.sessions.push(`session-${index}`);
                return state.sequence;
            }),
        ),
    );
    assert.deepEqual(results, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const saved = await store.read((state) => state);
    assert.equal(saved.sequence, 12);
    assert.equal(saved.settings.sessions.length, 12);
    assert.equal(new Set(saved.settings.sessions).size, 12);
});
