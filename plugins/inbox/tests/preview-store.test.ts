import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { extractPreview } from "../src/lib/preview.ts";
import { createStore, emptyState } from "../src/lib/store.ts";
import type { Entry } from "../src/lib/types.ts";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
const scope = "preview-scope";
const reply = (preview?: string, kind: Entry["kind"] = "reply"): Entry => ({
    source: "ses_one",
    event: "reply:msg_one",
    version: 1,
    at: 1,
    kind,
    message: "msg_one",
    ...(preview === undefined ? {} : { preview }),
});

test("old state without previews loads unchanged and canonical previews survive scoped persistence", async () => {
    const data = new Map<string, unknown>();
    const storage: Storage = {
        async get(key) {
            return structuredClone(data.get(key)) as Awaited<ReturnType<Storage["get"]>>;
        },
        async set(key, value) {
            data.set(key, structuredClone(value));
        },
    };
    const store = createStore(storage, scope);
    const legacy = {
        ...emptyState(),
        items: [{ id: "i", revision: 1, entries: [reply()], read: 0, saved: false, archived: false, snooze: 0 }],
    };
    await store.update((state) => Object.assign(state, structuredClone(legacy)));
    assert.equal((await store.read((state) => state.items[0].entries[0])).preview, undefined);
    const preview = extractPreview("**Finished**  \n\nPassword: hunter2 [link](https://example.test)");
    assert(preview);
    assert.doesNotMatch(preview, /hunter2|https|Focused/);
    await store.update((state) => {
        state.items[0].entries[0].preview = preview;
        state.preferences = { version: 1, previewReplies: false };
    });
    const restored = createStore(storage, scope);
    const value = await restored.read((state) => state);
    assert.equal(value.items[0].entries[0].preview, preview);
    assert.equal(value.preferences?.previewReplies, false);
    await assert.rejects(
        restored.update((state) => {
            state.items[0].entries[0].preview = "token=secret";
        }),
        /preview/i,
    );
    await assert.rejects(
        restored.update((state) => {
            state.items[0].entries[0].preview = `${preview} private`;
            state.items[0].entries[0].kind = "highlight";
        }),
        /preview/i,
    );
});
