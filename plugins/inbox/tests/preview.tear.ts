import { choice, expect, host, test } from "@anomaly/tear/mbt";
import type { Plugin } from "@opencode/plugin";
import { extractPreview } from "../src/lib/preview.ts";
import { service } from "../src/lib/service.ts";
import { createStore } from "../src/lib/store.ts";
import type { PreferenceInput, Row } from "../src/lib/types.ts";

const sessionID = "ses_preview";
const location = { project: { id: "project" }, directory: "/test" };
async function open() {
    const data = new Map<string, unknown>();
    const ctx = {
        location,
        options: {},
        session: {
            async get() {
                return { id: sessionID, projectID: "project", location, title: "Private title" };
            },
        },
        storage: {
            async get(key: string) {
                await Promise.resolve();
                return structuredClone(data.get(key));
            },
            async set(key: string, value: unknown) {
                await Promise.resolve();
                data.set(key, structuredClone(value));
            },
        },
    } as unknown as Plugin.Context;
    const store = createStore(ctx.storage, "preview");
    const config = { sessions: [sessionID], grants: [] };
    const { review, sink, preference } = await service(ctx, store, config, new AbortController().signal, true);
    return {
        review,
        sink,
        preference,
        store,
        next: 0,
        events: [] as Array<{ kind: string; value?: string | boolean }>,
    };
}
type Action =
    | { kind: "put"; preview: string }
    | { kind: "toggle"; value: boolean; revision?: string }
    | { kind: "reset"; revision?: string };
type Snapshot = { rows: Row[]; revision: string; events: string[]; stored: string[] };
const server = host<Awaited<ReturnType<typeof open>>, Action, boolean, Snapshot>({
    open,
    async act(app, input) {
        if (input.kind === "put") {
            const id = `m${++app.next}`;
            await app.sink.put({
                source: sessionID,
                event: `reply:${id}`,
                message: id,
                version: 1,
                at: 100 + app.next,
                kind: "reply",
                preview: input.preview,
            });
            app.events.push({ kind: "put", value: input.preview });
            return true;
        }
        const view = await app.review.list({ sessionID, filter: "all" });
        const revision = input.revision ?? view.preferences!.revision;
        const request: PreferenceInput =
            input.kind === "reset"
                ? { sessionID, revision, key: "all" }
                : { sessionID, revision, key: "previewReplies", value: input.value };
        const applied = await app.preference(request);
        if (applied)
            app.events.push(input.kind === "toggle" ? { kind: input.kind, value: input.value } : { kind: input.kind });
        return applied;
    },
    async observe(app) {
        const view = await app.review.list({ sessionID, filter: "all" });
        const state = await app.store.read((s) => structuredClone(s));
        return {
            rows: view.rows,
            revision: view.preferences!.revision,
            events: app.events.map(
                (event) => `${event.kind}:${typeof event.value === "boolean" ? String(event.value) : ""}`,
            ),
            stored: [...state.items.flatMap((item) => item.entries), ...state.pending].flatMap((entry) =>
                typeof entry.preview === "string" ? [entry.preview] : [],
            ),
        };
    },
});
export default test<Action, undefined, { server: typeof server }>({
    id: "inbox-preview-preference",
    hosts: { server },
    maxSteps: 12,
    concurrency: 2,
    choices(w) {
        const view = w.snapshots.server;
        return [
            choice<Action>({ kind: "put", preview: "A concise visible reply." }),
            choice<Action>({ kind: "put", preview: "Password: hunter2 and token=raw-secret" }),
            choice<Action>({ kind: "toggle", value: false, revision: view.revision }),
            choice<Action>({ kind: "toggle", value: true, revision: view.revision }),
            choice<Action>({ kind: "toggle", value: false, revision: "stale" }),
            choice<Action>({ kind: "reset", revision: view.revision }),
        ];
    },
    act(w, input) {
        w.hosts.server.send(input);
    },
    check(w) {
        const { rows, events, stored } = w.snapshots.server;
        let enabled = true;
        for (const event of events) {
            if (event === "toggle:false") enabled = false;
            if (event === "toggle:true" || event === "reset:") enabled = true;
        }
        const visible = rows.flatMap((row) => (typeof row.preview === "string" ? [row.preview] : []));
        expect(
            events.includes("toggle:false") && !enabled ? stored.length : 0,
            "opt-out purges stored excerpts",
        ).toEqual(0);
        expect(events.includes("toggle:false") && !enabled ? visible.length : 0, "opt-out hides rows").toEqual(0);
        expect(JSON.stringify([stored, visible]).includes("hunter2"), "credential-like content never persists").toEqual(
            false,
        );
        expect(JSON.stringify([stored, visible]).includes("raw-secret"), "tokens never persist").toEqual(false);
        for (const value of stored as string[])
            expect(value === extractPreview(value), "stored excerpt is canonical").toEqual(true);
    },
});
