import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { change as applyChange, eventKey, put, remove, rows } from "../src/lib/attention.ts";
import { createStore } from "../src/lib/store.ts";
import type { Change, Entry, Grant, Settings, State, Store } from "../src/lib/types.ts";

const NOW = 100;

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

type Storage = Parameters<typeof createStore>[0];

function memory(backing: Map<string, string>): Storage {
    return {
        async get(key) {
            await Promise.resolve();
            const raw = backing.get(key);
            return raw === undefined ? undefined : JSON.parse(raw);
        },
        async set(key, value) {
            await Promise.resolve();
            backing.set(key, JSON.stringify(value));
        },
    };
}

type App = {
    backing: Map<string, string>;
    storage: Storage;
    store: Store;
    previous: Store;
};

async function open(): Promise<App> {
    const backing = new Map<string, string>();
    const storage = memory(backing);
    const store = createStore(storage, "inbox-revocation");
    await store.update((state) => {
        state.settings = {
            sessions: ["ses_a", "ses_b"],
            grants: [
                { source: "ses_a", event: "h1", work: "shared" },
                { source: "ses_b", event: "h2", work: "shared" },
            ],
        };
    });
    return { backing, storage, store, previous: createStore(storage, "inbox-revocation") };
}

const entries = {
    a1: {
        source: "ses_a",
        event: "reply:m_a1",
        version: 1,
        at: 10,
        kind: "reply",
        message: "m_a1",
        text: "PRIVATE_A_REPLY_7c1",
    },
    a2: {
        source: "ses_a",
        event: "reply:m_a2",
        version: 1,
        at: 15,
        kind: "reply",
        message: "m_a2",
        text: "PRIVATE_A_SECOND_7c2",
        work: "shared",
    },
    h1: {
        source: "ses_a",
        event: "highlight:h1",
        version: 1,
        at: 20,
        kind: "highlight",
        message: "m_a1",
        text: "PRIVATE_A_HIGHLIGHT_7c3",
        work: "shared",
    },
    b1: {
        source: "ses_b",
        event: "reply:m_b1",
        version: 1,
        at: 12,
        kind: "reply",
        message: "m_b1",
        text: "PRIVATE_B_REPLY_7c4",
        work: "shared",
    },
    h2: {
        source: "ses_b",
        event: "highlight:h2",
        version: 1,
        at: 22,
        kind: "highlight",
        message: "m_b1",
        text: "PRIVATE_B_HIGHLIGHT_7c5",
        work: "shared",
    },
} satisfies Record<string, Entry>;

function authorized(settings: Settings, entry: Entry): boolean {
    if (entry.kind === "highlight") {
        return settings.grants.some(
            (grant) =>
                grant.source === entry.source &&
                (!grant.event || `highlight:${grant.event}` === entry.event) &&
                (!grant.work || grant.work === entry.work),
        );
    }
    return settings.sessions.includes(entry.source);
}

function revoke(state: State, source: string): boolean {
    const previous = state.settings;
    const next: Settings = {
        sessions: previous.sessions.filter((id) => id !== source),
        grants: previous.grants.filter((grant) => grant.source !== source),
    };
    if (previous.coordinator !== undefined && previous.coordinator !== source) next.coordinator = previous.coordinator;
    const revoked = (entry: Entry) => {
        if (entry.kind === "highlight") return !authorized(next, entry);
        return !next.sessions.includes(entry.source);
    };
    const changed = remove(state, revoked);
    state.pending = state.pending.filter((entry) => !revoked(entry));
    state.settings = next;
    return changed;
}

function withdrawGrants(state: State): boolean {
    state.settings = { ...state.settings, grants: [] };
    return remove(state, (entry) => entry.kind === "highlight");
}

function entriesOf(state: State): Entry[] {
    return state.items.flatMap((item) => item.entries);
}

type Action =
    | { op: "put"; entry: Entry }
    | { op: "change"; change: Change; now: number }
    | { op: "retract"; entry: Entry }
    | { op: "revoke"; source: "ses_a" | "ses_b" }
    | { op: "withdraw-grants" }
    | { op: "restart" };

type Snapshot = { state: State; backing: string[] };

const inbox = host<App, Action, boolean | null, Snapshot>({
    open,
    async act(app, action) {
        if (action.op === "restart") {
            app.previous = app.store;
            app.store = createStore(app.storage, "inbox-revocation");
            return null;
        }
        if (action.op === "put") {
            return app.store.update((state) =>
                authorized(state.settings, action.entry) ? put(state, action.entry) : false,
            );
        }
        if (action.op === "change") return app.store.update((state) => applyChange(state, action.change, action.now));
        if (action.op === "retract") {
            return app.store.update((state) =>
                remove(
                    state,
                    (entry) =>
                        entry.source === action.entry.source &&
                        entry.event === action.entry.event &&
                        entry.kind === action.entry.kind,
                ),
            );
        }
        if (action.op === "revoke") return app.store.update((state) => revoke(state, action.source));
        return app.store.update((state) => withdrawGrants(state));
    },
    async observe(app) {
        return {
            state: await app.store.read((state) => structuredClone(state)),
            backing: [...app.backing.values()],
        };
    },
});

type StepRecord = { action: Action; before: State };
type StepResult = { action: Action; reply: boolean | null };

type ModelState = {
    records: Record<string, StepRecord[]>;
    results: Record<string, StepResult[]>;
    acceptedPuts: string[];
};

export default test<Action, ModelState, { inbox: typeof inbox }>({
    id: "inbox-revocation-replay",
    hosts: { inbox },
    maxSteps: 12,
    concurrency: 2,
    state: () => ({ records: {}, results: {}, acceptedPuts: [] }),
    choices(w): Choice<Action>[] {
        const state = w.snapshots.inbox.state;
        const actions: Choice<Action>[] = [];
        for (const entry of Object.values(entries)) {
            const key = eventKey(entry.source, entry.event);
            if (authorized(state.settings, entry) || state.versions[key] !== undefined) {
                actions.push(choice<Action>({ op: "put", entry }, state.versions[key] !== undefined ? 2 : 1));
            }
        }
        if (entriesOf(state).some((entry) => entry.source === entries.h1.source && entry.event === entries.h1.event)) {
            actions.push(choice<Action>({ op: "retract", entry: entries.h1 }, 2));
        }
        if (state.settings.grants.length > 0) {
            actions.push(choice<Action>({ op: "withdraw-grants" }, 2));
        }
        for (const source of ["ses_a", "ses_b"] as const) {
            if (
                state.settings.sessions.includes(source) ||
                state.settings.grants.some((grant) => grant.source === source)
            ) {
                actions.push(choice<Action>({ op: "revoke", source }, 2));
            }
        }
        for (const item of state.items) {
            const revision = item.revision;
            if (item.read < revision) {
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision, op: "read" }, now: NOW }, 2),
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
        }
        actions.push(choice<Action>({ op: "restart" }, 1));
        return actions;
    },
    act(w, action) {
        const step = String(w.step);
        const before = clone(w.snapshots.inbox.state);
        (w.state.records[step] ??= []).push({ action, before });
        w.hosts.inbox.send(action);
    },
    reply(w, sent, reply) {
        const step = String(sent.step);
        (w.state.results[step] ??= []).push({ action: sent.action, reply: reply as boolean | null });
        if (sent.action.op === "put" && reply === true) {
            const key = `${sent.action.entry.source}\u0000${sent.action.entry.event}\u0000${sent.action.entry.version}`;
            assert(!w.state.acceptedPuts.includes(key), "replayed-event-not-readmitted", key);
            w.state.acceptedPuts.push(key);
        }
    },
    check(w) {
        const { state, backing } = w.snapshots.inbox;
        const serialized = JSON.stringify(state);
        const stored = backing.map((raw) => JSON.stringify(JSON.parse(raw)));
        const live = entriesOf(state);
        const liveKeys = new Set(live.map((entry) => eventKey(entry.source, entry.event)));

        // Every persisted state is what a restarted Store reads back.
        expect(backing.length, "one-owner-document").toEqual(1);
        expect(JSON.parse(backing[0]), "persisted-state-matches-store").toEqual(state);

        const itemIds = new Set<string>();
        for (const item of state.items) {
            expect(itemIds.has(item.id), "item-ids-unique").toEqual(false);
            itemIds.add(item.id);
            expect(item.entries.length > 0, "items-have-entries").toEqual(true);
            expect(item.read >= 0 && item.read <= item.revision, "read-within-revision").toEqual(true);
            for (const entry of item.entries) {
                if (entry.kind === "reply") {
                    expect(state.settings.sessions.includes(entry.source), "only-enabled-replies-remain").toEqual(true);
                } else if (entry.kind === "highlight") {
                    expect(authorized(state.settings, entry), "only-granted-highlights-remain").toEqual(true);
                }
                assert(state.versions[eventKey(entry.source, entry.event)] > 0, "live-entry-version-positive");
            }
        }

        // Revoked and retracted content is gone from the document, persisted
        // storage, and rows; its tombstone survives restart so replay adds nothing.
        for (const entry of Object.values(entries)) {
            const key = eventKey(entry.source, entry.event);
            if (liveKeys.has(key) || state.versions[key] === undefined) continue;
            expect(state.versions[key] < 0, "removed-entry-has-tombstone").toEqual(true);
            expect(serialized.includes(entry.text!), `revoked-text-purged-${entry.event}`).toEqual(false);
            expect(
                stored.some((raw) => raw.includes(entry.text!)),
                `revoked-text-not-persisted-${entry.event}`,
            ).toEqual(false);
            expect(
                live.some(
                    (candidate) =>
                        candidate.kind === entry.kind &&
                        candidate.source === entry.source &&
                        candidate.event === entry.event,
                ),
                `revoked-entry-not-readmitted-${entry.event}`,
            ).toEqual(false);
        }
        for (const row of rows(state, "all", NOW)) {
            expect("text" in row, "rows-never-project-text").toEqual(false);
            expect(liveKeys.size > 0 || state.items.length === 0, "rows-have-no-orphans").toEqual(true);
        }

        const records = w.state.records[String(w.step)] ?? [];
        const results = w.state.results[String(w.step)] ?? [];

        // A cached receipt for an older revision may acknowledge only that
        // revision after a revocation bumped the surviving item.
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
            expect(before, "restart-preserves-state").toEqual(state);
            return;
        }
        if (action.op === "put") {
            if (result === false) {
                expect(before, "rejected-replay-changes-nothing").toEqual(state);
                return;
            }
            const key = eventKey(action.entry.source, action.entry.event);
            expect(state.versions[key], "accepted-put-version").toEqual(action.entry.version);
            const item = state.items.find((candidate) =>
                candidate.entries.some((entry) => eventKey(entry.source, entry.event) === key),
            );
            assert(item !== undefined, "accepted-put-has-item");
            expect(item!.read < item!.revision, "accepted-put-unread").toEqual(true);
            return;
        }
        if (action.op === "change") {
            if (result === false) {
                expect(before, "rejected-change-changes-nothing").toEqual(state);
                return;
            }
            const change = action.change;
            const beforeItem = before.items.find((item) => item.id === change.id);
            const afterItem = state.items.find((item) => item.id === change.id);
            assert(beforeItem !== undefined && afterItem !== undefined, "accepted-change-keeps-item");
            if (change.op === "read") {
                expect(afterItem!.read, "read-acks-displayed-revision").toEqual(change.revision);
                expect(afterItem!.revision, "read-keeps-revision").toEqual(beforeItem!.revision);
                expect(afterItem!.saved, "read-keeps-saved").toEqual(beforeItem!.saved);
                expect(beforeItem!.entries, "read-keeps-entries").toEqual(afterItem!.entries);
            } else if (change.op === "save" || change.op === "unsave") {
                expect(afterItem!.saved, "save-toggle").toEqual(change.op === "save");
                expect(afterItem!.read, "save-keeps-read").toEqual(beforeItem!.read);
                expect(afterItem!.revision, "save-keeps-revision").toEqual(beforeItem!.revision);
                expect(beforeItem!.entries, "save-keeps-entries").toEqual(afterItem!.entries);
            }
            return;
        }
        if (action.op === "retract") {
            expect(result, "present-retraction-removes").toEqual(true);
            const key = eventKey(action.entry.source, action.entry.event);
            expect(liveKeys.has(key), "retracted-entry-removed").toEqual(false);
            expect(state.versions[key] < 0, "retracted-entry-tombstoned").toEqual(true);
            const beforeItem = before.items.find((item) =>
                item.entries.some((entry) => eventKey(entry.source, entry.event) === key),
            );
            assert(beforeItem !== undefined, "retracted-entry-had-item");
            const afterItem = state.items.find((item) => item.id === beforeItem.id);
            if (beforeItem.entries.length === 1) {
                expect(afterItem, "empty-item-removed").toEqual(undefined);
            } else {
                assert(afterItem !== undefined, "grouped-item-retained");
                expect(afterItem!.entries.length, "only-retracted-entry-removed").toEqual(
                    beforeItem.entries.length - 1,
                );
                expect(afterItem!.revision, "partial-removal-bumps-revision").toEqual(beforeItem.revision + 1);
                expect(afterItem!.read, "partial-removal-keeps-read").toEqual(beforeItem.read);
                expect(afterItem!.saved, "partial-removal-keeps-saved").toEqual(beforeItem.saved);
            }
            let cursor = 0;
            for (const row of rows(state, "all", NOW)) {
                if (row.id === beforeItem.id) cursor++;
            }
            expect(cursor <= 1, "partial-removal-one-row").toEqual(true);
            return;
        }
        if (action.op === "revoke") {
            expect(state.settings.sessions.includes(action.source), "revoked-source-unsubscribed").toEqual(false);
            expect(
                state.settings.grants.some((grant: Grant) => grant.source === action.source),
                "revoked-source-ungranted",
            ).toEqual(false);
            expect(
                live.some((entry) => entry.source === action.source),
                "revoked-source-entries-removed",
            ).toEqual(false);
            return;
        }
        expect(state.settings.grants.length, "withdrawn-grants-empty").toEqual(0);
        expect(
            live.some((entry) => entry.kind === "highlight"),
            "withdrawn-highlights-removed",
        ).toEqual(false);
    },
});
