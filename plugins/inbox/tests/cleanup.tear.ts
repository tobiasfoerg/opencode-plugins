import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { change, put } from "../src/lib/attention.ts";
import { createCleanup, type Undo } from "../src/lib/cleanup.ts";
import { createStore } from "../src/lib/store.ts";

const session = "ses_clean";
async function open() {
    let data: Parameters<Parameters<typeof createStore>[0]["set"]>[1] | undefined;
    const store = createStore(
        {
            async get() {
                return structuredClone(data);
            },
            async set(_, value) {
                data = structuredClone(value);
            },
        },
        "cleanup",
    );
    await store.update((state) => {
        state.settings.sessions = [session];
        state.since[session] = 1;
        for (const at of [1, 2, 3])
            put(state, {
                source: session,
                event: `reply:msg_${at}`,
                message: `msg_${at}`,
                version: 1,
                kind: "reply",
                at,
                preview: "All checks passed.",
            });
    });
    const cleanup = createCleanup({
        store,
        signal: new AbortController().signal,
        allowed: async () => true,
        enabled: () => true,
        model: ({ laterReply }) => (laterReply ? "archive" : "unsure"),
    });
    const selection = await cleanup.suggest(session);
    if (selection?.length !== 2) throw new Error("Missing test backlog");
    return { store, cleanup, selection, undo: undefined as Undo | undefined, archives: 0, undos: 0, saves: 0 };
}

type Op = "archive" | "undo" | "save";
type Snapshot = {
    archived: boolean[];
    read: number[];
    edits: number[];
    archives: number;
    undos: number;
    saves: number;
};
const server = host<Awaited<ReturnType<typeof open>>, Op, null, Snapshot>({
    open,
    async act(app, op) {
        const until = Date.now() + 60_000;
        if (op === "archive") {
            const undo = await app.cleanup.archive(session, app.selection, until);
            if (undo) {
                app.undo = undo;
                app.archives++;
            }
        } else if (op === "undo") {
            if (await app.undo?.(session, until)) app.undos++;
        } else if (
            await app.store.update((state) => change(state, { id: "item_2", revision: 1, edit: 0, op: "save" }, 1))
        )
            app.saves++;
        return null;
    },
    async observe({ store, archives, undos, saves }) {
        return store.read(({ items }) => ({
            archives,
            undos,
            saves,
            archived: items.map((i) => i.archived),
            read: items.map((i) => i.read),
            edits: items.map((i) => i.edit ?? 0),
        }));
    },
});
export default test<Op, undefined, { server: typeof server }>({
    id: "inbox-older-reply-race",
    hosts: { server },
    concurrency: 3,
    maxSteps: 10,
    choices: () => [choice<Op>("archive", 3), choice<Op>("save"), choice<Op>("undo", 2)],
    act(w, op) {
        w.hosts.server.send(op);
    },
    check(w) {
        const { archives, undos, saves, read, edits, archived } = w.snapshots.server;
        expect(archives + saves <= 1 && undos <= archives, "one-winner-no-replay").toEqual(true);
        expect(read, "archive-preserves-receipts").toEqual([0, 0, 0]);
        expect(archived, "atomic-selection").toEqual([archives > undos, archives > undos, false]);
        expect(edits, "only-selected-versions-advance").toEqual([archives + undos, archives + undos + saves, 0]);
    },
});
