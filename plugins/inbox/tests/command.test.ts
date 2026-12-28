import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { afterEach, test, vi } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import {
    INBOX_FORM_PREFIX,
    INBOX_FORM_TTL_MS,
    INBOX_SNOOZE_MS,
    formatRelativeTime,
    registerCommands,
} from "../src/lib/command.ts";
import { extractPreview } from "../src/lib/preview.ts";
import { put } from "../src/lib/attention.ts";
import { emptyState } from "../src/lib/store.ts";
import plugin from "../src/server.ts";
import type { Preferences, Query, Review, Row, SubscriptionInput, Subscriptions, View } from "../src/lib/types.ts";

type TestChange = { id: string; revision: number; edit: number; op: string; until?: number };
type TestRow = Row & { edit?: number; resolved?: boolean };
type TestView = View & { writable?: boolean; subscriptions?: Subscriptions; preferences?: Preferences };

type TestOption = { value: string; label: string; description?: string };
type TestField = {
    key: string;
    type: string;
    required?: boolean;
    title?: string;
    description?: string;
    options?: TestOption[];
    default?: unknown;
};
type FakeForm = {
    id: string;
    sessionID: string;
    title: string;
    metadata?: Record<string, unknown>;
    fields: TestField[];
};
type TestEvent = { type: string; data: Record<string, unknown> };
type Definition = {
    name: string;
    description?: string;
    execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>;
};

const hosts: Host[] = [];

afterEach(async () => {
    for (const host of hosts) host.abort();
    await flush();
    hosts.length = 0;
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

async function flush() {
    for (let index = 0; index < 80; index += 1) await Promise.resolve();
}

function eventStream() {
    const queue: TestEvent[] = [];
    const waiters: Array<(result: IteratorResult<TestEvent>) => void> = [];
    let closed = false;

    const close = () => {
        closed = true;
        while (waiters.length) waiters.shift()?.({ value: undefined, done: true });
    };
    const subscribe = (signal?: AbortSignal) => {
        if (signal?.aborted) close();
        else signal?.addEventListener("abort", close, { once: true });
        return {
            [Symbol.asyncIterator]() {
                return {
                    next() {
                        if (queue.length) return Promise.resolve({ value: queue.shift() as TestEvent, done: false });
                        if (closed) return Promise.resolve({ value: undefined, done: true });
                        return new Promise<IteratorResult<TestEvent>>((resolve) => waiters.push(resolve));
                    },
                    return() {
                        close();
                        return Promise.resolve({ value: undefined, done: true });
                    },
                };
            },
        };
    };
    const push = (event: TestEvent) => {
        if (closed) return;
        const waiter = waiters.shift();
        if (waiter) waiter({ value: event, done: false });
        else queue.push(event);
    };
    return { push, subscribe };
}

function createHost(review: Review, initial: FakeForm[] = []) {
    const controller = new AbortController();
    const events = eventStream();
    const forms = new Map<string, FakeForm>();
    const settled = new Map<string, "answered" | "cancelled">();
    for (const form of initial) forms.set(form.id, form);
    const created: FakeForm[] = [];
    const cancelled: string[] = [];
    const subscribeOptions: Array<{ types?: readonly string[]; signal?: AbortSignal }> = [];
    let definition: Definition | undefined;
    let commandDisposed = false;
    let failList = false;
    let failCreate = false;
    let permissions: unknown[] = [];

    const ctx = {
        command: {
            transform: async (callback: (editor: { add: (next: Definition) => void }) => void) => {
                callback({
                    add: (next) => {
                        definition = next;
                    },
                });
                return {
                    dispose: () => {
                        commandDisposed = true;
                    },
                };
            },
        },
        permission: {
            list: async () => permissions,
        },
        session: {
            form: {
                get: async ({ formID }: { formID: string }) => {
                    const form = created.find((f) => f.id === formID);
                    if (!form) throw new Error("Missing");
                    return {
                        ...form,
                        state: { status: forms.has(formID) ? "pending" : (settled.get(formID) ?? "cancelled") },
                    };
                },
                list: async ({ sessionID }: { sessionID: string }) => {
                    if (failList) throw new Error("SECRET list failure");
                    return [...forms.values()].filter((form) => form.sessionID === sessionID);
                },
                create: async (input: {
                    id: string;
                    sessionID: string;
                    title: string;
                    metadata?: Record<string, unknown>;
                    fields: TestField[];
                }) => {
                    if (failCreate) throw new Error("SECRET create failure");
                    const form: FakeForm = {
                        id: input.id,
                        sessionID: input.sessionID,
                        title: input.title,
                        metadata: input.metadata,
                        fields: input.fields,
                    };
                    forms.set(form.id, form);
                    created.push(form);
                    return form;
                },
                cancel: async ({ formID }: { sessionID: string; formID: string }) => {
                    cancelled.push(formID);
                    forms.delete(formID);
                },
            },
        },
        event: {
            subscribe: (options: { types?: readonly string[]; signal?: AbortSignal }) => {
                subscribeOptions.push(options);
                if (options.types?.includes("session.created")) return eventStream().subscribe(options.signal);
                return events.subscribe(options.signal);
            },
        },
    } as unknown as Plugin.Context;

    const host = {
        ctx,
        forms,
        created,
        cancelled,
        subscribeOptions,
        get definition() {
            return definition;
        },
        get commandDisposed() {
            return commandDisposed;
        },
        set failList(value: boolean) {
            failList = value;
        },
        set failCreate(value: boolean) {
            failCreate = value;
        },
        setPermissions(next: unknown[]) {
            permissions = next;
        },
        abort() {
            controller.abort();
        },
        async run(text = "", sessionID = "s1") {
            assert(definition);
            await definition.execute({ sessionID, prompt: { text } });
            await flush();
        },
        async emit(type: string, data: Record<string, unknown>) {
            events.push({ type, data });
            await flush();
        },
        async reply(id: string, sessionID: string, answer: Record<string, unknown>) {
            if (forms.delete(id)) settled.set(id, "answered");
            await host.emit("form.replied", { id, sessionID, answer });
        },
        async cancelForm(id: string, sessionID = "s1") {
            if (forms.delete(id)) settled.set(id, "cancelled");
            await host.emit("form.cancelled", { id, sessionID });
        },
    };
    return host;
}

type Host = ReturnType<typeof createHost>;

const testDisplay = { time: (ms: number) => `LOCAL ${ms}` };

async function start(
    review: Review,
    initial: FakeForm[] = [],
    display: Parameters<typeof registerCommands>[3] = testDisplay,
) {
    const host = createHost(review, initial);
    await registerCommands(host.ctx, review, new AbortController().signal, display);
    return host;
}

async function startWithSignal(review: Review) {
    const host = createHost(review);
    const controller = new AbortController();
    hosts.push(host);
    await registerCommands(host.ctx, review, controller.signal, testDisplay);
    return { host, controller };
}

function makeReview(options: {
    view?: (query: Query) => TestView | Promise<TestView>;
    change?: (sessionID: string, change: TestChange, expiresAt: number) => Promise<boolean>;
    subscription?: (input: SubscriptionInput, expiresAt?: number) => Promise<boolean>;
}) {
    const listCalls: Query[] = [];
    const changeCalls: Array<{ sessionID: string; change: TestChange; expiresAt: number }> = [];
    const subscriptionCalls: Array<{ input: SubscriptionInput; expiresAt?: number }> = [];
    const review: {
        list(query: Query): Promise<TestView>;
        change?: (
            sessionID: string,
            change: TestChange,
            expiresAt: number,
            canCommit?: () => Promise<boolean>,
        ) => Promise<boolean>;
        subscription?: (input: SubscriptionInput, expiresAt?: number) => Promise<boolean>;
    } = {
        async list(query) {
            listCalls.push(query);
            if (!options.view) throw new Error("SECRET missing view");
            return options.view(query);
        },
    };
    if (options.change) {
        const handler = options.change;
        review.change = async (sessionID, change, expiresAt, canCommit) => {
            if (canCommit && !(await canCommit())) return false;
            changeCalls.push({ sessionID, change, expiresAt });
            return handler(sessionID, change, expiresAt);
        };
    }
    if (options.subscription) {
        const handler = options.subscription;
        review.subscription = async (input, expiresAt) => {
            subscriptionCalls.push({ input, expiresAt });
            return handler(input, expiresAt);
        };
    }
    return { review: review as unknown as Review, changeCalls, listCalls, subscriptionCalls };
}

function row(overrides: Partial<TestRow> & { id: string }): TestRow {
    return {
        revision: 1,
        edit: 0,
        source: "s1",
        at: 1,
        kind: "reply",
        unread: true,
        saved: false,
        archived: false,
        snooze: 0,
        ...overrides,
    };
}

function view(rows: TestRow[], extra: Partial<TestView> = {}): TestView {
    return { enabled: true, gap: false, writable: true, rows, ...extra };
}

function optionValues(form: FakeForm): string[] {
    return form.fields[0]?.options?.map((option) => option.value) ?? [];
}

const approval = "inbox-nearest-v1:c530961a3c4fb6bb8ece32bbeb22e9834ce14f6efb42b00e36054f2aff6c3188";
const owner = "ses_older";
async function olderFixture(cleanup: unknown, previewReplies = true) {
    const policy = { review: "session-references", personal: "trusted-single-owner", sessions: [owner], cleanup };
    vi.stubEnv("OPENCODE_INBOX_POLICY", JSON.stringify(policy));
    const host = createHost({ list: async () => view([]) });
    hosts.push(host);
    let data = emptyState();
    data.settings.sessions = [owner];
    data.since[owner] = 1;
    const now = Date.now();
    for (const [index, preview] of [
        "All tests passed.",
        "Pull request merged.",
        "Please confirm.",
        "New update.",
    ].entries()) {
        put(data, {
            source: owner,
            event: `reply:msg_${index}`,
            message: `msg_${index}`,
            kind: "reply",
            version: 1,
            at: now - (index === 3 ? 0 : 20 - index) * 86_400_000,
            preview,
        });
    }
    const location = { project: { id: "project" }, directory: "/synthetic" };
    const provider = vi.fn(() => {
        throw new Error("Forbidden provider access");
    });
    let failWrite = false;
    Object.assign(host.ctx.session, {
        get: async () => ({ id: owner, projectID: "project", location, title: "Private conversation" }),
    });
    Object.assign(host.ctx, {
        location,
        options: { cleanup: approval, previewReplies },
        experimental: { generate: { decisions: provider, text: provider } },
        model: { list: provider },
        storage: {
            get: async () => structuredClone(data),
            set: async (_: string, next: typeof data) => {
                if (failWrite) throw new Error("Temporary storage failure");
                data = structuredClone(next);
            },
        },
        rpc: { register: async () => ({ events: { emit: async () => {} } }) },
    });
    const stop = await plugin.setup(host.ctx);
    const current = () => host.created.at(-1)!;
    return {
        host,
        current,
        policy,
        items: () => data.items,
        setFailWrite: (value: boolean) => {
            failWrite = value;
        },
        provider,
        run: (text = "older") => host.run(text, owner),
        reply: async (answer: Record<string, unknown>) => {
            await host.reply(current().id, owner, answer);
            await flush();
            await flush();
        },
        stop: async () => {
            if (stop) await stop();
            assert.equal(provider.mock.calls.length, 0);
        },
    };
}

test("native older review uses a single unselected multiselect, returns inline Undo, and never opens a reply", async () => {
    const f = await olderFixture(approval);
    try {
        await f.run("");
        const shortcut = pageChoice(f.current(), "Review older replies");
        assert(f.items().every((item) => item.read === 0 && !item.archived));
        await f.reply({ item: shortcut });
        const form = f.current();
        const [field] = form.fields;
        assert.equal(form.fields.length, 1);
        assert.equal(field.type, "multiselect");
        assert.equal(field.required, true);
        assert.equal(field.default, undefined);
        assert.match(field.description!, /Archive selected/);
        assert.deepEqual(
            field.options!.map((o) => o.label),
            ["1. All tests passed.", "2. Pull request merged."],
        );
        assert.doesNotMatch(JSON.stringify(field), /Private conversation|msg_|ses_|item_|Please confirm/);
        assert(f.items().every((item) => item.read === 0 && !item.archived));
        await f.reply({ archive: ["2"] });
        assert.deepEqual(
            f.items().map((i) => i.archived),
            [false, true, false, false],
        );
        const result = f.current();
        assert.equal(result.fields[0].options![0].label, "Undo archive");
        await f.reply({ item: pageChoice(result, "Undo archive") });
        assert.deepEqual(
            f.host.created.map((form) => form.fields[0].key),
            ["item", "archive", "item", "item"],
        );
        assert(f.items().every((item) => item.read === 0 && !item.archived));
        assert.deepEqual(
            f.items().map((i) => i.edit ?? 0),
            [0, 2, 0, 0],
        );
        await f.host.emit("form.replied", { id: form.id, sessionID: owner, answer: { archive: ["1", "2"] } });
        assert(f.items().every((item) => !item.archived));
    } finally {
        await f.stop();
    }
});

test("failed Undo persistence leaves the original batch available until expiry", async () => {
    const f = await olderFixture(approval);
    try {
        await f.run();
        await f.reply({ archive: ["1", "2"] });
        f.setFailWrite(true);
        await f.reply({ item: pageChoice(f.current(), "Undo archive") });
        assert.deepEqual(
            f.items().map((item) => item.archived),
            [true, true, false, false],
        );
        f.setFailWrite(false);
        await f.run("");
        await f.reply({ item: pageChoice(f.current(), "Undo archive") });
        assert(f.items().every((item) => !item.archived && item.read === 0));
        assert(!optionValues(f.current()).includes("cleanup:undo"));
    } finally {
        await f.stop();
    }
});

test("Undo survives a failed refresh and uses its own five-minute window", async () => {
    vi.useFakeTimers();
    const f = await olderFixture(approval);
    try {
        await f.run();
        await vi.advanceTimersByTimeAsync(INBOX_FORM_TTL_MS - 1);
        f.host.failCreate = true;
        await f.reply({ archive: ["1"] });
        assert.equal(f.items()[0].archived, true);
        assert.equal(f.host.forms.size, 0);
        await vi.advanceTimersByTimeAsync(1000);
        f.host.failCreate = false;
        await f.run("");
        await f.reply({ item: pageChoice(f.current(), "Undo archive") });
        assert.equal(f.items()[0].archived, false);
        assert.equal(f.items()[0].read, 0);
        await f.run();
        await f.reply({ archive: ["1"] });
        await vi.advanceTimersByTimeAsync(INBOX_FORM_TTL_MS);
        await f.run("");
        assert(!optionValues(f.current()).includes("cleanup:undo"));
        assert(f.items()[1].archived);
    } finally {
        await f.stop();
    }
});

test("approval revoked during form preparation prevents publication", async () => {
    const f = await olderFixture(approval);
    try {
        let checks = 0;
        f.host.ctx.permission.list = async () => {
            if (++checks === 2)
                vi.stubEnv("OPENCODE_INBOX_POLICY", JSON.stringify({ ...f.policy, cleanup: undefined }));
            return [];
        };
        await f.run();
        assert(checks >= 2);
        assert(!JSON.stringify(f.host.created).includes("All tests passed"));
        assert(f.items().every((item) => !item.archived));
    } finally {
        await f.stop();
    }
});

test("cancellation, forged choices, real requests and operator revocation cannot archive", async () => {
    const f = await olderFixture(approval);
    try {
        await f.run();
        assert.equal(f.current().fields[0].key, "archive");
        await f.host.cancelForm(f.current().id, owner);
        for (const bad of [
            { archive: "1" },
            { archive: [] },
            { archive: ["1", "1"] },
            { archive: ["1", "3"] },
            { archive: ["1"], action: "read" },
        ]) {
            await f.run();
            await f.reply(bad);
        }
        await f.run();
        f.host.setPermissions([{ id: "real" }]);
        await f.reply({ archive: ["1"] });
        f.host.setPermissions([]);
        await f.run();
        vi.stubEnv("OPENCODE_INBOX_POLICY", JSON.stringify({ ...f.policy, cleanup: undefined }));
        await f.reply({ archive: ["1", "2"] });
        assert(f.items().every((item) => item.read === 0 && !item.archived && !item.edit));
    } finally {
        await f.stop();
    }
});

test("operator revocation after archive refuses Undo without changing read states", async () => {
    const f = await olderFixture(approval);
    try {
        await f.run();
        await f.reply({ archive: ["2", "1"] });
        const undo = pageChoice(f.current(), "Undo archive");
        vi.stubEnv("OPENCODE_INBOX_POLICY", JSON.stringify({ ...f.policy, sessions: [] }));
        await f.reply({ item: undo });
        assert.match(f.current().title, /Undo unavailable/);
        assert.deepEqual(
            f.items().map((i) => i.archived),
            [true, true, false, false],
        );
        assert(f.items().every((item) => item.read === 0));
    } finally {
        await f.stop();
    }
});

test("inactive cleanup ignores project approval, provider IDs and unavailable previews", async () => {
    for (const value of [undefined, "local/decision", "https://example.invalid", approval]) {
        const f = await olderFixture(value, value !== approval);
        try {
            await f.run("");
            assert(!optionValues(f.current()).includes("cleanup:older"));
            await f.run();
            assert.match(f.current().fields[0].description!, /off.*review manually/);
            assert(f.items().every((item) => item.read === 0 && !item.archived));
        } finally {
            await f.stop();
        }
    }
});

test("registers /inbox and opens a generic, content-free item form without a preview", async () => {
    const sensitive = { ...row({ id: "i1", group: "group-secret" }), text: "SECRET TEXT" };
    const { review, listCalls, changeCalls } = makeReview({ view: () => view([sensitive as Row]) });
    const host = await start(review);
    hosts.push(host);

    assert.equal(host.definition?.name, "inbox");
    assert.match(host.definition?.description ?? "", /Inbox/);
    assert.deepEqual(host.subscribeOptions[0]?.types, [
        "form.created",
        "form.replied",
        "form.cancelled",
        "permission.asked",
        "session.deleted",
    ]);

    await host.run("");
    assert.deepEqual(listCalls, [{ sessionID: "s1" }]);
    assert(!Object.hasOwn(listCalls[0] as object, "filter"));
    assert.equal(host.created.length, 1);
    const form = host.created[0] as FakeForm;
    assert.equal(form.metadata?.kind, "inbox");
    assert(form.id.startsWith(INBOX_FORM_PREFIX));
    assert.equal(form.fields.length, 1);
    assert.equal(form.fields[0]?.key, "item");
    assert.equal(form.fields[0]?.type, "string");
    assert.equal(form.fields[0]?.required, true);
    assert.equal(form.fields[0]?.default, undefined);
    assert.deepEqual(optionValues(form), ["i1"]);
    assert.equal(form.fields[0]?.options?.[0]?.label, "1. Reply");
    assert.equal(form.fields[0]?.options?.[0]?.description, "Unread · this conversation · LOCAL 1");
    const serialized = JSON.stringify(form);
    assert(!serialized.includes("SECRET"));
    assert(!serialized.includes("group-secret"));
    assert(!serialized.includes("session s1"));
    assert(serialized.includes("this conversation"));
    assert(serialized.includes("LOCAL 1"));
    assert.equal(changeCalls.length, 0);
});

test("one submitted selection reads the bound revision; Mark unread uses its exact post-read edit", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-01-02T00:00:00.000Z").getTime();
    vi.setSystemTime(now);
    let rows = [row({ id: "i1", revision: 2, edit: 5, unread: true })];
    const { review, changeCalls } = makeReview({
        view: ({ filter }) => view(filter === "all" ? rows : rows.filter((r) => r.unread)),
        change: async (_, change) => {
            rows = [{ ...rows[0], unread: change.op === "unread", edit: change.edit + 1 }];
            return true;
        },
    });
    const host = await start(review);
    hosts.push(host);

    await host.run("");
    const select = host.created[0] as FakeForm;
    assert.equal(select.fields[0].title, undefined);
    assert.match(select.fields[0].description!, /Open to mark read/);
    await host.reply(select.id, "s1", { item: "i1" });
    assert.deepEqual(changeCalls, [
        { sessionID: "s1", change: { id: "i1", revision: 2, edit: 5, op: "read" }, expiresAt: now + INBOX_FORM_TTL_MS },
    ]);

    const action = host.created[1] as FakeForm;
    assert.equal(action.metadata?.kind, "inbox");
    assert.deepEqual(optionValues(action), ["unread", "back", "save", "snooze", "archive", "done"]);
    assert.equal(action.fields[0]?.default, undefined);
    assert.equal(action.fields[0].description, "this conversation · LOCAL 1");
    assert(!host.forms.has(select.id));
    assert(host.forms.has(action.id));

    await host.reply(action.id, "s1", { action: "unread" });
    assert.deepEqual(changeCalls[1].change, { id: "i1", revision: 2, edit: 6, op: "unread" });
    assert.deepEqual(
        host.created.map((f) => f.fields[0].key),
        ["item", "action", "item"],
    );
    assert.match(host.created[2].fields[0].description!, /Marked unread/);
    assert.match(host.created[2].title, /1 item/);
    await host.cancelForm(host.created[2].id);
    await host.emit("form.replied", { id: select.id, sessionID: "s1", answer: { item: "i1" } });
    await host.emit("session.viewed", { sessionID: "s1", idle: now });
    await host.run();
    assert(rows[0].unread);
    assert.equal(changeCalls.length, 2);
});

test("listing, abandoning a pick, view events, replacement, expiry and malformed replies are passive", async () => {
    vi.useFakeTimers();
    const { review, changeCalls } = makeReview({ view: () => view([row({ id: "a" })]), change: async () => true });
    const host = await start(review);
    hosts.push(host);
    await host.run();
    const first = host.created[0];
    await host.emit("form.created", { form: first });
    await host.emit("session.viewed", { sessionID: "s1", idle: Date.now() });
    await host.emit("form.replied", { id: first.id, sessionID: "other", answer: { item: "a" } });
    await host.cancelForm(first.id);
    await host.reply(first.id, "s1", { item: "a" });
    await host.run();
    const replaced = host.created.at(-1)!;
    await host.run();
    await host.reply(replaced.id, "s1", { item: "a" });
    const expired = host.created.at(-1)!;
    await vi.advanceTimersByTimeAsync(INBOX_FORM_TTL_MS);
    await host.reply(expired.id, "s1", { item: "a" });
    for (const answer of [{ item: "a", action: "read" }, { item: "b" }, { item: ["a"] }, { item: "page:next" }]) {
        await host.run();
        await host.reply(host.created.at(-1)!.id, "s1", answer);
    }
    assert.deepEqual(changeCalls, []);
    assert(host.created.every((f) => f.fields[0].key === "item"));
});

test("a failed, withdrawn, blocked or stale detail never acknowledges the selection", async () => {
    for (const failure of [
        "create",
        "withdraw",
        "permission",
        "revise",
        "optOut",
        "lostTrust",
        "edit",
        "missing",
        "abort",
    ]) {
        const current = row({ id: "a", preview: "Hello" });
        let visible = true;
        let writable = true;
        const { review, changeCalls } = makeReview({
            view: () => view(visible ? [current] : [], { writable }),
            change: async () => true,
        });
        const { host, controller } = await startWithSignal(review);
        await host.run();
        const create = host.ctx.session.form.create;
        host.ctx.session.form.create = async (input) => {
            const result = await create(input);
            if (failure === "withdraw") host.forms.clear();
            if (failure === "permission") host.setPermissions([{ id: "real" }]);
            if (failure === "revise") current.revision++;
            if (failure === "edit") current.edit = 2;
            if (failure === "optOut") delete current.preview;
            if (failure === "lostTrust") writable = false;
            if (failure === "missing") visible = false;
            if (failure === "abort") controller.abort();
            return result;
        };
        host.failCreate = failure === "create";
        await host.reply(host.created[0].id, "s1", { item: "a" });
        assert.deepEqual(changeCalls, [], failure);
        assert.equal(host.forms.size, 0, failure);
    }
});

test("a dismissal or genuine request while waiting for the store wins; a quick submitted Mark unread is retained", async () => {
    for (const race of ["cancel", "permission", "form", "unread"]) {
        const current = row({ id: "a" });
        const committed: string[] = [];
        let resume!: () => void;
        const locked = new Promise<void>((resolve) => {
            resume = resolve;
        });
        let waiting = false;
        const { host } = await startWithSignal({
            list: async () => view([{ ...current }]),
            change: async (_, change, _expiresAt, canCommit) => {
                waiting = true;
                await locked;
                if (canCommit && !(await canCommit())) return false;
                assert.equal(change.edit, current.edit);
                committed.push(change.op);
                current.unread = change.op === "unread";
                current.edit = current.edit! + 1;
                return true;
            },
        });
        await host.run();
        await host.reply(host.created[0].id, "s1", { item: "a" });
        assert(waiting);
        const detail = host.created[1];
        if (race === "cancel") await host.cancelForm(detail.id);
        if (race === "permission") host.setPermissions([{ id: "real" }]);
        if (race === "form") host.forms.set("real", { id: "real", sessionID: "s1", title: "Genuine", fields: [] });
        if (race === "unread") await host.reply(detail.id, "s1", { action: "unread" });
        resume();
        await flush();
        assert.deepEqual(committed, race === "unread" ? ["read", "unread"] : [], race);
        assert(current.unread);
        assert(!host.forms.has(detail.id));
        if (race === "form") assert(host.forms.has("real"));
    }
});

test("an unrelated read removes Next from Unread without taking away the current item's controls", async () => {
    const current = row({ id: "a" });
    const next = row({ id: "b" });
    const { review, changeCalls } = makeReview({
        view: ({ filter }) => view(filter === "all" ? [current, next] : [current, ...(next.unread ? [next] : [])]),
        change: async () => true,
    });
    const host = createHost(review);
    hosts.push(host);
    const invalidate = await registerCommands(host.ctx, review, new AbortController().signal, testDisplay);
    await host.run("first unread");
    const detail = host.created[0];
    next.unread = false;
    next.edit = 1;
    await invalidate!();
    assert(host.forms.has(detail.id));
    await host.reply(detail.id, "s1", { action: "next" });
    assert.deepEqual(changeCalls, []);
});

test("Next opens only the named row, stays ordered through removals and never resolves a decision", async () => {
    const a = row({ id: "a", action: "manual" });
    const b = row({ id: "b", at: 42 });
    const c = row({ id: "c", kind: "request", action: "permission", source: "s2" });
    const rows = [a, b, c];
    const { review, changeCalls } = makeReview({
        view: ({ filter }) => view(rows.filter((r) => filter === "all" || r.unread || r.action)),
        change: async (_, change) => {
            const item = rows.find((r) => r.id === change.id)!;
            item.edit = change.edit + 1;
            item.unread = false;
            return true;
        },
    });
    const host = await start(review);
    hosts.push(host);
    await host.run();
    await host.reply(host.created[0].id, "s1", { item: "a" });
    const first = host.created.at(-1)!;
    assert(optionValues(first).includes("resolve"));
    assert.match(first.fields[0].options!.find((o) => o.value === "next")!.description!, /LOCAL 42/);
    rows.splice(1, 0, row({ id: "arrival" }));
    await host.reply(first.id, "s1", { action: "next" });
    assert(!b.unread);
    assert(c.unread);
    await host.reply(host.created.at(-1)!.id, "s1", { action: "next" });
    const last = host.created.at(-1)!;
    assert(!optionValues(last).includes("next"));
    assert(!optionValues(last).includes("resolve"));
    assert.match(last.fields[0].description!, /source conversation/);
    await host.reply(last.id, "s1", { action: "back" });
    assert.deepEqual(optionValues(host.created.at(-1)!), ["a", "arrival", "c"]);
    assert.deepEqual(
        changeCalls.map((c) => [c.change.id, c.change.op]),
        [
            ["a", "read"],
            ["b", "read"],
            ["c", "read"],
        ],
    );
    assert.equal(a.action, "manual");
    assert.equal(c.action, "permission");
});

test("stale Next and partial-scope or untrusted selections have no read authority", async () => {
    for (const writable of [true, false]) {
        const rows = [row({ id: "hidden", edit: undefined }), row({ id: "other" })];
        const { review, changeCalls } = makeReview({ view: () => view(rows, { writable }), change: async () => true });
        const host = await start(review);
        hosts.push(host);
        await host.run();
        await host.reply(host.created[0].id, "s1", { item: writable ? "hidden" : "other" });
        const detail = host.created.at(-1)!;
        assert.match(detail.fields[0].description!, /read-only/);
        rows[1].revision++;
        await host.reply(detail.id, "s1", { action: "next" });
        assert.deepEqual(changeCalls, []);
        assert.equal(host.forms.size, 0);
    }
});

test("concurrent desktop edit wins the open race; a late submit cannot replace the winning receipt", async () => {
    for (const winner of ["undo", "reply", "save"]) {
        const current = row({ id: "a" });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { review, changeCalls } = makeReview({
            view: () => view([{ ...current }]),
            change: async (_, change) => {
                await gate;
                if (change.revision !== current.revision || change.edit !== current.edit) return false;
                current.unread = false;
                return true;
            },
        });
        const host = await start(review);
        hosts.push(host);
        await host.run();
        await host.reply(host.created[0].id, "s1", { item: "a" });
        assert.equal(changeCalls.length, 1);
        const detail = host.created[1];
        if (winner === "reply") current.revision++;
        else if (winner === "undo") current.edit = 2;
        else {
            current.saved = true;
            current.edit = 1;
        }
        release();
        await flush();
        assert(!host.forms.has(detail.id));
        await host.reply(detail.id, "s1", { action: "unread" });
        assert.equal(changeCalls.length, 1);
        assert(current.unread);
    }
});

test("Back after the final unread closes without a status form; a newer reply remains unread", async () => {
    const current = row({ id: "a" });
    const { review, changeCalls } = makeReview({
        view: ({ filter }) => view(filter === "all" || current.unread ? [current] : []),
        change: async (_, change) => {
            current.unread = false;
            current.edit = change.edit + 1;
            return true;
        },
    });
    const host = await start(review);
    hosts.push(host);
    await host.run("unread");
    await host.reply(host.created[0].id, "s1", { item: "a" });
    await host.reply(host.created[1].id, "s1", { action: "back" });
    assert.equal(host.forms.size, 0);
    assert.equal(host.created.length, 2);
    await host.run("all");
    await host.reply(host.created.at(-1)!.id, "s1", { item: "a" });
    current.revision++;
    current.unread = true;
    await host.reply(host.created.at(-1)!.id, "s1", { action: "save" });
    assert.equal(changeCalls.length, 1);
    assert(current.unread);
});

test("cancelling a confirmation leaves the item unchanged", async () => {
    const rows = [row({ id: "i1", revision: 2, edit: 5, unread: true })];
    const { review, changeCalls } = makeReview({ view: () => view(rows), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    await host.run("first");
    const action = host.created[0] as FakeForm;
    await host.reply(action.id, "s1", { action: "archive" });
    const confirm = host.created.at(-1) as FakeForm;
    assert.equal(confirm.fields[0]?.key, "confirm");
    await host.reply(confirm.id, "s1", { confirm: "cancel" });
    assert.equal(changeCalls.length, 0);
    assert.equal(host.forms.size, 0);

    await host.reply(confirm.id, "s1", { confirm: "confirm" });
    assert.equal(changeCalls.length, 0, "a settled confirmation cannot replay");
});

test("forms use verified conversation names and localized item times without raw IDs", async () => {
    const rows = [row({ id: "i1", source: "ses_source", revision: 2, edit: 5, unread: false, at: 12345 })];
    const names = { ses_source: "Project planning", ses_hidden: "Never show" };
    const { review, changeCalls } = makeReview({
        view: () => view(rows, { names }),
        change: async () => true,
    });
    const host = await start(review);
    hosts.push(host);

    await host.run("", "s1");
    const select = host.created[0] as FakeForm;
    const label = select.fields[0]?.options?.[0]?.description ?? "";
    assert.match(label, /Project planning/);
    assert.match(label, /LOCAL 12345/);
    assert.doesNotMatch(label, /ses_source|ses_hidden|Never show|1970-01-01/);
    assert.doesNotMatch(JSON.stringify(select), /ses_source|ses_hidden|Never show/);

    await host.reply(select.id, "s1", { item: "i1" });
    const action = host.created.at(-1) as FakeForm;
    assert.match(action.fields[0]?.description ?? "", /Project planning · LOCAL 12345/);
    assert.doesNotMatch(JSON.stringify(action), /ses_source|Never show/);
    await host.reply(action.id, "s1", { action: "archive" });
    const confirm = host.created.at(-1) as FakeForm;
    assert.equal(confirm.fields[0]?.key, "confirm");
    assert.match(confirm.fields[0]?.description ?? "", /Project planning · LOCAL 12345/);
    assert.doesNotMatch(JSON.stringify(confirm), /ses_source|Never show/);
    assert.equal(changeCalls.length, 0);
});

test("subscription forms name the authorized current conversation when available", async () => {
    const subscriptions: Subscriptions = { revision: "sub-1", sessions: [], excluded: [], autoSubscribe: false };
    const { review } = makeReview({
        view: () => view([], { enabled: false, subscriptions, names: { s1: "Inbox triage", s2: "Never show" } }),
        subscription: async () => true,
    });
    const host = await start(review);
    hosts.push(host);
    await host.run("enable");
    const form = host.created.at(-1) as FakeForm;
    assert.match(form.fields[0]?.description ?? "", /Enable catch-up for Inbox triage\?/);
    assert.doesNotMatch(JSON.stringify({ title: form.title, fields: form.fields }), /s1|s2|Never show/);
});

test("manual follow-ups bind revision and edit; real requests cannot be resolved in Inbox", async () => {
    let manual = row({ id: "i1", revision: 2, edit: 3, action: "manual", unread: true });
    const { review, changeCalls } = makeReview({ view: () => view([manual]), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    await host.run("first");
    const first = host.created[0] as FakeForm;
    const firstOptions = optionValues(first);
    for (const value of ["read", "resolve", "save", "snooze", "archive", "done"]) {
        assert(firstOptions.includes(value));
    }

    manual = row({ id: "i1", revision: 3, edit: 4, action: "manual", unread: true });
    await host.reply(first.id, "s1", { action: "resolve" });
    assert.equal(changeCalls.length, 0);
    assert.equal(host.created.length, 1);

    await host.run("first");
    const fresh = host.created[1] as FakeForm;
    await host.reply(fresh.id, "s1", { action: "resolve" });
    assert.equal(changeCalls.length, 0);
    const confirm = host.created.at(-1) as FakeForm;
    assert.equal(confirm.fields[0]?.key, "confirm");
    await host.reply(confirm.id, "s1", { confirm: "confirm" });
    assert.equal(changeCalls.length, 1);
    assert.equal(changeCalls[0]?.sessionID, "s1");
    assert.deepEqual(changeCalls[0]?.change, { id: "i1", revision: 3, edit: 4, op: "resolve" });
    assert.equal(typeof changeCalls[0]?.expiresAt, "number");
    const result = host.created.at(-1) as FakeForm;
    assert.equal(result.fields[0]?.key, "item");
    await host.cancelForm(result.id);

    const request = row({ id: "r1", revision: 1, edit: 0, kind: "request", action: "permission", unread: true });
    const second = makeReview({ view: () => view([request]), change: async () => true });
    const other = await start(second.review);
    hosts.push(other);
    await other.run("first");
    const requestForm = other.created[0] as FakeForm;
    const requestOptions = optionValues(requestForm);
    assert(requestOptions.includes("read"));
    assert(requestOptions.includes("done"));
    assert(!requestOptions.includes("resolve"));
    assert(!requestOptions.includes("reopen"));
    assert.match(requestForm.fields[0]?.description ?? "", /Answer this request in its source conversation/);

    await other.reply(requestForm.id, "s1", { action: "resolve" });
    assert.equal(second.changeCalls.length, 0);

    await other.run("first");
    const requestReadForm = other.created.at(-1) as FakeForm;
    await other.reply(requestReadForm.id, "s1", { action: "read" });
    assert.equal(other.created.at(-1)!.fields[0].key, "item");
    assert.equal(second.changeCalls.length, 1);
    assert.equal(second.changeCalls[0]?.change.op, "read");
});

test("filter form lists all views and opens the selected filter without changing an item", async () => {
    const { review, listCalls, changeCalls } = makeReview({
        view: (query) => view([row({ id: query.filter === "unread" ? "u1" : "r1" })]),
    });
    const host = await start(review);
    hosts.push(host);

    await host.run("filter");
    const filterForm = host.created[0] as FakeForm;
    assert.equal(filterForm.metadata?.kind, "inbox");
    assert.equal(filterForm.fields[0]?.key, "filter");
    assert.deepEqual(optionValues(filterForm), ["review", "unread", "actions", "saved", "archived", "snoozed", "all"]);
    assert.equal(listCalls.length, 0);

    await host.reply(filterForm.id, "s1", { filter: "unread" });
    assert.deepEqual(listCalls, [{ sessionID: "s1", filter: "unread" }]);
    assert.equal(host.created.length, 2);
    const select = host.created[1] as FakeForm;
    assert.match(select.title, /Unread/);
    assert.deepEqual(optionValues(select), ["u1"]);
    assert.equal(changeCalls.length, 0);

    await host.emit("form.replied", { id: filterForm.id, sessionID: "s1", answer: { filter: "saved" } });
    assert.equal(host.created.length, 2);
    assert.equal(listCalls.length, 1);
});

function pageChoice(form: FakeForm, label: string) {
    const option = form.fields[0].options?.find((option) => option.label === label);
    assert(option, `Expected ${label} in ${form.title}`);
    return option.value;
}

propTest(
    "following Next page visits each original reply once even as new replies arrive",
    property(gen.int({ min: 1, max: 100 }), gen.bool(), async (size, arrivals) => {
        const rows = Array.from({ length: size }, (_, i) => row({ id: `item_${i}` }));
        const expected = rows.map((r) => r.id);
        const { review, changeCalls } = makeReview({ view: () => view(rows), change: async () => true });
        const host = createHost(review);
        const controller = new AbortController();
        try {
            await registerCommands(host.ctx, review, controller.signal, testDisplay);
            await host.run("all");
            const visited: string[] = [];
            for (;;) {
                const form = host.created.at(-1)!;
                const options = form.fields[0].options!;
                assert(options.length <= 20 && host.forms.size === 1);
                const items = options.filter((o) => o.value.startsWith("item_"));
                assert(items.length > 0);
                visited.push(...items.map((o) => o.value));
                assert(visited.length <= size);
                const next = options.find((o) => o.label === "Next page");
                if (!next) break;
                if (arrivals) rows.unshift(row({ id: `item_new_${visited.length}` }));
                await host.reply(form.id, "s1", { item: next.value });
            }
            assert.deepEqual(visited, expected);
            assert.deepEqual(changeCalls, []);
        } finally {
            controller.abort();
            await flush();
        }
    }).example([21, true]),
);

test("page through every filtered choice in both directions without changing any item", async () => {
    for (const filter of ["review", "unread", "actions", "saved", "snoozed", "archived", "all"]) {
        const rows = Array.from({ length: 45 }, (_, i) =>
            row({ id: `item_${i}`, action: filter === "actions" ? "permission" : undefined }),
        );
        const { review, changeCalls, listCalls } = makeReview({ view: () => view(rows), change: async () => true });
        const host = await start(review);
        hosts.push(host);
        await host.run(filter);
        const pages: string[][] = [];
        for (let page = 0; page < 3; page++) {
            const form = host.created.at(-1)!;
            assert.equal(host.forms.size, 1);
            assert.equal(form.fields[0].default, undefined);
            assert(optionValues(form).length <= 20);
            const items = optionValues(form).filter((value) => value.startsWith("item_"));
            pages.push(items);
            assert.match(form.fields[0].description!, /of 45/);
            if (page < 2) await host.reply(form.id, "s1", { item: pageChoice(form, "Next page") });
        }
        assert.deepEqual(
            pages.flat(),
            rows.map((r) => r.id),
        );
        for (const page of [1, 0]) {
            const form = host.created.at(-1)!;
            await host.reply(form.id, "s1", { item: pageChoice(form, "Previous page") });
            assert.deepEqual(
                optionValues(host.created.at(-1)!).filter((v) => v.startsWith("item_")),
                pages[page],
            );
        }
        assert(listCalls.every((query) => query.filter === filter));
        assert.deepEqual(changeCalls, []);
    }
});

test("paging follows the displayed boundary across unrelated changes and binds actions to the later row", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => row({ id: `item_${i}`, saved: true, edit: i, unread: false }));
    const { review, changeCalls } = makeReview({
        view: () => view(rows),
        change: async (_, change) => {
            rows.splice(
                rows.findIndex((r) => r.id === change.id),
                1,
            );
            return true;
        },
    });
    const host = await start(review);
    hosts.push(host);
    await host.run("saved");
    const first = host.created[0];
    rows.unshift(row({ id: "new", saved: true }));
    await host.reply(first.id, "s1", { item: pageChoice(first, "Next page") });
    const second = host.created.at(-1)!;
    assert(optionValues(second).includes("item_18"));
    assert(!optionValues(second).includes("item_17"));
    await host.reply(second.id, "s1", { item: "item_18" });
    const action = host.created.at(-1)!;
    await host.reply(action.id, "s1", { action: pageChoice(action, "Back to Saved") });
    assert(optionValues(host.created.at(-1)!).includes("item_20"));
    await host.reply(host.created.at(-1)!.id, "s1", { item: "item_18" });
    rows.shift(); // An unrelated removal above the page while reviewing its first item.
    const unsave = host.created.at(-1)!;
    assert.equal(changeCalls.length, 0);
    await host.reply(unsave.id, "s1", { action: "unsave" });
    assert.deepEqual(
        changeCalls.map((c) => c.change),
        [{ id: "item_18", revision: 1, edit: 18, op: "unsave" }],
    );
    const result = host.created.at(-1)!;
    assert.equal(result.fields[0].key, "item");
    assert(!optionValues(host.created.at(-1)!).includes("item_18"));
    assert.equal(optionValues(host.created.at(-1)!)[0], "item_19");
    await host.reply(unsave.id, "s1", { action: "unsave" });
    assert.equal(changeCalls.length, 1);
});

test("later pages recheck visibility, permissions and edits; stale or forged navigation has no authority", async () => {
    const rows = Array.from({ length: 21 }, (_, i) => row({ id: `item_${i}`, preview: `Excerpt ${i}` }));
    let enabled = true;
    const { review, changeCalls } = makeReview({ view: () => view(rows, { enabled }), change: async () => true });
    const host = await start(review);
    hosts.push(host);
    async function next() {
        const form = host.created.at(-1)!;
        await host.reply(form.id, "s1", { item: pageChoice(form, "Next page") });
    }
    await host.run("all");
    assert.doesNotMatch(JSON.stringify(host.created[0]), /Excerpt 20/);
    await host.reply(host.created[0].id, "s1", { item: "item_20" });
    assert.equal(host.forms.size, 0);
    await host.run("all");
    await next();
    const page = host.created.at(-1)!;
    rows[20].edit = 1;
    await host.reply(page.id, "s1", { item: "item_20" });
    assert.equal(host.forms.size, 0);
    await host.run("all");
    host.setPermissions([{}]);
    await next();
    assert.equal(host.forms.size, 0);
    host.setPermissions([]);
    await host.run("all");
    enabled = false;
    await next();
    assert.doesNotMatch(JSON.stringify(host.created.at(-1)), /Excerpt/);
    assert.deepEqual(changeCalls, []);
});

test("first and next step through a filter and wrap without writing", async () => {
    const rows = [row({ id: "a" }), row({ id: "b" }), row({ id: "c" })];
    const { review, listCalls, changeCalls } = makeReview({ view: () => view(rows), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    for (let index = 0; index < 5; index++) {
        if (index === 0) await host.run("first unread");
        else await host.run("next unread");
        if (index === 0) assert.deepEqual(listCalls.at(-1), { sessionID: "s1", filter: "unread" });
        const action = host.created.at(-1) as FakeForm;
        assert.equal(action.fields[0]?.key, "action");
        const before = changeCalls.length;
        assert.equal(before, index);
        await host.reply(action.id, "s1", { action: "read" });
        assert.equal(changeCalls.length, before + 1);
    }
    assert.deepEqual(
        changeCalls.map((entry) => entry.change.id),
        ["a", "b", "c", "a", "b"],
    );
    assert(changeCalls.every((entry) => entry.change.edit === 0));
});

test("without review.change Inbox is read-only and never offers or accepts a write", async () => {
    const { review, changeCalls } = makeReview({ view: () => view([row({ id: "i1", action: "manual" })]) });
    const host = await start(review);
    hosts.push(host);

    await host.run("first");
    const action = host.created[0] as FakeForm;
    assert.deepEqual(optionValues(action), ["back", "done"]);
    assert.match(action.fields[0]?.description ?? "", /read-only/);
    assert(!JSON.stringify(action).includes("Mark read"));
    assert(!JSON.stringify(action).includes("Resolve follow-up"));

    await host.reply(action.id, "s1", { action: "read" });
    assert.equal(changeCalls.length, 0);
    assert.equal(host.created.length, 1);
});

test("reversible controls submit bound revision and edit; snooze lasts one hour; no approval changes", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-01-03T00:00:00.000Z").getTime();
    vi.setSystemTime(now);
    let rows: TestRow[] = [];
    const { review, changeCalls } = makeReview({ view: () => view(rows), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    const cases: Array<{ item: TestRow; op: string; snooze?: boolean }> = [
        { item: row({ id: "c1", revision: 4, edit: 11, unread: true }), op: "read" },
        { item: row({ id: "c2", revision: 4, edit: 12, unread: false }), op: "unread" },
        { item: row({ id: "c3", revision: 4, edit: 13, saved: false }), op: "save" },
        { item: row({ id: "c4", revision: 4, edit: 14, saved: true }), op: "unsave" },
        { item: row({ id: "c5", revision: 4, edit: 15, snooze: 0 }), op: "snooze", snooze: true },
        { item: row({ id: "c6", revision: 4, edit: 16, snooze: now + 60_000 }), op: "unsnooze" },
        { item: row({ id: "c7", revision: 4, edit: 17, archived: false }), op: "archive" },
        { item: row({ id: "c8", revision: 4, edit: 18, archived: true }), op: "restore" },
        { item: row({ id: "c9", revision: 4, edit: 19, action: "manual", unread: false }), op: "resolve" },
        { item: row({ id: "c10", revision: 4, edit: 20, resolved: true, unread: false }), op: "reopen" },
    ];

    for (const [index, { item, op, snooze }] of cases.entries()) {
        rows = [item];
        await host.run("first");
        const form = host.created.at(-1) as FakeForm;
        const options = optionValues(form);
        assert(options.includes(op), `option ${op} missing from ${options.join(",")}`);
        assert.equal(options.includes("resolve"), op === "resolve");
        assert.equal(options.includes("reopen"), op === "reopen");
        await host.reply(form.id, "s1", { action: op });
        if (["archive", "resolve", "reopen"].includes(op)) {
            assert.equal(changeCalls.length, index);
            const confirm = host.created.at(-1)!;
            assert.equal(confirm.fields[0].key, "confirm");
            await host.reply(confirm.id, "s1", { confirm: "confirm" });
        }
        assert.equal(host.created.at(-1)!.fields[0].key, "item");

        const call = changeCalls.at(-1);
        assert(call);
        assert.equal(changeCalls.length, index + 1);
        assert.equal(call.sessionID, "s1");
        assert.equal(call.expiresAt, now + INBOX_FORM_TTL_MS);
        const expected: TestChange = {
            id: item.id,
            revision: item.revision,
            edit: item.edit as number,
            op,
        };
        if (snooze) expected.until = now + INBOX_SNOOZE_MS;
        assert.deepEqual(call.change, expected);
    }
    assert.equal(changeCalls.length, cases.length);

    const approval = row({
        id: "r1",
        revision: 2,
        edit: 21,
        kind: "request",
        action: "permission",
        resolved: true,
    });
    rows = [approval];
    await host.run("first");
    const approvalForm = host.created.at(-1) as FakeForm;
    const approvalOptions = optionValues(approvalForm);
    assert(!approvalOptions.includes("resolve"));
    assert(!approvalOptions.includes("reopen"));
    const before = changeCalls.length;
    await host.reply(approvalForm.id, "s1", { action: "reopen" });
    assert.equal(changeCalls.length, before);
});

test("writes require review.change, view.writable true, and a valid non-negative integer edit", async () => {
    const cases: Array<{ extra?: Partial<TestView>; edit?: unknown; withChange: boolean }> = [
        { extra: { writable: false }, edit: 4, withChange: true },
        { extra: { writable: undefined }, edit: 4, withChange: true },
        { edit: undefined, withChange: true },
        { edit: -1, withChange: true },
        { edit: 1.5, withChange: true },
        { edit: Number.NaN, withChange: true },
        { edit: "4", withChange: true },
        { edit: 4, withChange: false },
    ];

    for (const [index, entry] of cases.entries()) {
        const current = row({ id: `g${index}` });
        if (Object.hasOwn(entry, "edit")) (current as { edit?: number }).edit = entry.edit as number;
        const harness = makeReview({
            view: () => view([current], entry.extra),
            ...(entry.withChange ? { change: async () => true } : {}),
        });
        const host = await start(harness.review);
        hosts.push(host);
        await host.run("first");
        const form = host.created[0] as FakeForm;
        assert.deepEqual(optionValues(form), ["back", "done"]);
        assert.match(form.fields[0]?.description ?? "", /read-only/);
        await host.reply(form.id, "s1", { action: "read" });
        assert.equal(harness.changeCalls.length, 0);
        host.abort();
        await flush();
    }
});

test("forged and state-invalid actions are rejected without writing", async () => {
    const rows = [row({ id: "i1", revision: 2, edit: 5, unread: true, saved: true })];
    const { review, changeCalls } = makeReview({ view: () => view(rows), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    await host.run("first");
    const first = host.created[0] as FakeForm;
    const options = optionValues(first);
    assert(options.includes("unsave"));
    assert(!options.includes("save"));
    assert(!options.includes("unread"));
    assert(!options.includes("resolve"));
    assert(!options.includes("reopen"));
    for (const forged of ["save", "unread", "resolve", "reopen", "bogus"]) {
        await host.run("first");
        const form = host.created.at(-1) as FakeForm;
        await host.reply(form.id, "s1", { action: forged });
    }
    assert.equal(changeCalls.length, 0);

    await host.run("first");
    const valid = host.created.at(-1) as FakeForm;
    await host.reply(valid.id, "s1", { action: "unsave" });
    assert.equal(changeCalls.length, 1);
    assert.deepEqual(changeCalls[0]?.change, { id: "i1", revision: 2, edit: 5, op: "unsave" });
});

test("stale revision, edit, writability change, or missing row rejects the committed action", async () => {
    const base = row({ id: "i1", revision: 2, edit: 5, unread: true });
    let current: TestRow | undefined = base;
    let writableView = true;
    const { review, changeCalls } = makeReview({
        view: () => view(current ? [current] : [], { writable: writableView }),
        change: async () => true,
    });
    const host = await start(review);
    hosts.push(host);

    // Changes between the selection/action forms and the action reply never reach confirmation.
    const actionStale: Array<() => void> = [
        () => {
            current = { ...base, revision: 3, edit: 6 };
        },
        () => {
            current = { ...base, revision: 2, edit: 6 };
        },
        () => {
            current = base;
            writableView = false;
        },
        () => {
            current = undefined;
        },
    ];
    for (const mutate of actionStale) {
        current = base;
        writableView = true;
        await host.run("first");
        const form = host.created.at(-1) as FakeForm;
        mutate();
        const before = host.created.length;
        await host.reply(form.id, "s1", { action: "read" });
        assert.equal(changeCalls.length, 0);
        assert.equal(host.created.length, before);
    }

    // Changes between action selection and explicit confirmation are also rejected.
    const confirmStale = actionStale.slice();
    for (const mutate of confirmStale) {
        current = base;
        writableView = true;
        await host.run("first");
        const form = host.created.at(-1) as FakeForm;
        await host.reply(form.id, "s1", { action: "archive" });
        const confirm = host.created.at(-1) as FakeForm;
        assert.equal(confirm.fields[0]?.key, "confirm");
        mutate();
        await host.reply(confirm.id, "s1", { confirm: "confirm" });
        assert.equal(changeCalls.length, 0);
    }

    current = base;
    writableView = true;
    await host.run("first");
    const form = host.created.at(-1) as FakeForm;
    await host.reply(form.id, "s1", { action: "read" });
    assert.equal(changeCalls.length, 1);
    assert.deepEqual(changeCalls[0]?.change, { id: "i1", revision: 2, edit: 5, op: "read" });
});

test("genuine pending requests are never cancelled or crowded out by Inbox", async () => {
    const genuine: FakeForm = {
        id: "frm_question",
        sessionID: "s1",
        title: "Question",
        metadata: { kind: "question" },
        fields: [],
    };
    const { review } = makeReview({ view: () => view([row({ id: "i1" })]), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    host.forms.set(genuine.id, genuine);
    await host.run("");
    assert.equal(host.created.length, 0);
    assert(host.forms.has(genuine.id));
    assert(!host.cancelled.includes(genuine.id));

    host.forms.delete(genuine.id);
    await host.run("");
    const own = host.created[0] as FakeForm;
    host.forms.set(genuine.id, genuine);
    await host.run("first");
    assert(host.forms.has(own.id));
    assert(!host.cancelled.includes(own.id));
    assert(host.forms.has(genuine.id));
    assert(!host.cancelled.includes(genuine.id));
});

test("only in-memory bound Inbox forms are replaced; untracked forms and pending permissions block", async () => {
    const stale: FakeForm = {
        id: `${INBOX_FORM_PREFIX}old`,
        sessionID: "s1",
        title: "Inbox",
        metadata: { kind: "inbox" },
        fields: [],
    };
    const other: FakeForm = {
        id: "frm_inbox_other_session",
        sessionID: "s2",
        title: "Inbox",
        metadata: { kind: "inbox" },
        fields: [],
    };
    const { review } = makeReview({ view: () => view([row({ id: "i1" })]), change: async () => true });
    const host = await start(review, [stale, other]);
    hosts.push(host);

    await host.run("");
    assert(!host.cancelled.includes(stale.id));
    assert(host.forms.has(stale.id));
    assert.equal(host.created.length, 0);

    host.forms.delete(stale.id);
    await host.run("");
    const own = host.created[0] as FakeForm;
    await host.run("first");
    const replacement = host.created[1] as FakeForm;
    assert(host.cancelled.includes(own.id));
    assert(!host.forms.has(own.id));
    assert(host.forms.has(replacement.id));
    assert(host.forms.has(other.id));
    assert(!host.cancelled.includes(other.id));

    host.setPermissions([{ id: "perm1", sessionID: "s1" }]);
    await host.run("first");
    assert(host.forms.has(replacement.id));
    assert(!host.cancelled.includes(replacement.id));
    assert.equal(host.created.length, 2);
});

test("a new genuine permission or form cancels only Inbox's own pending form", async () => {
    const { review } = makeReview({ view: () => view([row({ id: "i1" })]), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    await host.run("");
    const first = host.created[0] as FakeForm;
    const genuine: FakeForm = {
        id: "frm_question",
        sessionID: "s1",
        title: "Question",
        metadata: { kind: "question" },
        fields: [],
    };
    host.forms.set(genuine.id, genuine);
    await host.emit("form.created", { form: { id: genuine.id, sessionID: "s1", metadata: genuine.metadata } });
    assert(host.cancelled.includes(first.id));
    assert(!host.forms.has(first.id));
    assert(host.forms.has(genuine.id));
    assert(!host.cancelled.includes(genuine.id));

    host.forms.delete(genuine.id);
    await host.run("");
    const second = host.created.at(-1) as FakeForm;
    await host.emit("form.created", { form: { id: second.id, sessionID: "s1", metadata: second.metadata } });
    assert(host.forms.has(second.id));
    assert(!host.cancelled.includes(second.id));

    await host.emit("permission.asked", { id: "perm1", sessionID: "s1", action: "bash", resources: [] });
    assert(host.cancelled.includes(second.id));
    assert(!host.forms.has(second.id));
});

test("cancelled, wrong-session, replayed, and expired forms cannot change state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { review, changeCalls } = makeReview({
        view: () => view([row({ id: "i1", revision: 4 })]),
        change: async () => true,
    });
    const host = await start(review);
    hosts.push(host);

    await host.run("first");
    const cancelled = host.created[0] as FakeForm;
    await host.emit("form.replied", { id: cancelled.id, sessionID: "s2", answer: { action: "read" } });
    assert(host.forms.has(cancelled.id));
    assert.equal(changeCalls.length, 0);
    await host.emit("form.cancelled", { id: cancelled.id, sessionID: "s2" });
    assert(host.forms.has(cancelled.id));
    await host.cancelForm(cancelled.id);
    await host.emit("form.replied", { id: cancelled.id, sessionID: "s1", answer: { action: "read" } });
    assert.equal(changeCalls.length, 0);

    await host.run("first");
    const expired = host.created[1] as FakeForm;
    vi.setSystemTime(Date.now() + INBOX_FORM_TTL_MS + 1);
    await host.reply(expired.id, "s1", { action: "read" });
    assert.equal(changeCalls.length, 0);

    vi.setSystemTime(new Date("2026-01-01T00:10:00.000Z"));
    await host.run("first");
    const timed = host.created[2] as FakeForm;
    assert(host.forms.has(timed.id));
    await vi.advanceTimersByTimeAsync(INBOX_FORM_TTL_MS);
    assert(!host.forms.has(timed.id));
    assert(host.cancelled.includes(timed.id));
    await host.reply(timed.id, "s1", { action: "read" });
    assert.equal(changeCalls.length, 0);

    vi.setSystemTime(new Date("2026-01-01T00:20:00.000Z"));
    await host.run("first");
    const replay = host.created.at(-1) as FakeForm;
    await host.reply(replay.id, "s1", { action: "archive" });
    await host.emit("form.replied", { id: replay.id, sessionID: "s1", answer: { action: "save" } });
    const confirm = host.created.at(-1) as FakeForm;
    assert.equal(confirm.fields[0]?.key, "confirm");
    assert.equal(changeCalls.length, 0);
    await host.reply(confirm.id, "s1", { confirm: "confirm" });
    await host.emit("form.replied", { id: confirm.id, sessionID: "s1", answer: { confirm: "confirm" } });
    assert.equal(changeCalls.length, 1);
    assert.equal(changeCalls[0]?.change.op, "archive");
});

test("session deletion cleans only that session's Inbox forms", async () => {
    const { review } = makeReview({ view: () => view([row({ id: "i1", source: "s1" })]), change: async () => true });
    const host = await start(review);
    hosts.push(host);

    await host.run("first", "s1");
    await host.run("first", "s2");
    const one = host.created[0] as FakeForm;
    const two = host.created[1] as FakeForm;
    assert.equal(one.sessionID, "s1");
    assert.equal(two.sessionID, "s2");

    await host.emit("session.deleted", { sessionID: "s1" });
    assert(!host.forms.has(one.id));
    assert(host.cancelled.includes(one.id));
    assert(host.forms.has(two.id));
    assert(!host.cancelled.includes(two.id));
});

test("abort cancels pending Inbox forms and disposes the command registration", async () => {
    const { review } = makeReview({ view: () => view([row({ id: "i1" })]), change: async () => true });
    const { host, controller } = await startWithSignal(review);
    await host.run("");
    const form = host.created[0] as FakeForm;
    assert(host.forms.has(form.id));

    controller.abort();
    await flush();
    assert(!host.forms.has(form.id));
    assert(host.cancelled.includes(form.id));
    assert.equal(host.commandDisposed, true);
    await assert.rejects(host.run(""), /unavailable/);
});

test("errors are generic, cleanup completes, and the watcher stays alive", async () => {
    let failView = true;
    const throwing = makeReview({
        view: () => {
            if (failView) throw new Error("SECRET private failure");
            return view([row({ id: "i1" })]);
        },
    });
    const first = await start(throwing.review);
    hosts.push(first);
    await first.run("");
    const unavailableStatus = first.created.at(-1) as FakeForm;
    assert.match(unavailableStatus.title, /unavailable/i);
    assert(!JSON.stringify(unavailableStatus).includes("SECRET"));
    assert.deepEqual(optionValues(unavailableStatus), ["done"]);
    assert(first.forms.has(unavailableStatus.id));
    failView = false;

    first.failList = true;
    await assert.rejects(first.run("first"), /unavailable/);
    assert(!JSON.stringify(first.created).includes("SECRET"));
    first.failList = false;

    first.failCreate = true;
    await assert.rejects(
        first.run("first"),
        (error: unknown) =>
            error instanceof Error && /could not open a form/.test(error.message) && !error.message.includes("SECRET"),
    );
    first.failCreate = false;

    await first.run("first");
    const normal = first.created.at(-1) as FakeForm;
    assert.equal(normal.fields[0]?.key, "action");
    assert(first.forms.has(normal.id));
    assert.equal(first.forms.size, 1, "the superseded status form does not remain pending");

    const unavailable = await start(makeReview({ view: () => view([], { unavailable: true, enabled: false }) }).review);
    hosts.push(unavailable);
    await unavailable.run("");
    const unavailableView = unavailable.created.at(-1) as FakeForm;
    assert.match(unavailableView.title, /unavailable/i);
    assert.equal(unavailableView.fields[0]?.key, "status");
    assert.deepEqual(optionValues(unavailableView), ["done"]);

    const disabled = await start(makeReview({ view: () => view([row({ id: "i1" })], { enabled: false }) }).review);
    hosts.push(disabled);
    await disabled.run("");
    assert.match(disabled.created[0].title, /not enabled/);
    assert.deepEqual(optionValues(disabled.created[0]), ["done"]);

    const invalid = await start(makeReview({ view: () => view([row({ id: "i1" })]) }).review);
    hosts.push(invalid);
    await invalid.run("mystery");
    await invalid.run("first review extra");
    assert.equal(invalid.created.length, 2);
    assert(invalid.created.every((f) => f.fields[0].key === "status"));

    const failingChange = makeReview({
        view: () => view([row({ id: "i1" })]),
        change: async () => {
            throw new Error("SECRET change failure");
        },
    });
    const third = await start(failingChange.review);
    hosts.push(third);
    await third.run("first");
    const action = third.created[0] as FakeForm;
    await third.reply(action.id, "s1", { action: "read" });
    assert.equal(failingChange.changeCalls.length, 1);
    const failed = third.created.at(-1) as FakeForm;
    assert.equal(failed.fields[0]?.key, "status");
    assert.equal(failed.title, "Inbox · Not updated");
    assert.match(failed.fields[0]?.description ?? "", /could not save/);
    assert(!JSON.stringify(failed).includes("SECRET"));
    await third.reply(failed.id, "s1", { status: "done" });
    await third.run("first");
    assert.equal(third.forms.size, 1);
});

test("/inbox enable and disable use standalone explicit confirmation forms bound to session and revision", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-01-04T00:00:00.000Z").getTime();
    vi.setSystemTime(now);
    let subscriptions: Subscriptions = { revision: "sub-1", sessions: [], excluded: [], autoSubscribe: false };
    const harness = makeReview({
        view: () => view([row({ id: "i1" })], { enabled: false, subscriptions }),
        change: async () => true,
        subscription: async () => true,
    });
    const host = await start(harness.review);
    hosts.push(host);

    await host.run("enable");
    assert.deepEqual(harness.listCalls[0], { sessionID: "s1" });
    assert(!Object.hasOwn(harness.listCalls[0] as object, "filter"));
    const form = host.created[0] as FakeForm;
    assert.equal(form.metadata?.kind, "inbox");
    assert.equal(form.fields[0]?.key, "confirm");
    assert.equal(form.fields[0]?.required, true);
    assert.equal(form.fields[0]?.default, undefined);
    assert.deepEqual(optionValues(form), ["enable", "cancel"]);
    assert.deepEqual(
        form.fields[0]?.options?.map((option) => option.label),
        ["Enable catch-up", "Cancel"],
    );
    assert.match(form.fields[0]?.description ?? "", /collect new replies/);
    assert.match(form.title, /Enable/);
    assert(!JSON.stringify(form).includes("SECRET"));

    await host.reply(form.id, "s1", { confirm: "cancel" });
    assert.equal(harness.subscriptionCalls.length, 0);
    assert.equal(harness.changeCalls.length, 0);

    await host.run("enable");
    const enableForm = host.created.at(-1) as FakeForm;
    assert.notEqual(enableForm.id, form.id);
    await host.reply(enableForm.id, "s1", { confirm: "enable" });
    assert.deepEqual(harness.subscriptionCalls, [
        { input: { sessionID: "s1", revision: "sub-1", op: "enable" }, expiresAt: now + INBOX_FORM_TTL_MS },
    ]);
    assert.equal(harness.changeCalls.length, 0);
    const enabledResult = host.created.at(-1) as FakeForm;
    assert.match(enabledResult.title, /Subscription updated/);
    assert.equal(enabledResult.fields[0]?.key, "status");

    subscriptions = { revision: "sub-2", sessions: ["s1"], excluded: [], autoSubscribe: true };
    await host.run("disable");
    const disableForm = host.created.at(-1) as FakeForm;
    assert.deepEqual(optionValues(disableForm), ["disable", "cancel"]);
    assert.match(disableForm.fields[0].description!, /remove them from Inbox.*original conversation stays intact/);
    assert.match(disableForm.title, /Disable/);
    await host.reply(disableForm.id, "s1", { confirm: "disable" });
    assert.deepEqual(harness.subscriptionCalls.at(-1), {
        input: { sessionID: "s1", revision: "sub-2", op: "disable" },
        expiresAt: now + INBOX_FORM_TTL_MS,
    });

    subscriptions = { revision: "sub-3", sessions: [], excluded: [], autoSubscribe: false };
    await host.run("enable");
    const wrongOpForm = host.created.at(-1) as FakeForm;
    await host.reply(wrongOpForm.id, "s1", { confirm: "disable" });
    assert.equal(harness.subscriptionCalls.length, 2);

    const before = host.created.length;
    await host.run("enable other-session");
    await host.run("disable s2");
    assert.equal(host.created.length, before + 2);
    assert(host.created.slice(before).every((f) => f.fields[0].key === "status"));
    assert.equal(harness.subscriptionCalls.length, 2);
});

test("repeated enable and empty views show inert notices under a fixed subscription", async () => {
    const harness = makeReview({
        view: () => view([], { enabled: true, writable: true }),
        change: async () => true,
        subscription: async () => true,
    });
    const host = await start(harness.review);
    hosts.push(host);
    for (const command of ["enable", "enable", "", "all", "first", "next", "disable"]) {
        await host.run(command);
        const form = host.created.at(-1)!;
        assert.match(
            form.title,
            command === "enable" ? /already enabled/ : command === "disable" ? /managed/ : /No items/,
        );
        assert.deepEqual(optionValues(form), ["done"]);
        await host.reply(form.id, "s1", { confirm: "disable", action: "read" });
    }
    assert.equal(harness.changeCalls.length, 0);
    assert.equal(harness.subscriptionCalls.length, 0);
});

test("subscription changes require subscriptions, writable, and review.subscription", async () => {
    const subscriptions: Subscriptions = { revision: "r1", sessions: [], excluded: [], autoSubscribe: false };
    const cases = [
        {
            extra: { writable: true } as Partial<TestView>,
            withSubscription: true,
        },
        {
            extra: { writable: false, subscriptions } as Partial<TestView>,
            withSubscription: true,
        },
        {
            extra: { writable: true, subscriptions } as Partial<TestView>,
            withSubscription: false,
        },
        {
            extra: {
                writable: true,
                subscriptions: { revision: "r1" } as unknown as Subscriptions,
            } as Partial<TestView>,
            withSubscription: true,
        },
    ];

    for (const entry of cases) {
        const harness = makeReview({
            view: () => view([], { enabled: false, ...entry.extra }),
            ...(entry.withSubscription ? { subscription: async () => true } : {}),
        });
        const host = await start(harness.review);
        hosts.push(host);
        await host.run("enable");
        await host.run("disable");
        assert.match(host.created[0].title, /managed by the server/);
        assert.match(host.created[1].title, /already disabled/);
        assert(host.created.every((f) => f.fields[0].key === "status"));
        assert.equal(harness.subscriptionCalls.length, 0);
        host.abort();
        await flush();
    }
});

test("subscription confirmations reject stale revisions, expiry, replay, and lost authorization", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-01-05T00:00:00.000Z").getTime();
    vi.setSystemTime(now);
    let subscriptions: Subscriptions | undefined = {
        revision: "r1",
        sessions: [],
        excluded: [],
        autoSubscribe: false,
    };
    let writable = true;
    const harness = makeReview({
        view: () =>
            view([], {
                enabled: false,
                writable,
                ...(subscriptions ? { subscriptions } : {}),
            }),
        subscription: async () => true,
    });
    const host = await start(harness.review);
    hosts.push(host);

    await host.run("enable");
    const staleForm = host.created.at(-1) as FakeForm;
    subscriptions = { ...(subscriptions as Subscriptions), revision: "r2", sessions: ["s1"] };
    await host.reply(staleForm.id, "s1", { confirm: "enable" });
    assert.equal(harness.subscriptionCalls.length, 0);

    await host.run("disable");
    const wrongSession = host.created.at(-1) as FakeForm;
    await host.emit("form.replied", { id: wrongSession.id, sessionID: "s2", answer: { confirm: "disable" } });
    assert(host.forms.has(wrongSession.id));
    assert.equal(harness.subscriptionCalls.length, 0);
    await host.cancelForm(wrongSession.id);
    assert.equal(harness.subscriptionCalls.length, 0);

    await host.run("disable");
    const valid = host.created.at(-1) as FakeForm;
    await host.reply(valid.id, "s1", { confirm: "disable" });
    assert.deepEqual(harness.subscriptionCalls, [
        { input: { sessionID: "s1", revision: "r2", op: "disable" }, expiresAt: now + INBOX_FORM_TTL_MS },
    ]);
    await host.emit("form.replied", { id: valid.id, sessionID: "s1", answer: { confirm: "disable" } });
    assert.equal(harness.subscriptionCalls.length, 1);
    subscriptions = { ...subscriptions, sessions: [], revision: "r3" };

    await host.run("enable");
    const noWrite = host.created.at(-1) as FakeForm;
    writable = false;
    await host.reply(noWrite.id, "s1", { confirm: "enable" });
    assert.equal(harness.subscriptionCalls.length, 1);
    writable = true;

    await host.run("enable");
    const expired = host.created.at(-1) as FakeForm;
    assert(host.forms.has(expired.id));
    await vi.advanceTimersByTimeAsync(INBOX_FORM_TTL_MS);
    assert(!host.forms.has(expired.id));
    assert(host.cancelled.includes(expired.id));
    await host.reply(expired.id, "s1", { confirm: "enable" });
    assert.equal(harness.subscriptionCalls.length, 1);

    await host.run("enable");
    const unauthorized = host.created.at(-1) as FakeForm;
    subscriptions = undefined;
    await host.reply(unauthorized.id, "s1", { confirm: "enable" });
    assert.equal(harness.subscriptionCalls.length, 1);
});

test("default filter omission and snooze preferences are honored on /inbox and actions", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-01-06T00:00:00.000Z").getTime();
    vi.setSystemTime(now);
    const rows = [row({ id: "i1", revision: 3, edit: 2, unread: false, saved: true })];
    const preferences: Preferences = {
        defaultFilter: "saved",
        snoozeMinutes: 15,
        sources: { defaultFilter: "ui", snoozeMinutes: "options" },
        revision: "pref-1",
    };
    const harness = makeReview({ view: () => view(rows, { preferences }), change: async () => true });
    const host = await start(harness.review);
    hosts.push(host);

    await host.run("");
    assert.deepEqual(harness.listCalls[0], { sessionID: "s1" });
    const select = host.created[0] as FakeForm;
    assert.match(select.title, /Saved/);
    await host.reply(select.id, "s1", { item: "i1" });
    assert.deepEqual(harness.listCalls[1], { sessionID: "s1", filter: "saved" });
    const action = host.created[1] as FakeForm;
    assert.equal(
        action.fields[0]?.options?.find((option) => option.value === "snooze")?.label,
        "Snooze for 15 minutes",
    );
    await host.reply(action.id, "s1", { action: "snooze" });
    assert.equal(harness.changeCalls.length, 1);
    assert.deepEqual(harness.changeCalls[0]?.change, {
        id: "i1",
        revision: 3,
        edit: 2,
        op: "snooze",
        until: now + 15 * 60_000,
    });
    assert.equal(harness.changeCalls[0]?.expiresAt, now + INBOX_FORM_TTL_MS);
    const result = host.created.at(-1) as FakeForm;
    assert.equal(result.fields[0]?.key, "item");
    assert.match(result.fields[0]?.description ?? "", /Snoozed\./);
    assert.match(result.fields[0]?.description ?? "", /Until LOCAL /);
    await host.cancelForm(result.id);
    assert(harness.listCalls.slice(1).every((query) => query.filter === "saved"));

    const preferences2: Preferences = {
        ...preferences,
        defaultFilter: "unread",
        snoozeMinutes: 5,
        revision: "pref-2",
    };
    const second = makeReview({ view: () => view(rows, { preferences: preferences2 }), change: async () => true });
    const other = await start(second.review);
    hosts.push(other);

    await other.run("first");
    assert.deepEqual(second.listCalls[0], { sessionID: "s1" });
    const form = other.created[0] as FakeForm;
    assert.equal(form.fields[0]?.options?.find((option) => option.value === "snooze")?.label, "Snooze for 5 minutes");
    await other.reply(form.id, "s1", { action: "snooze" });
    assert.equal(second.changeCalls.length, 1);
    assert.deepEqual(second.changeCalls[0]?.change, {
        id: "i1",
        revision: 3,
        edit: 2,
        op: "snooze",
        until: now + 5 * 60_000,
    });
    assert.equal(second.listCalls.at(-1)?.filter, "unread");

    await other.run("archived");
    assert.deepEqual(second.listCalls.at(-1), { sessionID: "s1", filter: "archived" });
});

test("timestamps combine localized absolute and relative time using the supplied locale, zone and clock across DST", async () => {
    // US spring-forward: 06:30Z is 01:30 EST, 07:30Z is 03:30 EDT. Elapsed time is one hour.
    const springNow = Date.UTC(2026, 2, 8, 7, 30);
    const springAt = Date.UTC(2026, 2, 8, 6, 30);
    const spring = makeReview({ view: () => view([row({ id: "spring", at: springAt })]) });
    const springHost = await start(spring.review, [], {
        locale: "en-US",
        timeZone: "America/New_York",
        now: () => springNow,
    });
    hosts.push(springHost);
    await springHost.run("");
    assert.match(springHost.created[0].fields[0].options![0].description!, / · 1h$/);
    await springHost.reply(springHost.created[0].id, "s1", { item: "spring" });
    const springLabel = springHost.created[1].fields[0].description!;
    assert.match(springLabel, /Mar 8, 2026, 1:30 AM \(1 hour ago\)/);

    // US fall-back: both instants show 01:30 locally, but are one real hour apart.
    const fallNow = Date.UTC(2026, 10, 1, 6, 30);
    const fallAt = Date.UTC(2026, 10, 1, 5, 30);
    const fall = makeReview({ view: () => view([row({ id: "fall", at: fallAt })]) });
    const fallHost = await start(fall.review, [], {
        locale: "en-US",
        timeZone: "America/New_York",
        now: () => fallNow,
    });
    hosts.push(fallHost);
    await fallHost.run("");
    assert.match(fallHost.created[0].fields[0].options![0].description!, / · 1h$/);
    await fallHost.reply(fallHost.created[0].id, "s1", { item: "fall" });
    const fallLabel = fallHost.created[1].fields[0].description!;
    assert.match(fallLabel, /Nov 1, 2026, 1:30 AM \(1 hour ago\)/);

    // German locale and Europe/Berlin zone stay deterministic.
    const deNow = Date.UTC(2026, 11, 24, 16, 15);
    const deAt = Date.UTC(2026, 11, 24, 14, 15);
    const de = makeReview({ view: () => view([row({ id: "de", at: deAt })]) });
    const deHost = await start(de.review, [], {
        locale: "de-DE",
        timeZone: "Europe/Berlin",
        now: () => deNow,
    });
    hosts.push(deHost);
    await deHost.run("");
    assert.match(deHost.created[0].fields[0].options![0].description!, / · 2h$/);
    await deHost.reply(deHost.created[0].id, "s1", { item: "de" });
    const deLabel = deHost.created[1].fields[0].description!;
    assert.match(deLabel, /24\. Dez\. 2026, 15:15 \(vor 2 Stunden\)/);

    // Relative formatting handles future times and bad values without throwing.
    assert.equal(formatRelativeTime(deNow + 60 * 60_000, deNow, "en-US"), "in 1 hour");
    assert.equal(formatRelativeTime(deNow - 30 * 60_000, deNow, "en-US"), "30 minutes ago");
    assert.equal(formatRelativeTime(Number.NaN, deNow, "en-US"), "");
    assert.equal(formatRelativeTime(deNow, Number.POSITIVE_INFINITY, "en-US"), "");
});

test("snoozed result discloses localized absolute and relative until time", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 24, 14, 15);
    vi.setSystemTime(now);
    const rows = [row({ id: "i1", revision: 2, edit: 3, unread: true, snooze: 0 })];
    const harness = makeReview({ view: () => view(rows), change: async () => true });
    const host = await start(harness.review, [], {
        locale: "en-US",
        timeZone: "UTC",
        now: () => now,
    });
    hosts.push(host);

    await host.run("first");
    const action = host.created.at(-1) as FakeForm;
    await host.reply(action.id, "s1", { action: "snooze" });
    const result = host.created.at(-1) as FakeForm;
    assert.match(result.fields[0]?.description ?? "", /Until Dec 24, 2026, 3:15 PM \(in 1 hour\)\./);
});

test("duplicate, long and missing authoritative names stay distinct and are never truncated", async () => {
    const longName = `Planning ${"x".repeat(600)}`;
    const names = {
        ses_a: "Same title",
        ses_b: "Same title",
        ses_long: longName,
        ses_hidden: "Hidden conversation",
    };
    const rows = [
        row({ id: "a", source: "ses_a" }),
        row({ id: "b", source: "ses_b" }),
        row({ id: "missing", source: "ses_missing" }),
        row({ id: "long", source: "ses_long" }),
    ];
    const harness = makeReview({ view: () => view(rows, { names }) });
    const host = await start(harness.review);
    hosts.push(host);

    await host.run("");
    const form = host.created[0] as FakeForm;
    const labels = form.fields[0]?.options?.map((option) => option.description ?? "") ?? [];
    assert.match(labels[0] ?? "", /Same title \(1 of 2\)/);
    assert.match(labels[1] ?? "", /Same title \(2 of 2\)/);
    assert.match(labels[2] ?? "", /another conversation/);
    assert(labels[3]?.includes(longName), "long authoritative name must appear complete");
    assert(!JSON.stringify(form).includes("ses_"));
    assert(!JSON.stringify(form).includes("Hidden conversation"));
    assert(!JSON.stringify(form).includes("…"));
    assert.equal(labels.length, 4);
});

test("optional preview is displayed first, bounded and redacted, and private fields never leak", async () => {
    const longPreview = `Ship the fix ${"detail ".repeat(400).trim()}`;
    const boundedPreview = extractPreview(longPreview);
    assert(boundedPreview && Array.from(boundedPreview).length <= 90 && boundedPreview.endsWith("…"));
    const first = {
        ...row({ id: "i1", source: "ses_a", message: "msg-secret-anchor", unread: false }),
        text: "SECRET TEXT",
        group: "group-secret",
        preview: longPreview,
    };
    const second = {
        ...row({ id: "i2", source: "ses_b" }),
        text: "OTHER SECRET",
        preview: "Other visible preview",
    };
    const blank = { ...row({ id: "i3", source: "ses_missing" }), preview: "   ", text: "BLANK SECRET" };
    const credential = {
        ...row({ id: "i4", source: "ses_a" }),
        preview: "Password: hunter2",
    };
    const names = { ses_a: "Project alpha", ses_b: "Project beta", ses_hidden: "Hidden name" };
    const harness = makeReview({
        view: () => view([first as Row, second as Row, blank as Row, credential as Row], { names }),
        change: async () => true,
    });
    const host = await start(harness.review);
    hosts.push(host);

    await host.run("");
    const select = host.created[0] as FakeForm;
    const labels = select.fields[0]?.options?.map((option) => option.label ?? "") ?? [];
    assert.equal(labels[0], `1. ${boundedPreview}`);
    assert.equal(labels[1], "2. Other visible preview");
    assert.equal(labels[2], "3. Reply");
    assert.match(select.fields[0].options![0].description!, /Read · Project alpha/);
    assert.match(select.fields[0].options![1].description!, /Unread · Project beta/);
    assert.match(select.fields[0].options![2].description!, /Unread · another conversation/);
    assert(!labels[0]?.includes("detail detail detail detail detail detail detail detail detail detail detail detail"));
    assert(!labels.some((label) => label.includes("hunter2")));
    const selectJson = JSON.stringify(select);
    assert(!selectJson.includes("SECRET"));
    assert(!selectJson.includes("group-secret"));
    assert(!selectJson.includes("msg-secret-anchor"));
    assert(!selectJson.includes("ses_"));
    assert(!selectJson.includes("Hidden name"));

    await host.reply(select.id, "s1", { item: "i1" });
    const action = host.created.at(-1) as FakeForm;
    const actionDescription = action.fields[0]?.description ?? "";
    assert(actionDescription.startsWith(`${boundedPreview}\nProject alpha`));
    assert(!JSON.stringify(action).includes("Other visible preview"));
    assert(!JSON.stringify(action).includes("SECRET"));
    assert(!JSON.stringify(action).includes("msg-secret-anchor"));

    await host.reply(action.id, "s1", { action: "archive" });
    const confirm = host.created.at(-1) as FakeForm;
    assert.equal(confirm.fields[0]?.key, "confirm");
    const confirmJson = JSON.stringify(confirm);
    assert(confirmJson.includes(boundedPreview));
    assert(!confirmJson.includes("Other visible preview"));
    assert(!confirmJson.includes("SECRET"));
    assert(!confirmJson.includes("msg-secret-anchor"));
    assert(!confirmJson.includes("ses_"));
    assert(!confirmJson.includes("Hidden name"));
});

test("an opt-out during permission checks prevents publication of the old preview", async () => {
    let preview: string | undefined = "Withdrawn excerpt";
    const { review } = makeReview({ view: () => view([row({ id: "i1", preview })]) });
    const host = createHost(review);
    hosts.push(host);
    const invalidate = await registerCommands(host.ctx, review, new AbortController().signal, testDisplay);
    assert(invalidate);
    vi.spyOn(host.ctx.permission, "list").mockImplementationOnce(async () => {
        preview = undefined;
        await invalidate();
        return [];
    });
    await host.run();
    assert.doesNotMatch(JSON.stringify(host.created), /Withdrawn excerpt/);
    assert.match(host.created.at(-1)!.title, /unavailable/);
});

test("a write in another session during preparation rechecks both sessions without interrupting an unchanged view", async () => {
    let revision = 1;
    const { review } = makeReview({
        view: ({ sessionID }) => view([row({ id: "i1", revision: sessionID === "s2" ? revision : 1 })]),
    });
    const host = createHost(review);
    hosts.push(host);
    const invalidate = await registerCommands(host.ctx, review, new AbortController().signal, testDisplay);
    assert(invalidate);
    await host.run("", "s2");
    const previous = host.created[0];
    vi.spyOn(host.ctx.permission, "list").mockImplementationOnce(async () => {
        revision++;
        await invalidate();
        return [];
    });
    await host.run("", "s1");
    assert(!host.forms.has(previous.id));
    assert.equal(host.created.at(-1)?.fields[0].key, "item");
    assert.equal(host.created.at(-1)?.sessionID, "s1");
});

test("a burst of writes during revalidation retries until the view is stable or fails closed", async () => {
    for (const scenario of ["unrelated", "opt-out", "continuous"]) {
        let reads = 0;
        const { review } = makeReview({
            view: async () => {
                reads++;
                const preview = scenario === "opt-out" && reads >= 3 ? undefined : "Synthetic excerpt";
                if (reads <= 2 || (scenario === "continuous" && reads <= 5)) await invalidate?.();
                return view([row({ id: "i1", preview })]);
            },
        });
        const host = createHost(review);
        hosts.push(host);
        const invalidate = await registerCommands(host.ctx, review, new AbortController().signal, testDisplay);
        await host.run();
        if (scenario === "unrelated") {
            assert.equal(host.created[0].fields[0].key, "item");
            assert.equal(reads, 3);
        } else {
            assert.doesNotMatch(JSON.stringify(host.created), /Synthetic excerpt/);
            assert.match(host.created.at(-1)!.title, /unavailable/);
            assert(reads <= 4);
        }
    }
});

test("preview opt-out withdraws pending item, action and confirmation forms even without an item edit", async () => {
    for (const stage of ["item", "action", "confirm"]) {
        let current = row({ id: "i1", preview: "Synthetic preview" });
        const { review, changeCalls } = makeReview({ view: () => view([current]), change: async () => true });
        const host = createHost(review);
        hosts.push(host);
        const invalidate = await registerCommands(host.ctx, review, new AbortController().signal, testDisplay);
        assert(invalidate);
        await host.run(stage === "item" ? "" : "first");
        if (stage === "confirm") await host.reply(host.created[0].id, "s1", { action: "archive" });
        const form = host.created.at(-1)!;
        assert.equal(form.fields[0].key, stage);
        assert.match(JSON.stringify(form), /Synthetic preview/);
        await invalidate();
        assert(host.forms.has(form.id), "an unrelated write should not interrupt review");
        current = row({ id: "i1" });
        await invalidate();
        assert(!host.forms.has(form.id), stage);
        await host.reply(form.id, "s1", { confirm: "confirm" });
        assert.deepEqual(changeCalls, []);
    }
});

test("a blocked next command does not skip the unseen item", async () => {
    const rows = [1, 2, 3].map((n) => row({ id: `i${n}`, at: n }));
    const { review } = makeReview({ view: () => view(rows) });
    const host = await start(review);
    hosts.push(host);
    await host.run("first unread");
    await host.cancelForm(host.created[0].id);
    host.setPermissions([{ id: "permission", sessionID: "s1" }]);
    await host.run("next unread");
    assert.equal(host.created.length, 1);
    host.setPermissions([]);
    await host.run("next unread");
    assert.match(host.created.at(-1)!.fields[0].description!, /LOCAL 2/);
});

test("preview privacy follows fresh view rows: removed previews and rows do not leak", async () => {
    let current = {
        ...row({ id: "i1", source: "ses_a", revision: 2, edit: 5 }),
        preview: "First preview",
    } as TestRow & { preview?: string };
    const names = { ses_a: "Project alpha" };
    const harness = makeReview({ view: () => view([current], { names }), change: async () => true });
    const host = await start(harness.review);
    hosts.push(host);

    await host.run("first");
    const action = host.created[0] as FakeForm;
    assert.match(action.fields[0]?.description ?? "", /^First preview\n/);
    await host.reply(action.id, "s1", { action: "archive" });
    const confirm = host.created.at(-1) as FakeForm;
    assert.match(confirm.fields[0]?.description ?? "", /^First preview ·/);

    current = { ...row({ id: "i1", source: "ses_a", revision: 3, edit: 6 }) };
    const before = host.created.length;
    await host.reply(confirm.id, "s1", { confirm: "confirm" });
    assert.equal(harness.changeCalls.length, 0, "stale revision from a changed row must not apply");
    assert.equal(host.created.length, before, "no form is created from a stale confirmation");
    assert(!JSON.stringify(host.created.slice(before)).includes("First preview"));
});
