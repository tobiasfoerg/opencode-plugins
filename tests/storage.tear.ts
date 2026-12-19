import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { format } from "../plugins/fallback/src/lib/chains.ts";
import { paths } from "./plugin-host.ts";
import { pending, type Pending } from "./pending-retry.ts";

type Action = { op: "remove" | "disable"; interrupt: boolean };
const server = host<Pending, Action, string | null, null>({
    clock: "virtual",
    open: pending,
    close: ({ app }) => app.close?.(),
    async act({ app, backup, data, revoke }, { op, interrupt }) {
        data.rejectWrite = interrupt;
        const retry = await app.fail(backup, { retry: true, delay: 500 });
        if (data.rejectWrite) throw new Error("Missed the route write");
        if (retry !== !interrupt) throw new Error("Unexpected retry decision after route write");
        if (format(app.sessions.s.model!) !== paths.general[2]) throw new Error("Missed the model switch");
        await revoke(op === "disable");
        const next = await app.prompt("s", "general");
        return next && format(next.model);
    },
});

export default test<Action, undefined, { server: typeof server }>({
    id: "fallback-storage",
    hosts: { server },
    maxSteps: 1,
    choices: () =>
        (["remove", "disable"] as const).flatMap((op) =>
            [false, true].map((interrupt) => choice<Action>({ op, interrupt })),
        ),
    act: (w, action) => {
        w.hosts.server.send(action);
    },
    reply(_, __, next) {
        assert(
            next !== paths.general[2],
            "no-revoked-backup-on-new-prompt",
            `Next prompt selected ${JSON.stringify(next)}`,
        );
    },
});
