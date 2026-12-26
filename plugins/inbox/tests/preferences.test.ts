import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { test } from "vite-plus/test";
import rpc from "../src/lib/rpc.ts";
import {
    PREVIEW_REPLIES_DEFAULT,
    type PreferenceInputValue,
    preferences,
    setPreference,
} from "../src/lib/preferences.ts";
import { createStore, emptyState } from "../src/lib/store.ts";
import type { State } from "../src/lib/types.ts";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
type Stored = Awaited<ReturnType<Storage["get"]>>;

const scope = JSON.stringify({ directory: "/work/privacy", workspace: "/work/privacy" });
const keyFor = (value: string) => createHash("sha256").update(value).digest("hex");

function input(revision: string, key: PreferenceInputValue["key"], value?: unknown): PreferenceInputValue {
    return { sessionID: "session-a", revision, key, ...(value === undefined ? {} : { value: value as never }) };
}

function withPreferences(previews: boolean): State {
    return {
        ...emptyState(),
        preferences: { version: 3, previewReplies: previews } as unknown as State["preferences"],
    };
}

test("reply previews default enabled and follow UI override > plugin options > built-in default", () => {
    assert.equal(PREVIEW_REPLIES_DEFAULT, true);

    const fresh = emptyState();
    const builtin = preferences(fresh, {});
    assert.equal(builtin.previewReplies, true);
    assert.equal(builtin.sources.previewReplies, "default");
    assert.deepEqual(fresh, emptyState());

    const optionsOff = preferences(fresh, { previewReplies: false });
    assert.equal(optionsOff.previewReplies, false);
    assert.equal(optionsOff.sources.previewReplies, "options");

    const optionsOn = preferences(fresh, { previewReplies: true });
    assert.equal(optionsOn.previewReplies, true);
    assert.equal(optionsOn.sources.previewReplies, "options");

    for (const invalid of ["false", "true", 0, 1, null, {}, []]) {
        const ignored = preferences(fresh, { previewReplies: invalid });
        assert.equal(ignored.previewReplies, true);
        assert.equal(ignored.sources.previewReplies, "default");
        assert.equal(ignored.revision, builtin.revision);
    }

    const uiOptOut = withPreferences(false);
    const overOptions = preferences(uiOptOut, { previewReplies: true });
    assert.equal(overOptions.previewReplies, false);
    assert.equal(overOptions.sources.previewReplies, "ui");

    const uiOptIn = withPreferences(true);
    const overOptionsOff = preferences(uiOptIn, { previewReplies: false });
    assert.equal(overOptionsOff.previewReplies, true);
    assert.equal(overOptionsOff.sources.previewReplies, "ui");
});

test("opt-out persists through the store and reloads without touching unrelated state", async () => {
    const data = new Map<string, unknown>();
    const calls = { sets: 0 };
    const storage: Storage = {
        async get(key) {
            return data.get(key) as Stored;
        },
        async set(key, value) {
            calls.sets++;
            data.set(key, structuredClone(value));
        },
    };
    const store = createStore(storage, scope);
    await store.update((state) => {
        state.settings.sessions.push("session-a");
        state.settings.grants.push({ source: "project-a", work: "work-1" });
        state.items.push({
            id: "group-a",
            revision: 1,
            entries: [
                {
                    source: "session-a",
                    event: "reply-1",
                    version: 1,
                    at: 10,
                    kind: "reply",
                    message: "message-1",
                    text: "private local reply preview",
                },
            ],
            read: 0,
            saved: false,
            archived: false,
            snooze: 0,
        });
        state.enrollment = { version: 1, included: [], excluded: ["session-b"], autoSince: null };
    });

    const before = await store.read((state) => structuredClone(state));
    const revision = preferences(before, { previewReplies: true }).revision;
    const saved = await store.update((state) =>
        setPreference(
            state,
            { sessionID: "session-a", revision, key: "previewReplies", value: false },
            { previewReplies: true },
        ),
    );
    assert.equal(saved, true);
    assert.equal(calls.sets, 2);

    const reopened = createStore(storage, scope);
    const effective = await reopened.read((state) => ({
        prefs: preferences(state, { previewReplies: true }),
        state: structuredClone(state),
    }));
    assert.equal(effective.prefs.previewReplies, false);
    assert.equal(effective.prefs.sources.previewReplies, "ui");
    assert.deepEqual(effective.state.preferences, { version: 1, previewReplies: false });
    assert.deepEqual(effective.state.settings, before.settings);
    assert.deepEqual(effective.state.items, before.items);
    assert.deepEqual(effective.state.enrollment, before.enrollment);

    const setsAfterLoad = calls.sets;
    const readOnly = await reopened.read((state) => preferences(state, { previewReplies: true }));
    assert.equal(readOnly.previewReplies, false);
    assert.equal(calls.sets, setsAfterLoad);
    assert.equal(data.has(keyFor(scope)), true);
});

test("setting true explicitly overrides a plugin option that disables previews", () => {
    const state = emptyState();
    const initial = preferences(state, { previewReplies: false });
    assert.equal(initial.previewReplies, false);
    assert.equal(
        setPreference(
            state,
            { sessionID: "session-a", revision: initial.revision, key: "previewReplies", value: true },
            { previewReplies: false },
        ),
        true,
    );
    const effective = preferences(state, { previewReplies: false });
    assert.equal(effective.previewReplies, true);
    assert.equal(effective.sources.previewReplies, "ui");
    assert.deepEqual(state.preferences, { version: 1, previewReplies: true });
});

test("invalid preview values and stale revisions are rejected without mutation", () => {
    const state = withPreferences(false);
    const before = structuredClone(state);
    const revision = preferences(state, {}).revision;

    for (const invalid of ["false", "true", 0, 1, null, {}, [], undefined]) {
        if (invalid === undefined) continue;
        assert.equal(setPreference(state, input(revision, "previewReplies", invalid), {}), false);
        assert.deepEqual(state, before);
    }
    assert.equal(setPreference(state, input(revision, "all", false), {}), false);
    assert.deepEqual(state, before);
    assert.equal(
        setPreference(state, { sessionID: "session-a", revision: "stale", key: "previewReplies", value: true }, {}),
        false,
    );
    assert.deepEqual(state, before);
    assert.equal(setPreference(state, input(revision, "unknown" as never, "true"), {}), false);
    assert.deepEqual(state, before);

    const fresh = emptyState();
    assert.equal(setPreference(fresh, input(preferences(fresh, {}).revision, "previewReplies", "false"), {}), false);
    assert.deepEqual(fresh, emptyState());
});

test("resetting clears the preview override and falls back to options then default", () => {
    const state = emptyState();
    let revision = preferences(state, { previewReplies: false }).revision;
    assert.equal(setPreference(state, input(revision, "previewReplies", true), { previewReplies: false }), true);
    assert.deepEqual(state.preferences, { version: 1, previewReplies: true });

    revision = preferences(state, { previewReplies: false }).revision;
    assert.equal(setPreference(state, input(revision, "previewReplies"), { previewReplies: false }), true);
    const viaOptions = preferences(state, { previewReplies: false, defaultFilter: "unread" });
    assert.equal(viaOptions.previewReplies, false);
    assert.equal(viaOptions.sources.previewReplies, "options");
    assert.equal(viaOptions.defaultFilter, "unread");
    assert.equal(viaOptions.sources.defaultFilter, "options");
    assert.deepEqual(state.preferences, { version: 2 });

    revision = preferences(state, {}).revision;
    assert.equal(setPreference(state, input(revision, "previewReplies", false), {}), true);
    revision = preferences(state, {}).revision;
    assert.equal(setPreference(state, input(revision, "all"), {}), true);
    assert.deepEqual(state.preferences, { version: 4 });
    const viaDefault = preferences(state, {});
    assert.equal(viaDefault.previewReplies, true);
    assert.equal(viaDefault.sources.previewReplies, "default");

    assert.equal(setPreference(state, input(preferences(state, {}).revision, "all"), {}), true);
    assert.deepEqual(state.preferences, { version: 5 });
});

test("resetting into an effective opt-out deletes stored reply previews", () => {
    const stored = (): State =>
        ({
            ...emptyState(),
            preferences: { version: 1, previewReplies: true },
            items: [
                {
                    id: "one",
                    revision: 1,
                    entries: [
                        {
                            source: "session-a",
                            event: "reply:m1",
                            version: 1,
                            at: 1,
                            kind: "reply",
                            preview: "Visible reply excerpt",
                        },
                    ],
                    read: 0,
                    saved: false,
                    archived: false,
                    snooze: 0,
                },
            ],
            pending: [
                {
                    source: "session-a",
                    event: "reply:m2",
                    version: 1,
                    at: 2,
                    kind: "reply",
                    preview: "Queued reply excerpt",
                },
            ],
        }) as unknown as State;
    let state = stored();
    let options: Record<string, unknown> = { previewReplies: false };
    assert.equal(setPreference(state, input(preferences(state, options).revision, "previewReplies"), options), true);
    assert.equal("preview" in state.items[0].entries[0], false);
    assert.equal("preview" in state.pending[0], false);

    state = stored();
    options = { previewReplies: false };
    assert.equal(setPreference(state, input(preferences(state, options).revision, "all"), options), true);
    assert.equal("preview" in state.items[0].entries[0], false);
    assert.equal("preview" in state.pending[0], false);
});

test("resetting previews preserves unrelated saved preferences and reset all clears them", () => {
    const state: State = {
        ...emptyState(),
        preferences: {
            version: 2,
            defaultFilter: "saved",
            snoozeMinutes: 15,
            previewReplies: false,
        } as unknown as State["preferences"],
    };
    assert.equal(setPreference(state, input(preferences(state, {}).revision, "previewReplies"), {}), true);
    assert.deepEqual(state.preferences, { version: 3, defaultFilter: "saved", snoozeMinutes: 15 });
    const effective = preferences(state, { previewReplies: true });
    assert.equal(effective.previewReplies, true);
    assert.equal(effective.sources.previewReplies, "options");
    assert.equal(effective.defaultFilter, "saved");
    assert.equal(effective.sources.defaultFilter, "ui");
    assert.equal(effective.snoozeMinutes, 15);
    assert.equal(effective.sources.snoozeMinutes, "ui");

    assert.equal(setPreference(state, input(preferences(state, {}).revision, "all"), {}), true);
    assert.deepEqual(state.preferences, { version: 4 });
});

test("preference revision changes with saved overrides and applicable options", () => {
    const state = emptyState();
    const base = preferences(state, {});
    assert.notEqual(preferences(state, { previewReplies: false }).revision, base.revision);
    assert.equal(preferences(state, { previewReplies: "invalid" }).revision, base.revision);

    assert.equal(setPreference(state, input(base.revision, "previewReplies", false), {}), true);
    const optedOut = preferences(state, {});
    assert.notEqual(optedOut.revision, base.revision);
    assert.equal(setPreference(state, input(base.revision, "previewReplies", true), {}), false);
    assert.equal(preferences(state, {}).previewReplies, false);
});

test("RPC preference schema accepts boolean preview value", () => {
    const schema = rpc.methods.preferences.input as unknown as {
        properties: {
            key: { enum: readonly string[] };
            value: { anyOf: ReadonlyArray<{ type: string }> };
        };
    };
    assert.equal(schema.properties.key.enum.includes("previewReplies"), true);
    assert.equal(
        schema.properties.value.anyOf.some((branch) => branch.type === "boolean"),
        true,
    );
    assert.equal(
        schema.properties.value.anyOf.some((branch) => branch.type === "string"),
        true,
    );
    assert.equal(
        schema.properties.value.anyOf.some((branch) => branch.type === "integer"),
        true,
    );
});
