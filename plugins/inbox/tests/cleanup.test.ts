import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { afterEach, test, vi } from "vite-plus/test";
import { createCleanup } from "../src/lib/cleanup.ts";
import type { DecisionModel } from "../src/lib/decision.ts";
import { createStore, emptyState } from "../src/lib/store.ts";
import type { Entry, Item, State, Store } from "../src/lib/types.ts";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
type Stored = Awaited<ReturnType<Storage["get"]>>;
type ModelInput = Parameters<DecisionModel>[0];

const DAY = 24 * 60 * 60 * 1000;
const MAX_TTL = 5 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const SESSION = "ses_a";
const PREVIEW = "All tests passed and the build completed successfully.";
let scopeNumber = 0;

afterEach(() => {
    vi.useRealTimers();
});

function replyEntry(at: number, overrides: Partial<Entry> = {}): Entry {
    return {
        source: SESSION,
        event: "reply:msg_default",
        version: 1,
        at,
        kind: "reply",
        message: "msg_default",
        preview: PREVIEW,
        ...overrides,
    };
}

function makeItem(
    id: string,
    at: number,
    options: Partial<Omit<Item, "entries">> & { entry?: Partial<Entry> } = {},
): Item {
    const { entry, ...rest } = options;
    return {
        id,
        revision: 1,
        entries: [replyEntry(at, { event: `reply:msg_${id}`, message: `msg_${id}`, ...entry })],
        read: 1,
        saved: false,
        archived: false,
        snooze: 0,
        ...rest,
    };
}

function stateWith(items: Item[], sessions: string[] = [SESSION]): State {
    const state = emptyState();
    state.settings.sessions = sessions;
    state.items = items;
    state.sequence = items.length;
    return state;
}

function makeStore(initial: State) {
    const data = new Map<string, unknown>();
    const calls = { sets: 0 };
    const storage: Storage = {
        async get(key) {
            const value = data.get(key);
            return (value === undefined ? undefined : structuredClone(value)) as Stored;
        },
        async set(key, value) {
            calls.sets++;
            data.set(key, structuredClone(value));
        },
    };
    const store = createStore(storage, `synthetic-scope-${++scopeNumber}`);
    const seed = store.update((state) => {
        Object.assign(state, structuredClone(initial));
    });
    return { store, calls, seed };
}

type SetupOptions = {
    model?: DecisionModel;
    allowed?: (id: string) => Promise<boolean>;
    enabled?: (state: State, sessionID: string) => boolean;
    signal?: AbortSignal;
    sessions?: string[];
};

async function setup(initial: State, options: SetupOptions = {}) {
    const memory = makeStore(initial);
    await memory.seed;
    memory.calls.sets = 0;
    const calls: ModelInput[] = [];
    const model: DecisionModel = (input) => {
        calls.push(structuredClone(input));
        return (options.model ?? (() => "archive"))(input);
    };
    const signal = options.signal ?? new AbortController().signal;
    const cleanup = createCleanup({
        store: memory.store,
        signal,
        allowed: options.allowed ?? (async () => true),
        enabled: options.enabled ?? (() => true),
        model,
    });
    return { store: memory.store, calls: memory.calls, storageCalls: memory.calls, cleanup, modelCalls: calls };
}

async function snapshot(store: Store): Promise<State> {
    return store.read((state) => structuredClone(state));
}

function controlled<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    let started!: () => void;
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    const began = new Promise<void>((done) => {
        started = done;
    });
    return { promise, began, resolve, reject, start: () => started() };
}

async function flushMicrotasks(count = 8) {
    for (let index = 0; index < count; index++) await Promise.resolve();
}

test("suggest returns only old subscribed single ordinary ungrouped replies with safe previews", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const mixed = makeItem("mixed", old);
    mixed.entries.push({
        source: SESSION,
        event: "highlight:mixed",
        version: 1,
        at: old,
        kind: "highlight",
    });
    const highlight = makeItem("highlight", old, { entry: { kind: "highlight", preview: undefined } });

    const state = stateWith([
        makeItem("ok", old),
        makeItem("read-edited", old, { edit: 3 }),
        makeItem("edge", NOW - 14 * DAY),
        makeItem("unread-ok", old, { read: 0 }),
        makeItem("expired-snooze", old, { snooze: NOW - 1 }),
        makeItem("young", NOW - 14 * DAY + 1),
        makeItem("saved", old, { saved: true }),
        makeItem("snoozed", old, { snooze: NOW + 1 }),
        makeItem("archived", old, { archived: true }),
        makeItem("unread-edited", old, { read: 0, edit: 1 }),
        makeItem("unread-explicit-zero", old, { read: 0, edit: 0 }),
        makeItem("partial", old, { revision: 2, read: 1 }),
        makeItem("over-read", old, { revision: 2, read: 3 }),
        makeItem("other-session", old, { entry: { source: "ses_other" } }),
        makeItem("missing-preview", old, { entry: { preview: undefined } }),
        makeItem("embedded-session", old, { entry: { preview: "Please check ses_abc123 before replying." } }),
        makeItem("embedded-email", old, { entry: { preview: "Send the summary to person@example.com today." } }),
        makeItem("placeholder", old, { entry: { preview: "[redacted]" } }),
        makeItem("grouped", old, { entry: { work: "work-1" } }),
        makeItem("action", old, { entry: { action: { kind: "manual" } } }),
        mixed,
        highlight,
    ]);
    const { cleanup, modelCalls, store, calls } = await setup(state);

    const result = await cleanup.suggest(SESSION);
    const ids = (result ?? []).map((suggestion) => suggestion.id).sort();
    assert.deepEqual(ids, ["edge", "expired-snooze", "ok", "read-edited", "unread-explicit-zero", "unread-ok"]);
    assert.equal(result?.length, 6);
    assert.equal(modelCalls.length, 6);
    for (const call of modelCalls) {
        assert.deepEqual(Object.keys(call).sort(), ["age", "laterReply", "preview"]);
        assert.equal(call.preview, PREVIEW);
    }
    const unread = result?.find((suggestion) => suggestion.id === "unread-ok");
    assert.equal(unread?.unread, true);
    // The younger ordinary reply is too new to suggest but still makes laterReply true for older hits.
    assert.equal(unread?.laterReply, true);
    assert.equal(result?.find((suggestion) => suggestion.id === "ok")?.unread, false);
    for (const suggestion of result ?? []) {
        assert.deepEqual(Object.keys(suggestion).sort(), [
            "at",
            "edit",
            "id",
            "laterReply",
            "preview",
            "revision",
            "unread",
        ]);
    }
    // No reads/writes of the underlying document occur while suggesting.
    assert.equal(calls.sets, 0);
    assert.deepEqual(
        (await snapshot(store)).items.map((item) => item.archived),
        state.items.map((item) => item.archived),
    );
});

test("laterReply uses only authorized ordinary same-session later replies and age buckets are coarse", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const recent = NOW - 2 * DAY;
    const noisyLater = makeItem("noisy-later", recent);
    noisyLater.entries.push({
        source: SESSION,
        event: "highlight:noisy-later",
        version: 1,
        at: recent,
        kind: "highlight",
    });
    const baseItems = [
        makeItem("target", NOW - 20 * DAY),
        makeItem("later-other-session", recent, { entry: { source: "ses_other" } }),
        makeItem("later-grouped", recent, { entry: { work: "work-2" } }),
        makeItem("later-action", recent, { entry: { action: { kind: "manual" } } }),
        makeItem("later-highlight", recent, { entry: { kind: "highlight", preview: undefined } }),
        noisyLater,
    ];
    const withoutOrdinary = await setup(stateWith(baseItems));
    const noLater = await withoutOrdinary.cleanup.suggest(SESSION);
    assert.equal(noLater?.length, 1);
    assert.equal(noLater?.[0].laterReply, false);
    assert.equal(withoutOrdinary.modelCalls.length, 1);
    assert.equal(withoutOrdinary.modelCalls[0].laterReply, false);

    const withLater = await setup(stateWith([...baseItems, makeItem("later-ordinary", recent)]));
    const result = await withLater.cleanup.suggest(SESSION);
    assert.equal(result?.length, 1);
    assert.equal(result?.[0].laterReply, true);
    assert.equal(withLater.modelCalls.length, 1);
    assert.equal(withLater.modelCalls[0].laterReply, true);

    const explicit = await setup(stateWith([makeItem("older", NOW - 31 * DAY), makeItem("newer", NOW - 14 * DAY)]));
    await explicit.cleanup.suggest(SESSION);
    assert.deepEqual(explicit.modelCalls.map((call) => call.age).sort(), ["months", "weeks"]);
});

test("classifier keep/unsure are skipped, errors return undefined, and suggestions are oldest-first capped at ten", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const items = Array.from({ length: 12 }, (_, index) =>
        makeItem(`item-${String(index).padStart(2, "0")}`, NOW - 40 * DAY + index * DAY),
    );
    const all = await setup(stateWith(items));
    const capped = await all.cleanup.suggest(SESSION);
    assert.equal(capped?.length, 10);
    assert.deepEqual(
        capped?.map((suggestion) => suggestion.id),
        items.slice(0, 10).map((item) => item.id),
    );
    assert.equal(all.modelCalls.length, 10);

    // Keep the oldest, be unsure about the next, archive the rest.
    let calls = 0;
    const selectiveModel = await setup(stateWith(items.slice(0, 4)), {
        model: () => {
            calls++;
            return calls === 1 ? "keep" : calls === 2 ? "unsure" : "archive";
        },
    });
    const selected = await selectiveModel.cleanup.suggest(SESSION);
    assert.deepEqual(
        selected?.map((suggestion) => suggestion.id),
        ["item-02", "item-03"],
    );

    const erroring = await setup(stateWith(items.slice(0, 2)), {
        model: () => {
            throw new Error("synthetic model failure");
        },
    });
    assert.equal(await erroring.cleanup.suggest(SESSION), undefined);
    assert.equal(erroring.calls.sets, 0);

    const invalidOutput = await setup(stateWith(items.slice(0, 2)), {
        model: (() => "maybe") as unknown as DecisionModel,
    });
    assert.equal(await invalidOutput.cleanup.suggest(SESSION), undefined);
    assert.equal(invalidOutput.calls.sets, 0);
});

test("access denial, disabled policy, missing subscription, abort and model errors make suggest unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const state = stateWith([makeItem("old", NOW - 20 * DAY)]);

    const denied = await setup(state, { allowed: async () => false });
    assert.equal(await denied.cleanup.suggest(SESSION), undefined);
    assert.equal(denied.calls.sets, 0);
    assert.equal(denied.modelCalls.length, 0);

    const disabled = await setup(state, { enabled: () => false });
    assert.equal(await disabled.cleanup.suggest(SESSION), undefined);
    assert.equal(disabled.modelCalls.length, 0);
    assert.equal(disabled.calls.sets, 0);

    const throwingPolicy = await setup(state, {
        enabled: () => {
            throw new Error("policy unavailable");
        },
    });
    assert.equal(await throwingPolicy.cleanup.suggest(SESSION), undefined);

    const unsubscribed = await setup(stateWith([makeItem("old", NOW - 20 * DAY)], []));
    assert.deepEqual(await unsubscribed.cleanup.suggest(SESSION), undefined);

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await setup(state, { signal: aborted.signal });
    assert.equal(await cancelled.cleanup.suggest(SESSION), undefined);
    assert.equal(cancelled.modelCalls.length, 0);

    const empty = await setup(stateWith([makeItem("young", NOW - DAY)]));
    assert.deepEqual(await empty.cleanup.suggest(SESSION), []);
    assert.equal(empty.calls.sets, 0);
});

test("valid checks identity, exact versions, eligibility, preview and laterReply without invoking the model", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old), makeItem("two", old - DAY)], [SESSION, "ses_b"]);
    const { cleanup, store, calls, modelCalls } = await setup(state);
    const suggestions = await cleanup.suggest(SESSION);
    assert.equal(suggestions?.length, 2);
    const one = suggestions!.find((suggestion) => suggestion.id === "one")!;
    const two = suggestions!.find((suggestion) => suggestion.id === "two")!;
    const callsAfterSuggest = modelCalls.length;
    assert.equal(await cleanup.valid(SESSION, [one, two]), true);
    assert.equal(await cleanup.valid(SESSION, [one]), true);
    assert.equal(modelCalls.length, callsAfterSuggest);
    assert.equal(calls.sets, 0);

    // Cloned or mutated forms are forged even with identical values.
    assert.equal(await cleanup.valid(SESSION, [{ ...one }]), false);
    assert(Object.isFrozen(one));
    const mutated = { ...one, edit: 9 };
    assert.equal(await cleanup.valid(SESSION, [mutated]), false);
    assert.equal(await cleanup.valid(SESSION, [one, { ...two }]), false);
    assert.equal(await cleanup.valid(SESSION, [one, one]), false);
    assert.equal(await cleanup.valid("ses_b", [one]), false);
    assert.equal(await cleanup.valid(SESSION, []), false);
    assert.equal(
        await cleanup.valid(
            SESSION,
            Array.from({ length: 11 }, () => one),
        ),
        false,
    );
    assert.equal(await cleanup.archive(SESSION, [{ ...one }], NOW + 1000), undefined);

    // Any state change after suggesting invalidates the evidence without inference.
    await store.update((current) => {
        current.items.find((item) => item.id === "one")!.read = 0;
    });
    calls.sets = 0;
    assert.equal(await cleanup.valid(SESSION, [one]), false);
    assert.equal(await cleanup.valid(SESSION, [two]), true);
    assert.equal(await cleanup.archive(SESSION, [one], NOW + 1000), undefined);
    assert.equal(calls.sets, 0);
    assert.equal(modelCalls.length, callsAfterSuggest);

    const edits: Array<(state: State) => void> = [
        (current) => {
            current.items[0].entries[0].version++;
        },
        (current) => {
            current.items[0].entries[0].message = "msg_replaced";
            current.items[0].entries[0].event = "reply:msg_replaced";
        },
        (current) => {
            current.items[0].edit = 1;
        },
        (current) => {
            current.items[0].revision = 2;
        },
        (current) => {
            current.items[0].entries[0].preview = "All checks passed and everything is up to date.";
        },
        (current) => {
            current.items[0].saved = true;
        },
        (current) => {
            current.items[0].archived = true;
        },
        (current) => {
            current.items[0].snooze = NOW + 1000;
        },
        (current) => {
            current.items[0].entries[0].work = "work-3";
        },
        (current) => {
            current.items[0].entries[0].action = { kind: "manual" };
        },
    ];
    for (let index = 0; index < edits.length; index++) {
        const changed = await setup(state);
        const target = (await changed.cleanup.suggest(SESSION))!.find((suggestion) => suggestion.id === "one")!;
        await changed.store.update(edits[index]);
        changed.calls.sets = 0;
        assert.equal(await changed.cleanup.valid(SESSION, [target]), false, `edit ${index}`);
        assert.equal(await changed.cleanup.archive(SESSION, [target], NOW + 1000), undefined, `archive ${index}`);
        assert.equal(changed.calls.sets, 0, `no writes ${index}`);
    }
});

test("age transitions, expired tickets and competing requests fail closed under the lock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const state = stateWith([makeItem("target", NOW - 30 * DAY + 1000), makeItem("later", NOW - DAY)]);
    const { cleanup, calls, store } = await setup(state);
    const rows = (await cleanup.suggest(SESSION))!;
    vi.setSystemTime(NOW + 1000);
    assert.equal(await cleanup.archive(SESSION, rows, NOW + 2000), undefined);
    const next = (await cleanup.suggest(SESSION))!;
    vi.setSystemTime(NOW + 1000 + MAX_TTL);
    assert.equal(await cleanup.archive(SESSION, next, Date.now() + 1000), undefined);
    const fresh = (await cleanup.suggest(SESSION))!;
    const busy = async () => false;
    assert.equal(await cleanup.archive(SESSION, fresh, Date.now() + 1000, busy), undefined);
    assert.equal(calls.sets, 0);
    const undo = await cleanup.archive(SESSION, fresh, Date.now() + 1000);
    assert(undo);
    assert.equal(await undo(SESSION, Date.now() + 1000, busy), false);
    assert.equal((await snapshot(store)).items[0].archived, true);
    assert.equal(calls.sets, 1);
});

test("laterReply boolean changes reject stale suggestions while another later reply does not", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const recent = NOW - DAY;
    const state = stateWith([makeItem("target", old), makeItem("later", recent)]);
    const { cleanup, store, calls } = await setup(state);
    const [target] = (await cleanup.suggest(SESSION))!;
    assert.equal(target.laterReply, true);
    assert.equal(await cleanup.valid(SESSION, [target]), true);

    // Adding another ordinary reply leaves the boolean evidence true; suggestions depend only on it.
    await store.update((current) => {
        current.items.push(makeItem("later-too", recent + 1000));
        current.sequence = current.items.length;
    });
    calls.sets = 0;
    assert.equal(await cleanup.valid(SESSION, [target]), true);
    const undo = await cleanup.archive(SESSION, [target], NOW + 1000);
    assert.ok(undo);
    assert.equal(calls.sets, 1);
    // Unrelated later replies also do not invalidate Undo.
    await store.update((current) => {
        current.items.push(makeItem("later-three", recent + 2000));
        current.sequence = current.items.length;
    });
    calls.sets = 0;
    assert.equal(await undo(SESSION, NOW + MAX_TTL), true);
    assert.equal(calls.sets, 1);

    // true -> false and false -> true are both stale evidence.
    const removed = await setup(state);
    const [removedTarget] = (await removed.cleanup.suggest(SESSION))!;
    await removed.store.update((current) => {
        current.items = current.items.filter((item) => item.id !== "later");
    });
    removed.calls.sets = 0;
    assert.equal(await removed.cleanup.valid(SESSION, [removedTarget]), false);
    assert.equal(await removed.cleanup.archive(SESSION, [removedTarget], NOW + 1000), undefined);
    assert.equal(removed.calls.sets, 0);

    const added = await setup(stateWith([makeItem("target", old)]));
    const [addedTarget] = (await added.cleanup.suggest(SESSION))!;
    assert.equal(addedTarget.laterReply, false);
    await added.store.update((current) => {
        current.items.push(makeItem("later-new", recent));
        current.sequence = current.items.length;
    });
    added.calls.sets = 0;
    assert.equal(await added.cleanup.valid(SESSION, [addedTarget]), false);
    assert.equal(await added.cleanup.archive(SESSION, [addedTarget], NOW + 1000), undefined);
    assert.equal(added.calls.sets, 0);
});

test("archive is all-or-nothing on duplicates, mixed stale selections and revoked scope", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old), makeItem("two", old - DAY), makeItem("three", old - 2 * DAY)]);
    const fresh = await setup(state);
    const [s1, s2, s3] = (await fresh.cleanup.suggest(SESSION))!;
    assert.equal(await fresh.cleanup.archive(SESSION, [s1, s2, s2], NOW + 1000), undefined);
    assert.equal(await fresh.cleanup.archive(SESSION, [s1, { ...s2 }], NOW + 1000), undefined);
    await fresh.store.update((current) => {
        current.items.find((item) => item.id === s3.id)!.edit = 1;
    });
    fresh.calls.sets = 0;
    assert.equal(await fresh.cleanup.archive(SESSION, [s1, s2, s3], NOW + 1000), undefined);
    assert.deepEqual(
        (await snapshot(fresh.store)).items.map((item) => item.archived),
        [false, false, false],
    );
    assert.equal(fresh.calls.sets, 0);

    let permitted = true;
    const forbidden = await setup(state, { allowed: async () => permitted });
    const denied = (await forbidden.cleanup.suggest(SESSION))!;
    permitted = false;
    forbidden.calls.sets = 0;
    assert.equal(await forbidden.cleanup.archive(SESSION, [denied[0]], NOW + 1000), undefined);
    assert.equal(forbidden.calls.sets, 0);

    const disabledArchive = await setup(state, {
        enabled: (current, id) => current.settings.sessions.includes(id),
    });
    const allowedSuggestions = (await disabledArchive.cleanup.suggest(SESSION))!;
    await disabledArchive.store.update((current) => {
        current.settings.sessions = [];
    });
    disabledArchive.calls.sets = 0;
    assert.equal(await disabledArchive.cleanup.archive(SESSION, [allowedSuggestions[0]], NOW + 1000), undefined);
    assert.equal(disabledArchive.calls.sets, 0);
});

test("expiry is bounded by five minutes for archive and Undo, and successful Undo restores exact post versions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old, { read: 0 }), makeItem("two", old - DAY)]);
    const { cleanup, store, calls } = await setup(state);
    const [one, two] = (await cleanup.suggest(SESSION))!;

    assert.equal(await cleanup.archive(SESSION, [one], NOW), undefined);
    assert.equal(await cleanup.archive(SESSION, [one], NOW + MAX_TTL + 1), undefined);
    assert.equal(await cleanup.archive(SESSION, [one], Number.POSITIVE_INFINITY), undefined);
    assert.equal(await cleanup.archive(SESSION, [], NOW + 1000), undefined);
    assert.equal(calls.sets, 0);

    const undo = await cleanup.archive(SESSION, [one, two], NOW + MAX_TTL);
    assert.ok(undo);
    assert.equal(calls.sets, 1);
    let current = await snapshot(store);
    const archivedOne = current.items.find((item) => item.id === "one")!;
    const archivedTwo = current.items.find((item) => item.id === "two")!;
    assert.equal(archivedOne.archived, true);
    assert.equal(archivedOne.edit, 1);
    assert.equal(archivedOne.revision, 1);
    assert.equal(archivedOne.read, 0);
    assert.equal(archivedTwo.archived, true);
    assert.equal(archivedTwo.edit, 1);
    assert.equal(await cleanup.valid(SESSION, [one]), false);
    assert.equal(await cleanup.archive(SESSION, [one], NOW + MAX_TTL), undefined);

    calls.sets = 0;
    assert.equal(await undo("ses_other", NOW + MAX_TTL), false);
    assert.equal(await undo(SESSION, NOW), false);
    // A fresh Undo deadline later than the commit deadline is capped at five minutes after commit.
    assert.equal(await undo(SESSION, NOW + MAX_TTL * 2), true);
    assert.equal(calls.sets, 1);
    current = await snapshot(store);
    const restoredOne = current.items.find((item) => item.id === "one")!;
    const restoredTwo = current.items.find((item) => item.id === "two")!;
    assert.equal(restoredOne.archived, false);
    assert.equal(restoredOne.edit, 2);
    assert.equal(restoredOne.revision, 1);
    assert.equal(restoredOne.read, 0);
    assert.equal(restoredTwo.archived, false);
    assert.equal(restoredTwo.edit, 2);
    calls.sets = 0;
    assert.equal(await undo(SESSION, NOW + MAX_TTL), false);
    assert.equal(calls.sets, 0);

    const expiring = await setup(state);
    const [expiringOne] = (await expiring.cleanup.suggest(SESSION))!;
    const expiringUndo = await expiring.cleanup.archive(SESSION, [expiringOne], NOW + 1000);
    assert.ok(expiringUndo);
    // Undo accepts a fresh form deadline regardless of the original selection deadline.
    assert.equal(await expiringUndo(SESSION, NOW + MAX_TTL), true);
    assert.equal((await snapshot(expiring.store)).items.find((item) => item.id === expiringOne.id)?.archived, false);

    const late = await setup(state);
    const [lateOne] = (await late.cleanup.suggest(SESSION))!;
    const lateUndo = await late.cleanup.archive(SESSION, [lateOne], NOW + 60_000);
    assert.ok(lateUndo);
    // Five minutes after the commit, even a fresh deadline cannot restore.
    vi.setSystemTime(NOW + MAX_TTL + 1);
    assert.equal(await lateUndo(SESSION, NOW + MAX_TTL * 2), false);
    assert.equal((await snapshot(late.store)).items.find((item) => item.id === lateOne.id)?.archived, true);
});

test("Undo restores pristine untouched unread rows with the exact post-edit and a fresh Undo expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 19 * DAY;
    const pristine = [makeItem("unread-one", old, { read: 0 }), makeItem("unread-two", old - DAY, { read: 0 })];
    assert.ok(pristine.every((item) => !Object.hasOwn(item, "edit")));
    const { cleanup, store, calls } = await setup(stateWith(pristine));
    const suggestions = (await cleanup.suggest(SESSION))!;
    assert.deepEqual(
        suggestions.map((suggestion) => [suggestion.id, suggestion.unread, suggestion.edit]),
        [
            ["unread-two", true, 0],
            ["unread-one", true, 0],
        ],
    );

    // Archive uses the short-lived older form deadline.
    const undo = await cleanup.archive(SESSION, suggestions, NOW + 1000);
    assert.ok(undo);
    let current = await snapshot(store);
    assert.deepEqual(
        current.items.map((item) => [item.id, item.archived, item.edit, item.read, item.revision]),
        [
            ["unread-one", true, 1, 0, 1],
            ["unread-two", true, 1, 0, 1],
        ],
    );

    // Inline Undo immediately receives a fresh page deadline later than the archive form's.
    assert.equal(await undo(SESSION, Date.now() + MAX_TTL), true);
    current = await snapshot(store);
    assert.deepEqual(
        current.items.map((item) => [item.id, item.archived, item.edit, item.read, item.revision]),
        [
            ["unread-one", false, 2, 0, 1],
            ["unread-two", false, 2, 0, 1],
        ],
    );
    calls.sets = 0;
    assert.equal(await undo(SESSION, Date.now() + MAX_TTL), false);
    assert.equal(calls.sets, 0);
});

test("Undo rejects post-archive read, save and preview changes without partial restoration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old), makeItem("two", old - DAY)]);
    const cases: Array<(state: State) => void> = [
        (current) => {
            current.items[0].read = 0;
        },
        (current) => {
            current.items[0].saved = true;
        },
        (current) => {
            current.items[0].entries[0].preview = "All checks passed and everything is up to date.";
        },
        (current) => {
            delete current.items[0].entries[0].preview;
        },
    ];
    for (let index = 0; index < cases.length; index++) {
        const fresh = await setup(state);
        const [one, two] = (await fresh.cleanup.suggest(SESSION))!;
        const undo = await fresh.cleanup.archive(SESSION, [one, two], NOW + MAX_TTL);
        assert.ok(undo);
        await fresh.store.update((current) => {
            cases[index](current);
        });
        fresh.calls.sets = 0;
        assert.equal(await undo(SESSION, NOW + MAX_TTL), false, `case ${index}`);
        assert.equal(fresh.calls.sets, 0, `no writes ${index}`);
        assert.deepEqual(
            (await snapshot(fresh.store)).items.slice(0, 2).map((item) => item.archived),
            [true, true],
            `all still archived ${index}`,
        );
    }
});

test("Undo checks access, enabled policy, subscription, abort and concurrent single-use", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old), makeItem("two", old - DAY)]);
    let permitted = true;
    let enabled = true;
    const controller = new AbortController();
    const { cleanup, store, calls } = await setup(state, {
        allowed: async () => permitted,
        enabled: () => enabled,
        signal: controller.signal,
    });
    const [one, two] = (await cleanup.suggest(SESSION))!;
    const undo = await cleanup.archive(SESSION, [one, two], NOW + MAX_TTL);
    assert.ok(undo);

    permitted = false;
    calls.sets = 0;
    assert.equal(await undo(SESSION, NOW + MAX_TTL), false);
    assert.equal(calls.sets, 0);
    permitted = true;
    enabled = false;
    assert.equal(await undo(SESSION, NOW + MAX_TTL), false);
    assert.equal(calls.sets, 0);
    enabled = true;

    await store.update((current) => {
        current.settings.sessions = [];
    });
    calls.sets = 0;
    assert.equal(await undo(SESSION, NOW + MAX_TTL), false);
    assert.equal(calls.sets, 0);
    await store.update((current) => {
        current.settings.sessions = [SESSION];
    });

    // Concurrent calls through the same closure: exactly one restore commits.
    calls.sets = 0;
    const [first, second] = await Promise.all([undo(SESSION, NOW + MAX_TTL), undo(SESSION, NOW + MAX_TTL)]);
    assert.equal([first, second].filter(Boolean).length, 1);
    assert.equal(calls.sets, 1);
    const afterConcurrent = await snapshot(store);
    assert.deepEqual(
        afterConcurrent.items.map((item) => item.edit),
        [2, 2],
    );
    assert.deepEqual(
        afterConcurrent.items.map((item) => item.archived),
        [false, false],
    );

    const cancelled = new AbortController();
    const cancellable = await setup(state, { signal: cancelled.signal });
    const [oneAgain] = (await cancellable.cleanup.suggest(SESSION))!;
    const undoAgain = await cancellable.cleanup.archive(SESSION, [oneAgain], NOW + MAX_TTL);
    assert.ok(undoAgain);
    cancelled.abort();
    cancellable.calls.sets = 0;
    assert.equal(await undoAgain(SESSION, NOW + MAX_TTL), false);
    assert.equal(cancellable.calls.sets, 0);
});

test("concurrent archive calls commit once and stop on abort while waiting for access", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old), makeItem("two", old - DAY)]);
    const concurrent = await setup(state);
    const one = (await concurrent.cleanup.suggest(SESSION))!.find((suggestion) => suggestion.id === "one")!;
    const [a, b] = await Promise.all([
        concurrent.cleanup.archive(SESSION, [one], NOW + MAX_TTL),
        concurrent.cleanup.archive(SESSION, [one], NOW + MAX_TTL),
    ]);
    assert.equal([a, b].filter(Boolean).length, 1);
    assert.equal(concurrent.calls.sets, 1);
    const after = await snapshot(concurrent.store);
    assert.equal(after.items.find((item) => item.id === "one")?.edit, 1);
    assert.equal(after.items.find((item) => item.id === "one")?.archived, true);

    const gate = controlled<boolean>();
    let allowed = true;
    const gateSetup = await setup(state, {
        allowed: async () => {
            if (allowed === true) return true;
            gate.start();
            return gate.promise;
        },
    });
    allowed = false;
    const pending = gateSetup.cleanup.suggest(SESSION);
    await gate.began;
    gate.resolve(false);
    assert.equal(await pending, undefined);
    assert.equal(gateSetup.calls.sets, 0);

    const cancelGate = controlled<boolean>();
    const controller = new AbortController();
    let waiting = false;
    const cancellation = await setup(state, {
        signal: controller.signal,
        allowed: async () => {
            if (!waiting) return true;
            cancelGate.start();
            return cancelGate.promise;
        },
    });
    const [target] = (await cancellation.cleanup.suggest(SESSION))!;
    waiting = true;
    const archivePromise = cancellation.cleanup.archive(SESSION, [target], NOW + MAX_TTL);
    await cancelGate.began;
    controller.abort();
    cancelGate.resolve(true);
    assert.equal(await archivePromise, undefined);
    assert.equal(cancellation.calls.sets, 0);
    assert.equal((await snapshot(cancellation.store)).items.find((item) => item.id === "one")?.archived, false);
});

test("archive rolls back all items if restore validation fails atomically and keeps read state untouched", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old, { read: 0 }), makeItem("two", old - DAY, { read: 1 })]);
    const { cleanup, store, calls } = await setup(state);
    const [one, two] = (await cleanup.suggest(SESSION))!;
    const undo = await cleanup.archive(SESSION, [one, two], NOW + MAX_TTL);
    assert.ok(undo);
    const archived = await snapshot(store);
    assert.equal(archived.items[0].read, 0);
    assert.equal(archived.items[1].read, 1);
    assert.equal(archived.items[0].edit, 1);
    assert.equal(archived.items[1].edit, 1);

    // A forged save changes the post versions; Undo must reject before touching either item.
    await store.update((current) => {
        current.items[1].saved = true;
        current.items[1].edit = (current.items[1].edit ?? 0) + 1;
    });
    calls.sets = 0;
    assert.equal(await undo(SESSION, NOW + MAX_TTL), false);
    assert.equal(calls.sets, 0);
    const unchanged = await snapshot(store);
    assert.equal(unchanged.items[0].archived, true);
    assert.equal(unchanged.items[1].archived, true);
});

test("revocation while waiting for the store lock prevents archive and Undo writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const old = NOW - 20 * DAY;
    const state = stateWith([makeItem("one", old)]);
    let permitted = true;
    const { cleanup, store, calls } = await setup(state, { allowed: async () => permitted });
    const [one] = (await cleanup.suggest(SESSION))!;

    const hold = controlled<void>();
    const blocker = store.update(async () => {
        hold.start();
        await hold.promise;
    });
    await hold.began;
    const archivePromise = cleanup.archive(SESSION, [one], NOW + MAX_TTL);
    await flushMicrotasks();
    permitted = false;
    hold.resolve();
    await blocker;
    assert.equal(await archivePromise, undefined);
    assert.equal(calls.sets, 0);
    assert.equal((await snapshot(store)).items[0].archived, false);

    permitted = true;
    const undo = await cleanup.archive(SESSION, [one], NOW + MAX_TTL);
    assert.ok(undo);
    const undoHold = controlled<void>();
    const undoBlocker = store.update(async () => {
        undoHold.start();
        await undoHold.promise;
    });
    await undoHold.began;
    const undoPromise = undo(SESSION, NOW + MAX_TTL);
    await flushMicrotasks();
    permitted = false;
    undoHold.resolve();
    await undoBlocker;
    assert.equal(await undoPromise, false);
    const final = await snapshot(store);
    assert.equal(final.items[0].archived, true);
    assert.equal(final.items[0].edit, 1);
});
