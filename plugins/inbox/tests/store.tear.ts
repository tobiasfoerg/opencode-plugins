import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { eventKey, put } from "../src/lib/attention.ts";
import { createStore } from "../src/lib/store.ts";
import type { Entry, State, Store } from "../src/lib/types.ts";

type Storage = Parameters<typeof createStore>[0];
type ScopeName = "a" | "b";
type Handle = "first" | "second" | "other";

// A JSON round-tripping storage with asynchronous reads and writes. Yielding
// between read and write makes an unserialized read-modify-write lose updates.
function memory(backing = new Map<string, string>()): { storage: Storage; backing: Map<string, string> } {
    const storage: Storage = {
        async get(key) {
            await Promise.resolve();
            await Promise.resolve();
            const raw = backing.get(key);
            return raw === undefined ? undefined : JSON.parse(raw);
        },
        async set(key, value) {
            await Promise.resolve();
            const raw = JSON.stringify(value);
            await Promise.resolve();
            backing.set(key, raw);
        },
    };
    return { storage, backing };
}

type App = {
    backing: Map<string, string>;
    storage: Storage;
    stores: Record<Handle, Store>;
};

function open(): App {
    const { storage, backing } = memory();
    return {
        backing,
        storage,
        stores: {
            first: createStore(storage, "scope-a"),
            second: createStore(storage, "scope-a"),
            other: createStore(storage, "scope-b"),
        },
    };
}

type Action = { op: "put"; handle: Handle; scope: ScopeName; key: string; version: number } | { op: "restart" };

type Snapshot = {
    state: State;
    other: State;
    backing: string[];
};

const appHost = host<App, Action, boolean | null, Snapshot>({
    open,
    async act(app, action) {
        if (action.op === "restart") {
            // A fresh process has fresh Store objects over the same storage.
            app.stores = {
                first: createStore(app.storage, "scope-a"),
                second: createStore(app.storage, "scope-a"),
                other: createStore(app.storage, "scope-b"),
            };
            return null;
        }
        const entry: Entry = {
            source: action.scope === "a" ? "ses_a" : "ses_b",
            event: `reply:${action.key}`,
            version: action.version,
            at: action.version * 10,
            kind: "reply",
            message: action.key,
            text: `${action.scope}:${action.key}:v${action.version}`,
        };
        const store = action.handle === "other" ? app.stores.other : app.stores[action.handle];
        return store.update((state) => put(state, entry));
    },
    async observe(app) {
        const state = await app.stores.first.read((value) => structuredClone(value));
        const other = await app.stores.other.read((value) => structuredClone(value));
        return { state, other, backing: [...app.backing.values()] };
    },
});

type Sent = Record<string, Record<string, number>>;

function record(recorded: Sent, scope: ScopeName, key: string, version: number) {
    const byKey = (recorded[scope] ??= {});
    byKey[key] = Math.max(byKey[key] ?? 0, version);
}

type Model = { sent: Sent; accepted: string[] };

export default test<Action, Model, { app: typeof appHost }>({
    id: "inbox-store-concurrency",
    hosts: { app: appHost },
    maxSteps: 12,
    concurrency: 2,
    state: () => ({ sent: {}, accepted: [] }),
    choices(): Choice<Action>[] {
        const actions: Choice<Action>[] = [];
        for (const handle of ["first", "second"] as const) {
            for (const key of ["a", "b"]) {
                for (const version of [1, 2]) {
                    actions.push(choice<Action>({ op: "put", handle, scope: "a", key, version }));
                }
            }
        }
        for (const key of ["x", "y"]) {
            actions.push(choice<Action>({ op: "put", handle: "other", scope: "b", key, version: 1 }));
        }
        actions.push(choice<Action>({ op: "restart" }, 1));
        return actions;
    },
    act(w, action) {
        if (action.op === "put") record(w.state.sent, action.scope, action.key, action.version);
        w.hosts.app.send(action);
    },
    reply(w, sent, reply) {
        const action = sent.action;
        if (action.op !== "put") return;
        if (typeof reply !== "boolean") throw new Error("put did not return a boolean");
        if (!reply) return;
        const key = `${action.scope}:${action.key}:${action.version}`;
        assert(!w.state.accepted.includes(key), "no-duplicate-acceptance", `accepted ${key} twice`);
        w.state.accepted.push(key);
    },
    check(w) {
        const { state, other, backing } = w.snapshots.app;
        const aEntries = state.items.flatMap((item) => item.entries);
        const bEntries = other.items.flatMap((item) => item.entries);

        // Every accepted event survives concurrent writes from both store
        // instances, and retries/older versions never create a second item.
        const expectedA = Object.keys(w.state.sent.a ?? {});
        const expectedB = Object.keys(w.state.sent.b ?? {});
        expect(state.items.length, "all-scope-a-items-persisted").toEqual(expectedA.length);
        expect(other.items.length, "all-scope-b-items-persisted").toEqual(expectedB.length);
        expect(
            aEntries.every((entry) => entry.source === "ses_a"),
            "scope-a-isolated",
        ).toEqual(true);
        expect(
            bEntries.every((entry) => entry.source === "ses_b"),
            "scope-b-isolated",
        ).toEqual(true);
        expect(new Set(state.items.map((item) => item.id)).size, "scope-a-item-ids-unique").toEqual(state.items.length);
        expect(new Set(other.items.map((item) => item.id)).size, "scope-b-item-ids-unique").toEqual(other.items.length);

        for (const key of expectedA) {
            const version = w.state.sent.a![key];
            expect(state.versions[eventKey("ses_a", `reply:${key}`)], `scope-a-version-${key}`).toEqual(version);
            const matching = aEntries.filter((entry) => entry.event === `reply:${key}`);
            expect(matching.length, `scope-a-once-${key}`).toEqual(1);
            expect(matching[0]?.version, `scope-a-entry-version-${key}`).toEqual(version);
        }
        for (const key of expectedB) {
            const version = w.state.sent.b![key];
            expect(other.versions[eventKey("ses_b", `reply:${key}`)], `scope-b-version-${key}`).toEqual(version);
            const matching = bEntries.filter((entry) => entry.event === `reply:${key}`);
            expect(matching.length, `scope-b-once-${key}`).toEqual(1);
        }

        // The committed document in storage is exactly what a fresh read sees.
        const stored = backing.map((raw) => JSON.parse(raw) as State);
        const matches = (candidate: State, wanted: State) => JSON.stringify(candidate) === JSON.stringify(wanted);
        if (aEntries.length > 0 || Object.keys(state.versions).length > 0) {
            expect(
                stored.some((value) => matches(value, state)),
                "scope-a-committed-to-storage",
            ).toEqual(true);
        }
        if (bEntries.length > 0 || Object.keys(other.versions).length > 0) {
            expect(
                stored.some((value) => matches(value, other)),
                "scope-b-committed-to-storage",
            ).toEqual(true);
        }
    },
});
