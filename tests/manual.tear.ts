import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format, parseRef } from "../plugins/fallback/src/lib/chains.ts";
import { paths } from "./plugin-host.ts";
import { pending, type Pending } from "./pending-retry.ts";

type Action = { op: "catalog" | "routeRead" | "switch"; pin: string };
const server = host<Pending, Action, string, null>({
    clock: "virtual",
    open: pending,
    close: ({ app }) => app.close?.(),
    async act({ app, data, backup }, { op, pin }) {
        const select = () => {
            app.sessions.s.model = parseRef(pin);
        };
        if (op === "catalog") app.before.list = async () => select();
        if (op === "routeRead") data.onRead = select;
        if (op === "switch")
            app.before.switchModel = async () => {
                delete app.before.switchModel;
                select();
            };
        if (await app.fail(backup)) throw new Error("Unwanted retry after a manual selection");
        return format(app.sessions.s.model!);
    },
});

export default test<Action, undefined, { server: typeof server }>({
    id: "fallback-manual",
    hosts: { server },
    maxSteps: 1,
    choices: () =>
        (["catalog", "routeRead", "switch"] as const).flatMap((op) =>
            [paths.explore[1], paths.simple[1]].map((pin) => choice<Action>({ op, pin })),
        ),
    act: (w, action) => {
        w.hosts.server.send(action);
    },
    reply(_, { action }, selected) {
        expect(selected, "manual-pin-survives-retry").toEqual(action.pin);
    },
});
