import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { format } from "../plugins/fallback/src/lib/chains.ts";
import { paths } from "./plugin-host.ts";
import { pending, type Pending } from "./pending-retry.ts";

// Stronger than checking at selection: can a save revoke a retry that
// OpenCode has already accepted, before the next model.request hook?
type Action = { op: "remove" | "disable"; timing: "lookup" | "scheduled" };
const server = host<Pending, Action, string | null, null>({
    clock: "virtual",
    open: pending,
    close: ({ app }) => app.close?.(),
    async act({ app, backup, revoke }, { op, timing }) {
        const save = () => revoke(op === "disable");
        if (timing === "lookup") app.before.list = save;
        const retry = await app.fail(backup, { retry: true, delay: 500 });
        if (timing === "scheduled") await save();
        if (!retry) return null;
        try {
            return format((await app.request("s")).model);
        } catch (error) {
            if (error instanceof Error && error.message.startsWith("Fallback selection changed.")) return null;
            throw error;
        }
    },
});

export default test<Action, undefined, { server: typeof server }>({
    id: "fallback-dispatch",
    hosts: { server },
    maxSteps: 1,
    choices: () =>
        (["remove", "disable"] as const).flatMap((op) =>
            (["lookup", "scheduled"] as const).map((timing) => choice<Action>({ op, timing })),
        ),
    act: (w, action) => {
        w.hosts.server.send(action);
    },
    reply(_, __, next) {
        assert(
            next !== paths.general[2],
            "no-revoked-model-at-request",
            `Request still selected ${JSON.stringify(next)}`,
        );
    },
});
