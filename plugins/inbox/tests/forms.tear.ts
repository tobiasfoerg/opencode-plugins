import { choice, expect, host, test } from "@anomaly/tear/mbt";
import type { Plugin } from "@opencode/plugin";
import { registerCommands } from "../src/lib/command.ts";
import type { Change, Row } from "../src/lib/types.ts";

type Stage = "item" | "action" | "confirm" | "status";
type Form = { id: string; fields: [{ key: Stage }] };
type Action = { op: "open" | "advance" | "cancel" | "replay" | "revise" | "optOut" | "edit" };
type Snapshot = { stage: Stage | null; excerpt: boolean; changes: Change[] };
type State = Snapshot & { revision: number; edit: number; previews: boolean; unread: boolean };
const sessionID = "synthetic";
const preview = "Synthetic excerpt";

async function open() {
    const abort = new AbortController();
    const events = new TransformStream();
    const writer = events.writable.getWriter();
    const changes: Change[] = [];
    const forms = new Map<string, Form>();
    let lastID = "";
    let execute!: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>;
    const ctx = {
        command: {
            transform(add: (editor: unknown) => void) {
                add({
                    add(command: { execute: typeof execute }) {
                        execute = command.execute;
                    },
                });
                return { dispose() {} };
            },
        },
        event: { subscribe: () => events.readable },
        permission: { list: async () => [] },
        session: {
            form: {
                list: async () => [...forms.values()],
                create: async (form: Form) => {
                    forms.set(form.id, form);
                },
                cancel: async ({ formID }: { formID: string }) => {
                    forms.delete(formID);
                },
            },
        },
    } as unknown as Plugin.Context;
    const row: Row = {
        id: "i1",
        revision: 1,
        edit: 0,
        source: sessionID,
        at: 1,
        kind: "reply",
        unread: true,
        archived: false,
        saved: false,
        snooze: 0,
        preview,
    };
    const invalidate = await registerCommands(
        ctx,
        {
            list: async () => ({ enabled: true, writable: true, gap: false, rows: [{ ...row }] }),
            change: async (_, change) => {
                changes.push(change);
                row.edit = row.edit! + 1;
                row.unread = change.op === "unread";
                return true;
            },
        },
        abort.signal,
        { time: () => "now" },
    );
    if (!invalidate) throw new Error("Missing command");
    const current = () => [...forms.values()][0];
    return {
        async close() {
            abort.abort();
            await writer.close();
        },
        async act({ op }: Action) {
            if (op === "open") return execute({ sessionID, prompt: { text: "all" } });
            if (op === "revise" || op === "optOut" || op === "edit") {
                if (op === "revise") row.revision++;
                if (op === "edit") row.edit = row.edit! + 1;
                if (op === "optOut") delete row.preview;
                return invalidate();
            }
            const form = current();
            const id = op === "replay" ? lastID : form.id;
            const key = op === "replay" ? "confirm" : form.fields[0].key;
            const answers = {
                item: row.id,
                action: row.unread ? "read" : "unread",
                confirm: "confirm",
                status: "done",
            };
            const type = op === "cancel" ? "form.cancelled" : "form.replied";
            forms.delete(id);
            lastID = id;
            await writer.write({ type, data: { sessionID, id, answer: { [key]: answers[key] } } });
            // The watcher reads its next event only after processing the reply.
            await writer.write({ type: "barrier", data: {} });
        },
        observe(): Snapshot {
            if (forms.size > 1) throw new Error("Overlapping Inbox forms");
            const form = current();
            return {
                stage: form?.fields[0].key ?? null,
                excerpt: !!form && JSON.stringify(form).includes(preview),
                changes: changes.slice(),
            };
        },
    };
}

const server = host<Awaited<ReturnType<typeof open>>, Action, null, Snapshot>({
    open,
    close: (app) => app.close(),
    async act(app, action) {
        await app.act(action);
        return null;
    },
    async observe(app) {
        return app.observe();
    },
});

export default test<Action, State, { server: typeof server }>({
    id: "inbox-command-consent",
    hosts: { server },
    maxSteps: 16,
    state: () => ({ stage: null, excerpt: false, changes: [], revision: 1, edit: 0, previews: true, unread: true }),
    choices(w) {
        const actions = [choice<Action>({ op: "open" }, w.state.stage ? 1 : 6), choice<Action>({ op: "replay" })];
        if (w.state.stage) actions.push(choice<Action>({ op: "advance" }, 8), choice<Action>({ op: "cancel" }));
        if (w.state.previews) actions.push(choice<Action>({ op: "optOut" }));
        return [...actions, choice<Action>({ op: "revise" }), choice<Action>({ op: "edit" })];
    },
    act(w, action) {
        const state = w.state;
        const { op } = action;
        if (op === "open") state.stage = "item";
        if (op === "cancel") state.stage = null;
        if (op === "advance" && state.stage) {
            if (state.stage === "confirm") {
                state.changes.push({
                    id: "i1",
                    revision: state.revision,
                    edit: state.edit++,
                    op: state.unread ? "read" : "unread",
                });
                state.unread = !state.unread;
            }
            state.stage = ({ item: "action", action: "confirm", confirm: "status", status: null } as const)[
                state.stage
            ];
        }
        if (op === "revise" || op === "edit" || op === "optOut") {
            if (op === "revise") state.revision++;
            if (op === "edit") state.edit++;
            if (op === "optOut") state.previews = false;
            if (state.stage !== "status") state.stage = null;
        }
        state.excerpt = state.previews && state.stage !== null && state.stage !== "status";
        w.hosts.server.send(action);
    },
    check(w) {
        const { stage, excerpt, changes } = w.state;
        expect(w.snapshots.server, "only-current-confirmation-writes").toEqual({
            stage,
            excerpt,
            changes: [...changes],
        });
    },
});
