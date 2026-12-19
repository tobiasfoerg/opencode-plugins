import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format, parseRef } from "../plugins/fallback/src/lib/chains.ts";
import { base, openServer, paths } from "./plugin-host.ts";
import { pending, type Pending } from "./pending-retry.ts";

type Action = { op: "remove" | "disable"; interrupt: boolean; pin: string | null };
type Reply = { scheduled: string | null; prompt: string | null };

// Keep only the session and native storage across a plugin restart. The
// editor is a separate location, so the new instance gets no local reload.
const server = host<Pending, Action, Reply, null>({
    clock: "virtual",
    open: pending,
    async act({ app, data, backup }, { op, interrupt, pin }) {
        data.rejectWrite = interrupt;
        const retry = await app.fail(backup, { retry: true, delay: 500 });
        if (retry !== !interrupt || data.rejectWrite || format(app.sessions.s.model!) !== paths.general[2]) {
            throw new Error("Did not reach the intended switch boundary");
        }
        const session = structuredClone(app.sessions.s);
        await app.close?.();
        const fresh = await openServer(data);
        const editor = await openServer(data);
        try {
            fresh.sessions.s = session;
            const draft = structuredClone(await editor.rpc.read());
            if ("error" in draft) throw new Error(draft.error);
            if (op === "disable") draft.config.disabled = { agents: ["general"], providers: [] };
            else draft.config.agents.general = paths.general.slice(0, 2);
            const saved = await editor.rpc.save({ revision: draft.revision, config: draft.config });
            if ("error" in saved) throw new Error(saved.error);
            if (pin) await fresh.pin("s", parseRef(pin));
            let scheduled = null;
            if (retry) {
                try {
                    scheduled = format((await fresh.request("s")).model);
                } catch (error) {
                    if (!(error instanceof Error && error.message.startsWith("Fallback selection changed.")))
                        throw error;
                }
            }
            const next = await fresh.prompt("s", "general");
            return { scheduled, prompt: next && format(next.model) };
        } finally {
            await Promise.all([fresh.close?.(), editor.close?.()]);
        }
    },
});

export default test<Action, undefined, { server: typeof server }>({
    id: "fallback-reload",
    hosts: { server },
    maxSteps: 1,
    choices: () =>
        (["remove", "disable"] as const).flatMap((op) =>
            [false, true].flatMap((interrupt) =>
                [null, paths.explore[1], paths.simple[1], paths.general[1]].map((pin) =>
                    choice<Action>({ op, interrupt, pin }),
                ),
            ),
        ),
    act: (w, action) => {
        w.hosts.server.send(action);
    },
    reply(_, { action }, result) {
        expect(result, "reload-honors-current-selection").toEqual({
            scheduled: action.interrupt ? null : action.pin,
            prompt: action.pin ?? (action.op === "disable" ? base : null),
        });
    },
});
