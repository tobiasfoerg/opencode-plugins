import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { MAX_PREVIEW_LENGTH, sanitizePreview, service } from "../src/lib/service.ts";
import type { Entry, Item, State, Store } from "../src/lib/types.ts";

const sessionID = "ses_inbox";
const second = "ses_second";
const source = "ses_source";
const query = { sessionID };
const config = { sessions: [sessionID, second], grants: [] };

function emptyState(settings: State["settings"] = config, extra: Partial<State> = {}): State {
    return {
        schema: 1,
        settings,
        since: { ...Object.fromEntries(settings.sessions.map((id) => [id, 0])), [source]: 0 },
        items: [],
        pending: [],
        versions: {},
        gap: true,
        sequence: 0,
        ...extra,
    };
}

// Until the shared store schema admits the optional fields, these backend
// tests exercise service transitions with a permissive in-memory store.
function looseStore(initial: State): Store & { snapshot(): State } {
    let state = structuredClone(initial);
    return {
        async read(fn) {
            return fn(structuredClone(state));
        },
        async update(fn) {
            const draft = structuredClone(state);
            const result = await fn(draft);
            state = draft;
            return result;
        },
        snapshot() {
            return structuredClone(state);
        },
    };
}

function reply(id: string, preview?: string, owner = sessionID, at = 1000): Entry {
    return {
        source: owner,
        event: `reply:${id}`,
        message: id,
        version: 1,
        at,
        kind: "reply",
        ...(preview === undefined ? {} : { preview }),
    };
}

function itemOf(id: string, entries: Entry[], extra: Partial<Item> = {}): Item {
    return {
        id,
        revision: 1,
        entries,
        read: 0,
        saved: false,
        archived: false,
        snooze: 0,
        ...extra,
    };
}

function fixture(options: Record<string, unknown> = {}) {
    const location = { project: { id: "project" }, directory: "/fixture" };
    const missing = new Set<string>();
    const foreign = new Set<string>();
    const offline = new Set<string>();
    const titles = new Map<string, string>();
    const hooks: { formGet?: () => void | Promise<void> } = {};
    const ctx = {
        location,
        options,
        permission: {
            async list() {
                return [];
            },
        },
        session: {
            async get({ sessionID: id }: { sessionID: string }) {
                if (missing.has(id)) throw { _tag: "Session.NotFoundError", sessionID: id };
                if (offline.has(id)) throw new Error("Temporary outage");
                return {
                    id,
                    time: { created: 1 },
                    projectID: "project",
                    location: foreign.has(id) ? { ...location, workspaceID: "elsewhere" } : location,
                    ...(titles.has(id) ? { title: titles.get(id) } : {}),
                };
            },
            form: {
                async list() {
                    return [];
                },
                async get({ sessionID: id, formID }: { sessionID: string; formID: string }) {
                    await hooks.formGet?.();
                    return { sessionID: id, id: formID, state: { status: "pending" } };
                },
            },
        },
    } as unknown as Plugin.Context;
    return {
        missing,
        foreign,
        offline,
        titles,
        hooks,
        async open(initial: State, settings: State["settings"] = config, trusted = false, enrollment = false) {
            const store = looseStore(initial);
            const opened = await service(ctx, store, settings, new AbortController().signal, trusted, enrollment);
            return { ...opened, store };
        },
    };
}

test("preview preference defaults on, follows UI > options > default, and is a trusted mutation", async () => {
    const options: Record<string, unknown> = { previewReplies: false, defaultFilter: "saved" };
    const f = fixture(options);
    const opened = await f.open(emptyState(), config, true);
    const read = async () => (await opened.review.list(query)).preferences!;

    const first = await read();
    assert.equal(first.previewReplies, false);
    assert.equal(first.sources.previewReplies, "options");
    assert.equal(first.defaultFilter, "saved");
    assert.equal(first.sources.defaultFilter, "options");
    assert.equal(opened.store.snapshot().preferences, undefined, "reading does not migrate old state");

    assert.equal(
        await opened.preference({
            sessionID,
            revision: first.revision,
            key: "previewReplies",
            value: true,
        }),
        true,
    );
    const enabled = await read();
    assert.equal(enabled.previewReplies, true);
    assert.equal(enabled.sources.previewReplies, "ui");
    assert.equal(enabled.defaultFilter, "saved");
    assert.equal(enabled.sources.defaultFilter, "options");
    assert.equal(opened.store.snapshot().preferences?.version, 1);
    assert.equal(opened.store.snapshot().preferences?.previewReplies, true);
    assert.equal(
        await opened.preference({
            sessionID,
            revision: first.revision,
            key: "previewReplies",
            value: false,
        }),
        false,
        "stale revisions are rejected",
    );
    assert.equal(
        await opened.preference({
            sessionID,
            revision: enabled.revision,
            key: "previewReplies",
            value: "false",
        }),
        false,
        "only booleans are accepted",
    );
    assert.equal((await read()).previewReplies, true);

    assert.equal(
        await opened.preference({
            sessionID,
            revision: enabled.revision,
            key: "previewReplies",
            value: undefined,
        }),
        true,
    );
    const cleared = await read();
    assert.equal(cleared.previewReplies, false);
    assert.equal(cleared.sources.previewReplies, "options");
    assert.equal(cleared.defaultFilter, "saved");

    options.previewReplies = true;
    const optionChanged = await read();
    assert.equal(optionChanged.previewReplies, true);
    assert.equal(optionChanged.sources.previewReplies, "options");
    assert.equal(
        await opened.preference({
            sessionID,
            revision: optionChanged.revision,
            key: "previewReplies",
            value: false,
        }),
        true,
    );
    const beforeReset = await read();
    assert.equal(beforeReset.previewReplies, false);
    assert.equal(
        await opened.preference({
            sessionID,
            revision: beforeReset.revision,
            key: "all",
        }),
        true,
    );
    const reset = await read();
    assert.equal(reset.previewReplies, true);
    assert.equal(reset.sources.previewReplies, "options");
    assert.equal(reset.defaultFilter, "saved");

    for (const bad of ["yes", 1, null, undefined]) {
        const invalid = fixture(bad === undefined ? {} : { previewReplies: bad });
        const view = await (await invalid.open(emptyState(), config)).review.list(query);
        assert.equal(view.preferences?.previewReplies, true);
        assert.equal(view.preferences?.sources.previewReplies, "default");
    }
});

test("preview preference keeps read-only RPC and session scope checks", async () => {
    const f = fixture({ previewReplies: true });
    const readOnly = await f.open(emptyState());
    const before = await readOnly.review.list(query);
    assert.equal(before.writable, false);
    assert.equal(readOnly.review.change, undefined);
    assert.equal(readOnly.review.subscription, undefined);
    assert.equal(
        await readOnly.preference({
            sessionID,
            revision: before.preferences!.revision,
            key: "previewReplies",
            value: false,
        }),
        false,
    );
    assert.equal(readOnly.store.snapshot().preferences, undefined);
    assert.equal((await readOnly.review.list(query)).preferences?.previewReplies, true);

    const trusted = await f.open(emptyState(), config, true);
    const initial = (await trusted.review.list(query)).preferences!;
    const input = {
        sessionID,
        revision: initial.revision,
        key: "previewReplies" as const,
        value: false,
    };
    assert.equal(await trusted.preference({ ...input, sessionID: source }), false, "unsubscribed session");
    f.foreign.add(second);
    assert.equal(await trusted.preference({ ...input, sessionID: second }), false, "foreign location");
    f.foreign.clear();
    f.missing.add(second);
    assert.equal(await trusted.preference({ ...input, sessionID: second }), false, "missing session");
    f.missing.clear();
    assert.equal(await trusted.preference({ ...input, revision: "stale" }), false);
    assert.equal(trusted.store.snapshot().preferences, undefined);
    assert.equal(await trusted.preference(input), true);
    assert.equal((await trusted.review.list(query)).preferences?.previewReplies, false);
    assert.equal(
        await trusted.preference({ ...input, sessionID: second }),
        false,
        "same revision is still bound to an authorized session",
    );
    assert.equal(trusted.store.snapshot().preferences?.previewReplies, false);
});

test("rows show only sanitized previews from visible replies and old/hidden items have none", async () => {
    const long = `${"x".repeat(400)}`;
    const initial = emptyState(
        { sessions: [sessionID], grants: [{ source, event: "ship" }] },
        {
            items: [
                itemOf("item_reply", [reply("m1", "  hello\n\tworld\u202e  ")], {
                    revision: 3,
                    saved: true,
                    archived: true,
                    snooze: 5000,
                    read: 2,
                }),
                itemOf("item_long", [reply("m2", long)], { revision: 2 }),
                itemOf("item_old", [reply("m3")]),
                itemOf("item_request", [
                    {
                        source: sessionID,
                        event: "form:f1",
                        version: 1,
                        at: 3000,
                        kind: "request",
                        preview: "request preview must not leak",
                        action: { kind: "manual" },
                    },
                ]),
                itemOf("item_highlight", [
                    {
                        source,
                        event: "highlight:ship",
                        version: 1,
                        at: 4000,
                        kind: "highlight",
                        text: "highlight text must not leak",
                        preview: "highlight preview must not leak",
                    },
                ]),
            ],
        },
    );
    const opened = await fixture().open(initial, { sessions: [sessionID], grants: [{ source, event: "ship" }] }, true);
    const view = await opened.review.list({ sessionID, filter: "all" });
    const rows = new Map(view.rows.map((row) => [row.id, row]));
    assert.equal(rows.get("item_reply")?.preview, "hello world");
    assert.equal(rows.get("item_reply")?.saved, true);
    assert.equal(rows.get("item_reply")?.archived, true);
    const bounded = rows.get("item_long")?.preview;
    assert.equal(bounded?.length, MAX_PREVIEW_LENGTH);
    assert(bounded?.endsWith("…"));
    assert.equal(Object.hasOwn(rows.get("item_old")!, "preview"), false);
    assert.equal(Object.hasOwn(rows.get("item_request")!, "preview"), false);
    assert.equal(Object.hasOwn(rows.get("item_highlight")!, "preview"), false);
    const encoded = JSON.stringify(view);
    assert.doesNotMatch(encoded, /request preview must not leak|highlight text must not leak|highlight preview/);
    assert.equal(sanitizePreview("   "), undefined);
    assert.equal(sanitizePreview(42), undefined);
});

test("preview opt-out hides stored previews, gates storage and preserves state", async () => {
    const stored = "stored secret preview";
    const initial = emptyState(config, {
        preferences: { version: 4, previewReplies: true, snoozeMinutes: 240 },
        items: [itemOf("item_old", [reply("m1", `  ${stored}  \n`)], { saved: true })],
    });
    const f = fixture();
    const opened = await f.open(initial, config, true);
    assert.deepEqual(await opened.output(), {
        previewReplies: true,
        maxPreviewLength: MAX_PREVIEW_LENGTH,
    });
    assert.equal((await opened.review.list({ sessionID, filter: "all" })).rows[0].preview, stored);

    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(
        await opened.preference({
            sessionID,
            revision: view.preferences!.revision,
            key: "previewReplies",
            value: false,
        }),
        true,
    );
    assert.deepEqual(await opened.output(), {
        previewReplies: false,
        maxPreviewLength: MAX_PREVIEW_LENGTH,
    });
    const hidden = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(Object.hasOwn(hidden.rows[0], "preview"), false);
    assert.doesNotMatch(JSON.stringify(hidden), /stored secret preview/);

    const after = opened.store.snapshot();
    assert.equal(after.preferences?.version, 5);
    assert.equal(after.preferences?.previewReplies, false);
    assert.equal(after.preferences?.snoozeMinutes, 240);
    assert.equal(after.items[0].saved, true);
    assert.equal(
        Object.hasOwn(after.items[0].entries[0], "preview"),
        false,
        "opting out purges stored reply previews while preserving the item",
    );
    assert.equal(after.items[0].entries.length, 1);

    const now = Date.now() + 10;
    await opened.sink.put(reply("m2", "  while disabled   secret  ", sessionID, now));
    const disabled = opened.store.snapshot();
    const disabledEntry = disabled.items.flatMap((item) => item.entries).find((entry) => entry.event === "reply:m2")!;
    assert.equal(Object.hasOwn(disabledEntry, "preview"), false);
    assert.doesNotMatch(JSON.stringify(disabled), /while disabled/);

    const revision = hidden.preferences!.revision;
    assert.equal(
        await opened.preference({
            sessionID,
            revision,
            key: "previewReplies",
            value: true,
        }),
        true,
    );
    const shown = await opened.review.list({ sessionID, filter: "all" });
    const byMessage = new Map(shown.rows.map((row) => [row.message, row]));
    assert.equal(Object.hasOwn(byMessage.get("m1")!, "preview"), false);
    assert.equal(Object.hasOwn(byMessage.get("m2")!, "preview"), false);

    await opened.sink.put(reply("m3", "fresh\npreview", sessionID, now + 1));
    const fresh = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(fresh.rows.find((row) => row.message === "m3")?.preview, "fresh preview");
});

test("removing operator trust removes previously captured excerpts", async () => {
    const initial = emptyState(config, {
        items: [itemOf("item_old", [reply("m1", "Previously visible excerpt")])],
    });
    const opened = await fixture().open(initial);
    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(view.writable, false);
    assert.equal(Object.hasOwn(view.rows[0], "preview"), false);
    assert.equal("preview" in opened.store.snapshot().items[0].entries[0], false);

    const disabled = await fixture({ previewReplies: false }).open(initial, config, true);
    const hidden = await disabled.review.list({ sessionID, filter: "all" });
    assert.equal(Object.hasOwn(hidden.rows[0], "preview"), false);
    assert.equal("preview" in disabled.store.snapshot().items[0].entries[0], false);
});

test("missing preferences and old entries stay untouched and default to enabled", async () => {
    const initial = emptyState(config, { items: [itemOf("item_old", [reply("m1")])] });
    const opened = await fixture().open(initial, config, true);
    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(view.preferences?.previewReplies, true);
    assert.equal(view.preferences?.sources.previewReplies, "default");
    assert.equal(Object.hasOwn(view.rows[0], "preview"), false);
    const state = opened.store.snapshot();
    assert.equal(state.preferences, undefined);
    assert.equal(state.items.length, 1);
});

test("preview storage ignores untrusted option keys and cannot alter grants or enrollment", async () => {
    const options = {
        previewReplies: false,
        review: "session-references",
        personal: "trusted-single-owner",
        enrollment: "current-location",
    };
    const f = fixture(options);
    const blank = { sessions: [], grants: [] };
    const closed = await f.open(emptyState(blank), blank);
    const blankView = await closed.review.list(query);
    assert.equal(blankView.enabled, false);
    assert.equal(blankView.writable, undefined);
    assert.equal(blankView.preferences, undefined);
    assert.equal(closed.review.change, undefined);
    assert.equal(closed.review.subscription, undefined);
    await closed.sink.put(reply("m1", "private preview"));
    assert.equal(closed.store.snapshot().items.length, 0);

    const single = { sessions: [sessionID], grants: [] };
    const opened = await f.open(emptyState(single), single);
    const view = await opened.review.list(query);
    assert.equal(view.enabled, true);
    assert.equal(view.writable, false);
    assert.equal(opened.review.change, undefined);
    assert.equal(opened.review.subscription, undefined);
    assert.equal(view.preferences?.previewReplies, false);
    assert.equal(view.preferences?.sources.previewReplies, "options");
    assert.equal(
        await opened.preference({
            sessionID,
            revision: view.preferences!.revision,
            key: "previewReplies",
            value: true,
        }),
        false,
    );
    await opened.sink.put(reply("m-metadata-only", "private preview", sessionID, Date.now() + 1));
    const metadataOnly = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(metadataOnly.rows.length, 1);
    assert.equal(Object.hasOwn(metadataOnly.rows[0], "preview"), false, "read-only policy never captures content");
    assert.equal(
        Object.hasOwn(opened.store.snapshot().items[0].entries[0], "preview"),
        false,
        "read-only policy never stores content",
    );
});

test("verified names stay scoped, foreign or failed lookups never leak previews or fallback titles", async () => {
    const f = fixture();
    f.titles.set(sessionID, "Authorized title");
    f.titles.set(second, "Other conversation title");
    f.titles.set(source, "Source conversation title");
    const initial = emptyState(config, {
        items: [
            itemOf("item_own", [reply("m1", "own readable preview")]),
            itemOf("item_other", [reply("m2", "other private preview", second)]),
        ],
    });
    const opened = await f.open(initial, config, true);
    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(view.names?.[sessionID], "Authorized title");
    assert.equal(view.names?.[second], undefined);
    assert.equal(view.names?.[source], undefined);
    assert.equal(view.rows[0].preview, "own readable preview");
    const encoded = JSON.stringify(view);
    assert.doesNotMatch(encoded, /Other conversation title|Source conversation title|other private preview/);

    const noTitle = fixture();
    const untitled = await noTitle.open(
        emptyState(config, { items: [itemOf("item_own", [reply("m1", "Title: invented label")])] }),
        config,
        true,
    );
    const untitledView = await untitled.review.list({ sessionID, filter: "all" });
    assert.equal(untitledView.names, undefined);
    assert.equal(untitledView.rows[0].preview, "Title: invented label");

    noTitle.offline.add(sessionID);
    const failed = await untitled.review.list({ sessionID, filter: "all" });
    assert.deepEqual(failed, { enabled: false, unavailable: true, gap: true, rows: [] });
    assert.doesNotMatch(JSON.stringify(failed), /Authorized title|invented label|own readable preview/);

    f.foreign.add(sessionID);
    const foreign = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(foreign.enabled, false);
    assert.equal(foreign.names, undefined);
    assert.doesNotMatch(JSON.stringify(foreign), /Authorized title|own readable preview/);
});

test("live preview opt-out hides rows and purges earlier excerpts", async () => {
    const options: Record<string, unknown> = { previewReplies: true };
    const opened = await fixture(options).open(emptyState(), config, true);
    await opened.sink.put(reply("m1", "earlier private excerpt"));
    const shown = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(shown.preferences?.previewReplies, true);
    assert.equal(shown.rows[0].preview, "earlier private excerpt");
    assert.equal(opened.store.snapshot().items[0].entries[0].preview, "earlier private excerpt");

    options.previewReplies = false;
    const hidden = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(hidden.preferences?.previewReplies, false);
    assert.equal(hidden.preferences?.sources.previewReplies, "options");
    assert.equal(Object.hasOwn(hidden.rows[0], "preview"), false);
    assert.doesNotMatch(JSON.stringify(hidden), /earlier private excerpt/);
    assert.equal(
        Object.hasOwn(opened.store.snapshot().items[0].entries[0], "preview"),
        false,
        "observing the live opt-out purges stored excerpts",
    );
    assert.deepEqual(await opened.output(), {
        previewReplies: false,
        maxPreviewLength: MAX_PREVIEW_LENGTH,
    });
});

test("live option changes during list reconciliation cannot return stale excerpts", async () => {
    const options: Record<string, unknown> = { previewReplies: true };
    const f = fixture(options);
    const initial = emptyState(config, {
        items: [
            itemOf("item_reply", [reply("m1", "raced private excerpt")]),
            itemOf("item_request", [
                {
                    source: sessionID,
                    event: "form:f1",
                    version: 1,
                    at: 1000,
                    kind: "request",
                    action: { kind: "form", id: "f1" },
                },
            ]),
        ],
    });
    const opened = await f.open(initial, config, true);
    f.hooks.formGet = () => {
        options.previewReplies = false;
    };
    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(view.preferences?.previewReplies, false);
    assert.equal(view.preferences?.sources.previewReplies, "options");
    assert.equal(JSON.stringify(view).includes("raced private excerpt"), false);
    const state = opened.store.snapshot();
    assert.equal(Object.hasOwn(state.items.find((item) => item.id === "item_reply")!.entries[0], "preview"), false);
});

test("explicit UI preview opt-in overrides plugin options off", async () => {
    const options: Record<string, unknown> = { previewReplies: false };
    const initial = emptyState(config, {
        preferences: { version: 2, previewReplies: true } as unknown as State["preferences"],
    });
    const opened = await fixture(options).open(initial, config, true);
    await opened.sink.put(reply("m1", "ui opted-in excerpt"));
    const view = await opened.review.list({ sessionID, filter: "all" });
    assert.equal(view.preferences?.previewReplies, true);
    assert.equal(view.preferences?.sources.previewReplies, "ui");
    assert.equal(view.rows[0].preview, "ui opted-in excerpt");
    assert.equal(opened.store.snapshot().items[0].entries[0].preview, "ui opted-in excerpt");
});

test("output metadata purges stored excerpts when live options turn previews off", async () => {
    const options: Record<string, unknown> = { previewReplies: true };
    const opened = await fixture(options).open(emptyState(), config, true);
    await opened.sink.put(reply("m1", "metadata private excerpt"));
    options.previewReplies = false;
    assert.deepEqual(await opened.output(), {
        previewReplies: false,
        maxPreviewLength: MAX_PREVIEW_LENGTH,
    });
    assert.equal(Object.hasOwn(opened.store.snapshot().items[0].entries[0], "preview"), false);
});
