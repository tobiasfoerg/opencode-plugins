import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format, parseRef } from "../plugins/fallback/src/lib/chains.ts";
import { paths } from "./plugin-host.ts";
import { pending, type Pending } from "./pending-retry.ts";

type Action = { op: "normal" | "lateEvent" | "secondFailure"; pin: string };
const server = host<Pending, Action, (string | null)[], null>({
    clock: "virtual",
    open: pending,
    close: ({ app }) => app.close?.(),
    async act({ app, data, backup, revoke }, { op, pin }) {
        data.rejectWrite = true;
        const retry = await app.fail(backup, { retry: true, delay: 500 });
        if (retry !== false || data.rejectWrite || format(app.sessions.s.model!) !== paths.general[2]) {
            throw new Error("Missing interrupted switch");
        }
        await revoke(true);
        if (op === "secondFailure") data.rejectWrite = true;
        if (op === "lateEvent") {
            // The session has accepted the pin. Deliver its notification
            // during the next prompt's catalog lookup, before its route read.
            app.before.confirmation = (publish) => {
                delete app.before.confirmation;
                app.before.list = publish;
            };
        }
        await app.pin("s", parseRef(pin));
        if (format(app.sessions.s.model!) !== pin) throw new Error("Manual selection failed");
        const models = [];
        for (let i = 0; i < 2; i++) {
            const request = await app.prompt("s", "general");
            models.push(request && format(request.model));
        }
        if (data.rejectWrite || app.before.list) throw new Error("Missed the requested interleaving");
        return models;
    },
});

export default test<Action, undefined, { server: typeof server }>({
    id: "fallback-reselection",
    hosts: { server },
    maxSteps: 1,
    choices: () =>
        (["normal", "lateEvent", "secondFailure"] as const).flatMap((op) =>
            [paths.general[1], paths.explore[1]].map((pin) => choice<Action>({ op, pin })),
        ),
    act: (w, action) => {
        w.hosts.server.send(action);
    },
    reply(_, { action }, result) {
        expect(result, "manual-pin-on-both-prompts").toEqual([action.pin, action.pin]);
    },
});
