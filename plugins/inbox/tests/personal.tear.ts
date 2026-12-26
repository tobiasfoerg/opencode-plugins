import { choice, expect, host, test } from "@anomaly/tear/mbt";
import type { Plugin } from "@opencode/plugin";
import { put } from "../src/lib/attention.ts";
import { service } from "../src/lib/service.ts";
import { createStore } from "../src/lib/store.ts";
import type { Change, Row } from "../src/lib/types.ts";

const sessionID = "ses_trusted";
const query = { sessionID, filter: "all" as const };
const location = { project: { id: "project" }, directory: "/test" };
async function open() {
    const data = new Map<string, unknown>();
    const ctx = {
        location,
        session: { get: async () => ({ id: sessionID, projectID: "project", location }) },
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
    const store = createStore(ctx.storage, "personal");
    const config = { sessions: [sessionID], grants: [{ source: sessionID, event: "manual" }] };
    const { review } = await service(ctx, store, config, new AbortController().signal, true);
    await store.update((state) =>
        put(state, {
            source: sessionID,
            event: "highlight:manual",
            version: 1,
            at: 1,
            kind: "highlight",
            action: { kind: "manual" },
        }),
    );
    return { review, accepted: [] as Change[] };
}

type Snapshot = { row: Row; accepted: Change[] };
const server = host<Awaited<ReturnType<typeof open>>, Change, boolean, Snapshot>({
    open,
    async act(app, input) {
        const applied = await app.review.change!(sessionID, input);
        if (applied) app.accepted.push(input);
        return applied;
    },
    async observe(app) {
        const view = await app.review.list(query);
        return { row: view.rows[0], accepted: app.accepted.slice() };
    },
});

export default test<Change, undefined, { server: typeof server }>({
    id: "inbox-trusted-undo-race",
    hosts: { server },
    concurrency: 3,
    maxSteps: 12,
    choices(w) {
        const { row, accepted } = w.snapshots.server;
        const { id, revision, edit } = row;
        const ops: Change["op"][] = [
            row.unread ? "read" : "unread",
            row.saved ? "unsave" : "save",
            row.archived ? "restore" : "archive",
            row.resolved ? "reopen" : "resolve",
            row.snooze ? "unsnooze" : "snooze",
        ];
        return [
            ...ops.map((op) =>
                choice<Change>({ id, revision, edit, op, ...(op === "snooze" ? { until: 4102444800000 } : {}) }),
            ),
            ...accepted.slice(-3).map((previous) => choice<Change>({ ...previous })),
        ];
    },
    act(w, input) {
        w.hosts.server.send(input);
    },
    check(w) {
        const { row, accepted } = w.snapshots.server;
        expect(row.edit, "exactly-one-counter-step-per-commit").toEqual(accepted.length);
        const expected = { unread: true, saved: false, archived: false, resolved: false, snoozed: false };
        for (const [index, input] of [...accepted].sort((a, b) => a.edit! - b.edit!).entries()) {
            expect(input.edit, "no-replay-after-undo").toEqual(index);
            switch (input.op) {
                case "read":
                case "unread":
                    expected.unread = input.op === "unread";
                    break;
                case "save":
                case "unsave":
                    expected.saved = input.op === "save";
                    break;
                case "archive":
                case "restore":
                    expected.archived = input.op === "archive";
                    break;
                case "resolve":
                case "reopen":
                    expected.resolved = input.op === "resolve";
                    break;
                case "snooze":
                case "unsnooze":
                    expected.snoozed = input.op === "snooze";
                    break;
            }
        }
        expect(
            {
                unread: row.unread,
                saved: row.saved,
                archived: row.archived,
                resolved: !!row.resolved,
                snoozed: !!row.snooze,
            },
            "independent-reversible-actions",
        ).toEqual(expected);
    },
});
