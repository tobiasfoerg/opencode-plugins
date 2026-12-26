import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { change as applyChange, eventKey, put, rows } from "../src/lib/attention.ts";
import { createStore, emptyState } from "../src/lib/store.ts";
import type { Change, Entry, State, Store } from "../src/lib/types.ts";

const NOW = 100;

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

type Storage = Parameters<typeof createStore>[0];

function memory(backing: Map<string, string>): Storage {
    return {
        async get(key) {
            await Promise.resolve();
            await Promise.resolve();
            const raw = backing.get(key);
            return raw === undefined ? undefined : JSON.parse(raw);
        },
        async set(key, value) {
            await Promise.resolve();
            backing.set(key, JSON.stringify(value));
            await Promise.resolve();
        },
    };
}

type App = {
    main: Map<string, string>;
    other: Map<string, string>;
    storage: Storage;
    otherStorage: Storage;
    current: Store;
    previous: Store;
    otherStore: Store;
};

function open(): App {
    const main = new Map<string, string>();
    const other = new Map<string, string>();
    const storage = memory(main);
    const otherStorage = memory(other);
    return {
        main,
        other,
        storage,
        otherStorage,
        current: createStore(storage, "restart-scope"),
        previous: createStore(storage, "restart-scope"),
        otherStore: createStore(otherStorage, "restart-scope"),
    };
}

const entries = {
    a1: {
        source: "ses_a",
        event: "reply:m_a",
        version: 1,
        at: 10,
        kind: "reply",
        message: "m_a",
        text: "RESTART_PRIVATE_A_V1",
    },
    a2: {
        source: "ses_a",
        event: "reply:m_a",
        version: 2,
        at: 20,
        kind: "reply",
        message: "m_a",
        text: "RESTART_PRIVATE_A_V2",
    },
    b1: {
        source: "ses_b",
        event: "reply:m_b",
        version: 1,
        at: 15,
        kind: "reply",
        message: "m_b",
        text: "RESTART_PRIVATE_B",
    },
    other: {
        source: "ses_other",
        event: "reply:m_o",
        version: 1,
        at: 12,
        kind: "reply",
        message: "m_o",
        text: "RESTART_OTHER_STORAGE",
    },
} satisfies Record<string, Entry>;

const pendingEntry: Entry = {
    source: "ses_b",
    event: "highlight:h_pending",
    version: 1,
    at: 50,
    kind: "highlight",
    message: "m_pending",
    text: "RESTART_PENDING_HANDOFF",
    work: "w_pending",
};

type Action =
    | { op: "put"; entry: Entry }
    | { op: "change"; change: Change; now: number }
    | { op: "meta" }
    | { op: "restart" }
    | { op: "fail" }
    | { op: "other-put" };

type Snapshot = {
    state: State;
    other: State;
    old: State;
    backing: string[];
    otherBacking: string[];
};

const inbox = host<App, Action, boolean | string | null, Snapshot>({
    open,
    async act(app, action) {
        if (action.op === "restart") {
            app.previous = app.current;
            app.current = createStore(app.storage, "restart-scope");
            return null;
        }
        if (action.op === "put") return app.current.update((state) => put(state, action.entry));
        if (action.op === "change") {
            return app.current.update((state) => applyChange(state, action.change, action.now));
        }
        if (action.op === "meta") {
            return app.current.update((state) => {
                state.settings = {
                    sessions: ["ses_a", "ses_b"],
                    grants: [{ source: "ses_b", event: "h_pending", work: "w_pending" }],
                };
                state.since = { ses_a: 42.5, ses_b: 0 };
                state.pending = [pendingEntry];
                state.gap = true;
                state.sequence = Math.max(state.sequence, 7);
                return true;
            });
        }
        if (action.op === "fail") {
            try {
                await app.current.update((state) => {
                    state.gap = !state.gap;
                    state.settings.sessions.push("ses_injected");
                    state.sequence += 1;
                    throw new Error("injected-failure");
                });
                return "resolved";
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
            }
        }
        return app.otherStore.update((state) => put(state, entries.other));
    },
    async observe(app) {
        return {
            state: await app.current.read((state) => structuredClone(state)),
            other: await app.otherStore.read((state) => structuredClone(state)),
            old: await app.previous.read((state) => structuredClone(state)),
            backing: [...app.main.values()],
            otherBacking: [...app.other.values()],
        };
    },
});

type StepRecord = { action: Action; before: State };
type StepResult = { action: Action; reply: boolean | string | null };

type ModelState = {
    records: Record<string, StepRecord[]>;
    results: Record<string, StepResult[]>;
    sent: Record<string, number>;
    otherSent: boolean;
    acceptedPuts: string[];
};

export default test<Action, ModelState, { inbox: typeof inbox }>({
    id: "inbox-restart-stale-state",
    hosts: { inbox },
    maxSteps: 12,
    concurrency: 2,
    state: () => ({ records: {}, results: {}, sent: {}, otherSent: false, acceptedPuts: [] }),
    choices(w): Choice<Action>[] {
        const state = w.snapshots.inbox.state;
        const actions: Choice<Action>[] = [];
        for (const entry of Object.values(entries)) {
            if (entry === entries.other) continue;
            actions.push(choice<Action>({ op: "put", entry }, 2));
        }
        actions.push(choice<Action>({ op: "meta" }, 2));
        actions.push(choice<Action>({ op: "restart" }, 2));
        actions.push(choice<Action>({ op: "fail" }, 1));
        actions.push(choice<Action>({ op: "other-put" }, 1));
        for (const item of state.items) {
            const revision = item.revision;
            if (item.read < revision) {
                const ack = Math.min(revision, item.read + 1);
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision: ack, op: "read" }, now: NOW }, 2),
                );
            }
            if (revision > 1) {
                actions.push(
                    choice<Action>({
                        op: "change",
                        change: { id: item.id, revision: revision - 1, op: "read" },
                        now: NOW,
                    }),
                );
                actions.push(
                    choice<Action>({
                        op: "change",
                        change: { id: item.id, revision: revision - 1, op: "save" },
                        now: NOW,
                    }),
                );
            }
            actions.push(
                choice<Action>({
                    op: "change",
                    change: { id: item.id, revision, op: item.saved ? "unsave" : "save" },
                    now: NOW,
                }),
            );
            actions.push(
                choice<Action>({
                    op: "change",
                    change: { id: item.id, revision, op: item.archived ? "restore" : "archive" },
                    now: NOW,
                }),
            );
        }
        return actions;
    },
    act(w, action) {
        const step = String(w.step);
        const before = clone(w.snapshots.inbox.state);
        (w.state.records[step] ??= []).push({ action, before });
        if (action.op === "put") {
            const key = eventKey(action.entry.source, action.entry.event);
            w.state.sent[key] = Math.max(w.state.sent[key] ?? 0, action.entry.version);
        }
        if (action.op === "other-put") w.state.otherSent = true;
        w.hosts.inbox.send(action);
    },
    reply(w, sent, reply) {
        const step = String(sent.step);
        (w.state.results[step] ??= []).push({ action: sent.action, reply: reply as boolean | string | null });
        if (sent.action.op === "put" && reply === true) {
            const key = `${sent.action.entry.source}\u0000${sent.action.entry.event}\u0000${sent.action.entry.version}`;
            assert(!w.state.acceptedPuts.includes(key), "put-accepted-once", key);
            w.state.acceptedPuts.push(key);
        }
        if (sent.action.op === "fail") {
            assert(reply === "injected-failure", "failed-update-reports-error", String(reply));
        }
    },
    check(w) {
        const { state, other, old, backing, otherBacking } = w.snapshots.inbox;

        // A handle opened before a simulated restart never serves a cached
        // document: it reads the same committed state as the fresh handle.
        expect(old, "pre-restart-handle-reads-committed").toEqual(state);

        // Failed updates never commit half-mutated documents or wedge the store.
        const parsedMain = backing.map((raw) => JSON.parse(raw) as State);
        const mainEmpty = JSON.stringify(state) === JSON.stringify(emptyState());
        if (!mainEmpty) {
            expect(
                parsedMain.some((candidate) => JSON.stringify(candidate) === JSON.stringify(state)),
                "main-state-committed",
            ).toEqual(true);
        }

        const messages = new Set<string>();
        const liveKeys = new Set<string>();
        for (const item of state.items) {
            expect(item.entries.length > 0, "items-have-entries").toEqual(true);
            expect(item.read >= 0 && item.read <= item.revision, "read-within-revision").toEqual(true);
            for (const entry of item.entries) {
                const key = eventKey(entry.source, entry.event);
                expect(liveKeys.has(key), "event-single-item").toEqual(false);
                liveKeys.add(key);
                expect(state.versions[key], "live-version-matches-entry").toEqual(entry.version);
                if (entry.message !== undefined) {
                    expect(
                        item.entries.every((otherEntry) => otherEntry.message === entry.message),
                        "entries-share-message",
                    ).toEqual(true);
                    messages.add(entry.message);
                }
            }
        }
        for (const [key, version] of Object.entries(w.state.sent)) {
            expect(state.versions[key], "latest-version-persisted").toEqual(version);
        }
        const expectedMessages = new Set<string>();
        for (const key of Object.keys(w.state.sent)) {
            const [source, event] = JSON.parse(key) as [string, string];
            const known = Object.values(entries).find((entry) => entry.source === source && entry.event === event);
            if (known?.message !== undefined) expectedMessages.add(known.message);
        }
        expect(messages.size, "all-sent-items-restored").toEqual(expectedMessages.size);
        expect(rows(state, "all", NOW).length, "all-rows-restored").toEqual(state.items.length);

        const otherKey = eventKey(entries.other.source, entries.other.event);
        if (w.state.otherSent) {
            expect(other.items.length, "other-storage-items").toEqual(1);
            expect(other.versions[otherKey], "other-storage-version").toEqual(1);
            expect(otherBacking.length, "other-storage-persisted").toEqual(1);
            expect(
                [...backing, ...otherBacking].some(
                    (raw) => raw.includes("RESTART_OTHER_STORAGE") && backing.includes(raw),
                ),
                "other-storage-does-not-leak-main",
            ).toEqual(false);
            expect(
                [...backing, ...otherBacking].some(
                    (raw) => raw.includes("RESTART_PRIVATE_A") && otherBacking.includes(raw),
                ),
                "main-does-not-leak-other",
            ).toEqual(false);
        } else {
            expect(other, "other-storage-starts-empty").toEqual(emptyState());
            expect(otherBacking.length, "other-storage-untouched").toEqual(0);
        }

        const records = w.state.records[String(w.step)] ?? [];
        const results = w.state.results[String(w.step)] ?? [];

        for (const record of records) {
            if (record.action.op !== "change" || record.action.change.op !== "read") continue;
            const change = record.action.change;
            const beforeItem = record.before.items.find((item) => item.id === change.id);
            if (!beforeItem || change.revision >= beforeItem.revision) continue;
            const index = records.indexOf(record);
            const result = results[index];
            if (!result || result.reply !== true) continue;
            const afterItem = state.items.find((item) => item.id === change.id);
            assert(afterItem !== undefined, "stale-receipt-item-survives");
            assert(
                afterItem!.read <= change.revision && afterItem!.read < afterItem!.revision,
                "stale-receipt-leaves-newer-revision-unread",
                `read ${afterItem!.read} of revision ${afterItem!.revision} after acking ${change.revision}`,
            );
        }

        if (records.length !== 1 || results.length !== 1) return;
        const { action, before } = records[0];
        const result = results[0].reply;

        if (action.op === "restart") {
            expect(before, "restart-keeps-committed-state").toEqual(state);
            return;
        }
        if (action.op === "fail") {
            expect(result, "failed-update-result").toEqual("injected-failure");
            expect(before, "failed-update-does-not-commit").toEqual(state);
            return;
        }
        if (action.op === "meta") {
            expect(state.settings, "meta-settings-persisted").toEqual({
                sessions: ["ses_a", "ses_b"],
                grants: [{ source: "ses_b", event: "h_pending", work: "w_pending" }],
            });
            expect(state.since, "meta-since-persisted").toEqual({ ses_a: 42.5, ses_b: 0 });
            expect(state.pending, "meta-pending-persisted").toEqual([pendingEntry]);
            expect(state.gap, "meta-gap-persisted").toEqual(true);
            expect(state.sequence, "meta-sequence-persisted").toEqual(Math.max(before.sequence, 7));
            expect(before.items, "meta-keeps-items").toEqual(state.items);
            expect(state.versions, "meta-keeps-versions").toEqual(before.versions);
            return;
        }
        if (action.op === "other-put") {
            expect(before, "other-put-leaves-main-untouched").toEqual(state);
            return;
        }
        if (action.op === "put") {
            if (result === false) {
                expect(before, "rejected-put-changes-nothing").toEqual(state);
                return;
            }
            const key = eventKey(action.entry.source, action.entry.event);
            expect(state.versions[key], "accepted-put-version").toEqual(action.entry.version);
            const item = state.items.find((candidate) =>
                candidate.entries.some((entry) => eventKey(entry.source, entry.event) === key),
            );
            assert(item !== undefined, "accepted-put-has-item");
            const beforeItem = before.items.find((candidate) => candidate.id === item!.id);
            if (beforeItem) {
                expect(item!.revision, "update-increments-revision").toEqual(beforeItem.revision + 1);
                expect(item!.read, "update-preserves-read").toEqual(beforeItem.read);
                expect(item!.saved, "update-preserves-saved").toEqual(beforeItem.saved);
            } else {
                expect(item!.revision, "new-item-revision-one").toEqual(1);
                expect(item!.read, "new-item-unread").toEqual(0);
                expect(item!.saved, "new-item-unsaved").toEqual(false);
                expect(item!.archived, "new-item-unarchived").toEqual(false);
            }
            expect(item!.read < item!.revision, "accepted-put-unread").toEqual(true);
            return;
        }
        const change = action.change;
        const beforeItem = before.items.find((item) => item.id === change.id);
        if (result === false) {
            expect(before, "rejected-change-changes-nothing").toEqual(state);
            return;
        }
        assert(beforeItem !== undefined, "accepted-change-had-item");
        const afterItem = state.items.find((item) => item.id === change.id);
        assert(afterItem !== undefined, "accepted-change-keeps-item");
        if (change.op === "read") {
            expect(afterItem!.read, "read-acks-displayed-revision").toEqual(change.revision);
            expect(afterItem!.revision, "read-keeps-revision").toEqual(beforeItem!.revision);
            expect(afterItem!.saved, "read-keeps-saved").toEqual(beforeItem!.saved);
            expect(afterItem!.archived, "read-keeps-archived").toEqual(beforeItem!.archived);
            expect(beforeItem!.entries, "read-keeps-entries").toEqual(afterItem!.entries);
        } else if (change.op === "save" || change.op === "unsave") {
            expect(afterItem!.saved, "save-toggle").toEqual(change.op === "save");
            expect(afterItem!.read, "save-keeps-read").toEqual(beforeItem!.read);
            expect(afterItem!.revision, "save-keeps-revision").toEqual(beforeItem!.revision);
            expect(beforeItem!.entries, "save-keeps-entries").toEqual(afterItem!.entries);
        } else {
            expect(afterItem!.archived, "archive-toggle").toEqual(change.op === "archive");
            expect(afterItem!.read, "archive-keeps-read").toEqual(beforeItem!.read);
            expect(afterItem!.saved, "archive-keeps-saved").toEqual(beforeItem!.saved);
            expect(afterItem!.revision, "archive-keeps-revision").toEqual(beforeItem!.revision);
            expect(beforeItem!.entries, "archive-keeps-entries").toEqual(afterItem!.entries);
        }
    },
});
