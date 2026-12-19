import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format } from "../plugins/fallback/src/lib/chains.ts";
import { openServer, paths } from "./plugin-host.ts";

const [primary, free, original] = paths.general;
const targets = { disable: null, remove: null, replace: paths.simple[1], variant: `${original}#low` };
type Action = { op: keyof typeof targets; first: number; native: boolean };
type Reply = {
    saved: boolean;
    early: (string | null)[];
    writes: string[];
    queued: string | null;
    after: string | null;
};

async function open() {
    const writes: string[] = [];
    const data = new (class extends Map<string, unknown> {
        set(key: string, value: unknown) {
            if (!(value && typeof value === "object" && "pending" in value)) writes.push(key);
            return super.set(key, value);
        }
    })();
    const app = await openServer(data);
    const draft = await app.rpc.read();
    if ("error" in draft) throw new Error(draft.error);
    const requests = await Promise.all(
        ["a", "b", "queued", "after"].map(async (id) => {
            const request = await app.prompt(id, "general");
            if (!request || !(await app.fail(request))) throw new Error("Missing first retry");
            const backup = await app.request(id);
            if (format(backup.model) !== free) throw new Error("Wrong first backup");
            return backup;
        }),
    );
    writes.length = 0;
    return { app, data, draft, requests, writes };
}

type Trial = Awaited<ReturnType<typeof open>>;
function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

async function race({ app, data, draft, requests, writes }: Trial, edits: Action[]): Promise<Reply[]> {
    const editors = await Promise.all(edits.map(() => openServer(data)));
    const { first, native } = edits[0];
    async function fail(index: number) {
        const request = requests[index];
        const retry = await app.fail(request, native ? { retry: true, delay: 500 } : { retry: false });
        if (!retry) return null;
        // Check the switch itself. A subsequent request may already be
        // blocked by the edit when it reaches the dispatch guard.
        if (index < 2) return format(app.sessions[request.sessionID].model!);
        return format((await app.request(request.sessionID)).model);
    }

    // Both switches have started. Keep one paused while the other completes,
    // the editors race on one revision, and a third retry joins the queue.
    const gates = [0, 1].map(() => ({ entered: signal(), release: signal() }));
    app.before.switchModel = async (id) => {
        if (id !== "a" && id !== "b") return;
        const gate = gates[id === "a" ? 0 : 1];
        gate.entered.resolve();
        await gate.release.promise;
    };
    try {
        const switching = [fail(0), fail(1)];
        await Promise.all(gates.map((g) => g.entered.promise));
        const saves = edits.map(({ op }, i) => {
            const config = structuredClone(draft.config);
            const target = targets[op];
            if (op === "disable") config.disabled = { agents: ["general"], providers: [] };
            else config.agents.general = target ? [primary, free, target] : [primary, free];
            return editors[i].rpc.save({ config, revision: draft.revision });
        });
        const queued = fail(2);
        gates[first].release.resolve();
        await switching[first];
        gates[1 - first].release.resolve();
        const results = await Promise.all(saves);
        const outcome = { early: await Promise.all(switching), queued: await queued, after: await fail(3), writes };
        return results.map((result) => {
            if ("error" in result && !result.error.includes("Reload before saving")) throw new Error(result.error);
            return { saved: !("error" in result), ...outcome };
        });
    } finally {
        for (const gate of gates) gate.release.resolve();
        for (const editor of editors) await editor.close?.();
    }
}

const server = host<Trial, Action, Reply, null>({
    clock: "virtual",
    open,
    close: ({ app }) => app.close?.(),
    act: async (trial, edit) => (await race(trial, [edit]))[0],
    round: race,
});

export default test<Action, { editors: number; winners: string[] }, { server: typeof server }>({
    id: "fallback-retry-saves",
    hosts: { server },
    maxSteps: 1,
    concurrency: 3,
    state: () => ({ editors: 0, winners: [] }),
    choices: () =>
        (Object.keys(targets) as Action["op"][]).flatMap((op) =>
            [0, 1].flatMap((first) => [true, false].map((native) => choice<Action>({ op, first, native }))),
        ),
    act(w, edit) {
        w.state.editors++;
        w.hosts.server.send(edit);
    },
    reply(w, { action }, reply) {
        const result = reply as Reply;
        if (!result.saved) return;
        w.state.winners.push(action.op);
        expect(result.early, "switches-already-started").toEqual([original, original]);
        expect(result.queued, "queued-retry-uses-winner").toEqual(targets[action.op]);
        expect(result.after, "acknowledged-edit-stands").toEqual(targets[action.op]);
        expect(result.writes.slice(0, 2).sort(), "both-routes-written").toEqual(["route/a", "route/b"]);
        expect(result.writes[2], "save-waits-for-both-switches").toEqual("config");
        expect(result.writes.filter((key) => key === "config").length, "one-config-write").toEqual(1);
    },
    check(w) {
        if (!w.state.editors) return;
        expect(w.state.winners.length, "one-accepted-edit").toEqual(1);
        w.collect(`editors-${w.state.editors}`);
        w.collect(`saved-${w.state.winners[0]}`);
    },
});
