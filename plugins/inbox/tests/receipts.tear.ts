import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { change as applyChange, eventKey, put, rows as projectRows } from "../src/lib/attention.ts";
import { createStore } from "../src/lib/store.ts";
import type { Change, Entry, Filter, Item, Row, State, Store } from "../src/lib/types.ts";

const NOW = 100;
const SNOOZE_UNTIL = 150;
const FILTERS: Filter[] = ["review", "unread", "actions", "saved", "archived", "snoozed", "all"];

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

type Storage = Parameters<typeof createStore>[0];

function memory(): Storage {
    const backing = new Map<string, string>();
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

type App = { store: Store };

function open(): App {
    return { store: createStore(memory(), "inbox-receipts") };
}

const entries = {
    a1: {
        source: "ses_a",
        event: "reply:m_a",
        version: 1,
        at: 10,
        kind: "reply",
        message: "m_a",
        text: "private reply A v1",
    },
    a2: {
        source: "ses_a",
        event: "reply:m_a",
        version: 2,
        at: 30,
        kind: "reply",
        message: "m_a",
        text: "private reply A v2",
    },
    h1: {
        source: "ses_a",
        event: "highlight:h_1",
        version: 1,
        at: 20,
        kind: "highlight",
        message: "m_a",
        work: "release",
        text: "private highlight about A",
    },
    b1: {
        source: "ses_a",
        event: "reply:m_b",
        version: 1,
        at: 15,
        kind: "reply",
        message: "m_b",
        text: "private reply B",
    },
    manual: {
        source: "ses_a",
        event: "followup:m_m",
        version: 1,
        at: 18,
        kind: "request",
        message: "m_m",
        action: { kind: "manual" as const },
        text: "manual follow-up",
    },
    real: {
        source: "ses_a",
        event: "permission:p_1",
        version: 1,
        at: 19,
        kind: "request",
        message: "m_p",
        action: { kind: "permission" as const, id: "p_1" },
        text: "real permission request",
    },
} satisfies Record<string, Entry>;

type Action =
    | { op: "put"; entry: Entry }
    | { op: "change"; change: Change; now: number }
    | { op: "rows"; filter: Filter; now: number };

type Snapshot = { state: State };

const inbox = host<App, Action, boolean | Row[], Snapshot>({
    open,
    async act(app, action) {
        if (action.op === "put") return app.store.update((state) => put(state, action.entry));
        if (action.op === "change") return app.store.update((state) => applyChange(state, action.change, action.now));
        return app.store.read((state) => projectRows(state, action.filter, action.now));
    },
    async observe(app) {
        return { state: await app.store.read((state) => structuredClone(state)) };
    },
});

type StepRecord = { action: Action; before: State };
type StepResult = { action: Action; reply: boolean | Row[] };

type ModelState = {
    records: Record<string, StepRecord[]>;
    results: Record<string, StepResult[]>;
    sent: Record<string, number>;
    acceptedPuts: string[];
};

function rowSection(row: Row): number {
    if (row.action !== undefined) return 0;
    if (row.kind === "highlight") return 1;
    return row.unread ? 2 : 3;
}

function matchesFilter(row: Row, filter: Filter, now: number): boolean {
    const snoozed = row.snooze > now;
    switch (filter) {
        case "all":
            return true;
        case "review":
            return !row.archived && !snoozed && (row.unread || row.action !== undefined);
        case "unread":
            return !row.archived && !snoozed && row.unread;
        case "actions":
            return !row.archived && !snoozed && row.action !== undefined;
        case "saved":
            return row.saved;
        case "archived":
            return row.archived;
        case "snoozed":
            return !row.archived && snoozed;
    }
}

function checkRows(result: Row[], filter: Filter, now: number) {
    assert(Array.isArray(result), "rows-is-array");
    const ids = new Set<string>();
    for (const row of result) {
        assert(!ids.has(row.id), "rows-unique-ids", `duplicate row ${row.id}`);
        ids.add(row.id);
        assert(!("text" in row), "rows-project-no-text", `row ${row.id} carries text`);
        assert(matchesFilter(row, filter, now), "rows-filter-membership", `${row.id} should not match ${filter}`);
    }
    for (let index = 1; index < result.length; index++) {
        const previous = result[index - 1];
        const current = result[index];
        const bySection = rowSection(previous) - rowSection(current);
        const ordered =
            bySection < 0 ||
            (bySection === 0 && (previous.at > current.at || (previous.at === current.at && previous.id < current.id)));
        assert(ordered, "rows-priority-and-order", `${previous.id} before ${current.id}`);
    }
}

export default test<Action, ModelState, { inbox: typeof inbox }>({
    id: "inbox-receipts-and-updates",
    hosts: { inbox },
    maxSteps: 10,
    concurrency: 2,
    state: () => ({ records: {}, results: {}, sent: {}, acceptedPuts: [] }),
    choices(w): Choice<Action>[] {
        const state = w.snapshots.inbox.state;
        const actions: Choice<Action>[] = [];
        for (const entry of Object.values(entries)) {
            actions.push(choice<Action>({ op: "put", entry }, entry === entries.a2 || entry === entries.h1 ? 2 : 1));
        }
        for (const item of state.items) {
            const revision = item.revision;
            if (item.read < revision) {
                const ack = Math.min(revision, item.read + 1);
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision: ack, op: "read" }, now: NOW }, 2),
                );
            } else {
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision, op: "unread" }, now: NOW }),
                );
            }
            if (revision >= 2) {
                actions.push(
                    choice<Action>({
                        op: "change",
                        change: { id: item.id, revision: revision - 1, op: "save" },
                        now: NOW,
                    }),
                );
            }
            if (item.read > 0 && item.read === revision) {
                actions.push(
                    choice<Action>({
                        op: "change",
                        change: { id: item.id, revision: item.read - 1, op: "read" },
                        now: NOW,
                    }),
                );
            }
            const save = item.saved ? "unsave" : "save";
            actions.push(choice<Action>({ op: "change", change: { id: item.id, revision, op: save }, now: NOW }));
            const archive = item.archived ? "restore" : "archive";
            actions.push(choice<Action>({ op: "change", change: { id: item.id, revision, op: archive }, now: NOW }, 1));
            if (item.snooze === 0) {
                actions.push(
                    choice<Action>({
                        op: "change",
                        change: { id: item.id, revision, op: "snooze", until: SNOOZE_UNTIL },
                        now: NOW,
                    }),
                );
            } else if (item.snooze > NOW) {
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision, op: "unsnooze" }, now: NOW }),
                );
            }
            if (item.entries.some((entry) => entry.action?.kind === "manual")) {
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision, op: "resolve" }, now: NOW }, 2),
                );
            }
            if (item.entries.some((entry) => entry.action?.kind === "permission")) {
                actions.push(
                    choice<Action>({ op: "change", change: { id: item.id, revision, op: "resolve" }, now: NOW }, 2),
                );
            }
        }
        for (const filter of FILTERS) {
            actions.push(choice<Action>({ op: "rows", filter, now: NOW }));
        }
        actions.push(choice<Action>({ op: "rows", filter: "review", now: NOW + 100 }, 1));
        actions.push(choice<Action>({ op: "rows", filter: "snoozed", now: NOW + 100 }, 1));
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
        w.hosts.inbox.send(action);
    },
    reply(w, sent, reply) {
        const action = sent.action;
        if (action.op === "rows") {
            assert(Array.isArray(reply), "rows-action-returns-rows");
            checkRows(reply as Row[], action.filter, action.now);
        } else {
            assert(typeof reply === "boolean", "mutation-action-returns-boolean");
            if (action.op === "put" && reply === true) {
                const key = `${action.entry.source}\u0000${action.entry.event}\u0000${action.entry.version}`;
                assert(!w.state.acceptedPuts.includes(key), "put-version-accepted-once", `accepted ${key} twice`);
                w.state.acceptedPuts.push(key);
            }
        }
        const step = String(sent.step);
        (w.state.results[step] ??= []).push({ action, reply: reply as boolean | Row[] });
    },
    check(w) {
        const state = w.snapshots.inbox.state;
        const ids = new Set<string>();
        const eventKeys = new Set<string>();
        const messages = new Set<string>();
        for (const item of state.items) {
            expect(ids.has(item.id), "item-ids-unique").toEqual(false);
            ids.add(item.id);
            expect(item.entries.length > 0, "items-have-entries").toEqual(true);
            expect(item.revision >= 1, "revision-positive").toEqual(true);
            expect(item.read >= 0 && item.read <= item.revision, "read-within-revision").toEqual(true);
            expect(item.snooze >= 0, "snooze-non-negative").toEqual(true);
            const itemMessages = new Set(
                item.entries.flatMap((entry) => (entry.message === undefined ? [] : [entry.message])),
            );
            expect(itemMessages.size <= 1, "item-entries-share-message").toEqual(true);
            for (const message of itemMessages) {
                expect(messages.has(message), "one-item-per-source-message").toEqual(false);
                messages.add(message);
            }
            for (const entry of item.entries) {
                const key = eventKey(entry.source, entry.event);
                expect(eventKeys.has(key), "event-lives-in-one-item").toEqual(false);
                eventKeys.add(key);
                expect(state.versions[key], "version-matches-entry").toEqual(entry.version);
            }
        }
        for (const [key, version] of Object.entries(w.state.sent)) {
            expect(state.versions[key], "latest-version-retained").toEqual(version);
        }
        const expectedMessages = new Set<string>();
        for (const key of Object.keys(w.state.sent)) {
            const [source, event] = JSON.parse(key) as [string, string];
            const known = Object.values(entries).find((entry) => entry.source === source && entry.event === event);
            if (known?.message !== undefined) expectedMessages.add(known.message);
        }
        expect(messages.size, "all-sent-items-present").toEqual(expectedMessages.size);

        // Verify the all view is exactly the state projection, independent of filter.
        const all = projectRows(state, "all", NOW);
        expect(all.length, "all-rows-match-items").toEqual(state.items.length);
        checkRows(all, "all", NOW);
        for (const row of all) {
            const item = state.items.find((candidate) => candidate.id === row.id);
            assert(item !== undefined, "all-row-has-item");
            expect(row.revision, "row-revision-matches").toEqual(item!.revision);
            expect(row.unread, "row-unread-matches").toEqual(item!.read < item!.revision);
            expect(row.saved, "row-saved-matches").toEqual(item!.saved);
            expect(row.archived, "row-archived-matches").toEqual(item!.archived);
            expect(row.snooze, "row-snooze-matches").toEqual(item!.snooze > NOW ? item!.snooze : 0);
            expect(row.action !== undefined, "row-action-matches").toEqual(
                item!.entries.some((entry) => entry.action !== undefined),
            );
        }

        const records = w.state.records[String(w.step)] ?? [];
        const results = w.state.results[String(w.step)] ?? [];

        // A cached read receipt for an older revision can only acknowledge that
        // older revision even while a newer revision lands in the same round.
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

        if (action.op === "rows") {
            expect(before, "rows-does-not-mutate-state").toEqual(state);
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
            expect(item !== undefined, "accepted-put-has-item").toEqual(true);
            const beforeItem = before.items.find((candidate) => candidate.id === item!.id);
            if (beforeItem) {
                expect(item!.revision, "update-bumps-revision").toEqual(beforeItem.revision + 1);
                expect(item!.id, "update-keeps-item-id").toEqual(beforeItem.id);
                expect(item!.read, "update-keeps-read-watermark").toEqual(beforeItem.read);
                expect(item!.saved, "update-keeps-saved").toEqual(beforeItem.saved);
                expect(item!.archived, "update-resurfaces-archived").toEqual(false);
            } else {
                expect(item!.revision, "new-item-revision-one").toEqual(1);
                expect(item!.read, "new-item-unread").toEqual(0);
                expect(item!.saved, "new-item-unsaved").toEqual(false);
                expect(item!.archived, "new-item-unarchived").toEqual(false);
                expect(item!.snooze, "new-item-unsnoozed").toEqual(0);
            }
            expect(item!.read < item!.revision, "accepted-put-is-unread").toEqual(true);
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
        const unchanged = (fields: Array<keyof Item>) => {
            for (const field of fields) {
                expect(beforeItem![field], `change-preserves-${String(field)}`).toEqual(afterItem![field]);
            }
        };
        switch (change.op) {
            case "read":
                expect(afterItem!.read, "read-acks-displayed-revision").toEqual(change.revision);
                unchanged(["revision", "saved", "archived", "snooze", "entries"]);
                break;
            case "unread":
                expect(afterItem!.read, "unread-resets-watermark").toEqual(0);
                unchanged(["revision", "saved", "archived", "snooze", "entries"]);
                break;
            case "save":
                expect(afterItem!.saved, "save-sets-saved").toEqual(true);
                unchanged(["read", "revision", "archived", "snooze", "entries"]);
                break;
            case "unsave":
                expect(afterItem!.saved, "unsave-clears-saved").toEqual(false);
                unchanged(["read", "revision", "archived", "snooze", "entries"]);
                break;
            case "archive":
                expect(afterItem!.archived, "archive-sets-archived").toEqual(true);
                unchanged(["read", "revision", "saved", "snooze", "entries"]);
                break;
            case "restore":
                expect(afterItem!.archived, "restore-clears-archived").toEqual(false);
                unchanged(["read", "revision", "saved", "snooze", "entries"]);
                break;
            case "snooze":
                expect(change.until, "snooze-until").toEqual(afterItem!.snooze);
                unchanged(["read", "revision", "saved", "archived", "entries"]);
                break;
            case "unsnooze":
                expect(afterItem!.snooze, "unsnooze-clears").toEqual(0);
                unchanged(["read", "revision", "saved", "archived", "entries"]);
                break;
            case "resolve":
                expect(
                    afterItem!.entries.every((entry) => entry.action?.kind !== "manual"),
                    "resolve-clears-only-manual-action",
                ).toEqual(true);
                unchanged(["read", "saved", "archived", "snooze"]);
                expect(
                    projectRows(state, "actions", NOW).some((row) => row.id === change.id && row.action === "manual"),
                    "resolved-manual-is-not-open-action",
                ).toEqual(false);
                break;
        }
    },
});
