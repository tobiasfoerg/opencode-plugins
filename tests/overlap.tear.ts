import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format } from "../plugins/fallback/src/lib/chains.ts";
import { openServer, paths } from "./plugin-host.ts";

type Action = { op: "removeOpenAI" | "disable"; timing: "before" | "during" };

async function open() {
    const app = await openServer();
    const initial = await app.prompt("s", "general");
    if (!initial || !(await app.fail(initial))) throw new Error("Missing first retry");
    const backup = await app.request("s");
    const draft = await app.rpc.read();
    if ("error" in draft) throw new Error(draft.error);
    return { app, backup, draft };
}

const server = host<Awaited<ReturnType<typeof open>>, Action, string[], null>({
    clock: "virtual",
    open,
    close: ({ app }) => app.close?.(),
    async act({ app, backup, draft }, action) {
        const config = structuredClone(draft.config);
        if (action.op === "disable") config.disabled = { agents: ["general"], providers: [] };
        else config.agents.general = paths.general.slice(0, 2);

        const order = [format(backup.model)];
        const save = async () => {
            const result = await app.rpc.save({ revision: draft.revision, config });
            if ("error" in result) throw new Error(result.error);
            order.push("saved");
        };
        // The backup fails. Race its retry with an editor committing the
        // same change either before the hook or during its catalog lookup.
        if (action.timing === "before") await save();
        else app.before.list = save;
        if (await app.fail(backup, { retry: true, delay: 500 })) order.push(format((await app.request("s")).model));
        return order;
    },
});

export default test<Action, undefined, { server: typeof server }>({
    id: "fallback-overlap",
    hosts: { server },
    maxSteps: 1,
    choices: () =>
        (["removeOpenAI", "disable"] as const).flatMap((op) => [
            choice<Action>({ op, timing: "before" }),
            choice<Action>({ op, timing: "during" }),
        ]),
    act: (w, action) => {
        w.hosts.server.send(action);
    },
    reply(_, __, order) {
        expect(order, "no-retry-after-revocation").toEqual([paths.general[1], "saved"]);
    },
});
