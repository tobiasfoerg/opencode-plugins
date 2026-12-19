import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format } from "../plugins/fallback/src/lib/chains.ts";
import { openServer, paths, type Agent, type Server } from "./plugin-host.ts";

type Action = { op: "prompt" | "fail" | "reset"; agent: Agent };
type Reply = "blocked" | "reset" | { model: string; retry: boolean | null };
type Snapshot = { sessionID: string; agent: Agent; selected: string | null; cooling: string[] }[];
const server = host<Server, Action & { sessionID: string }, Reply, Snapshot>({
    clock: "virtual",
    open: () => openServer(),
    close: (app) => app.close?.(),
    async act(app, { sessionID, op, agent }) {
        if (op === "reset") {
            await app.reset(sessionID, agent);
            return "reset";
        }
        const request = await app.prompt(sessionID, agent);
        if (!request) return "blocked";
        return { model: format(request.model), retry: op === "fail" ? await app.fail(request) : null };
    },
    async observe(app) {
        return Promise.all(
            Object.entries(app.sessions).map(async ([sessionID, { agent }]) => {
                const { selected, cooldowns } = await app.rpc.status({ sessionID });
                return { sessionID, agent, selected, cooling: Object.keys(cooldowns).sort() };
            }),
        );
    },
});

type State = { step: number; slot: number; failures: Record<string, number> };
export default test<Action, State, { server: typeof server }>({
    id: "fallback-server",
    hosts: { server },
    maxSteps: 12,
    concurrency: 2,
    state: () => ({ step: 0, slot: 0, failures: {} }),
    choices: () =>
        (Object.keys(paths) as Agent[]).flatMap((agent) => [
            choice<Action>({ op: "fail", agent }, 5),
            choice<Action>({ op: "prompt", agent }),
            choice<Action>({ op: "reset", agent }),
        ]),
    act(w, action) {
        // Each session admits one prompt at a time; different sessions overlap.
        if (w.state.step !== w.step) {
            w.state.step = w.step;
            w.state.slot = 0;
        }
        w.hosts.server.send({ ...action, sessionID: `s${w.state.slot++}` });
    },
    reply(w, { action: { sessionID, agent, op } }, result) {
        const key = `${sessionID}:${agent}`;
        const failures = w.state.failures[key] ?? 0;
        const chain = paths[agent];
        if (op === "reset") {
            w.state.failures[key] = 0;
        } else if (failures === chain.length) {
            expect(result, "exhausted-prompt-blocked").toEqual("blocked");
        } else {
            expect(result, "approved-request-and-retry").toEqual({
                model: chain[failures],
                retry: op === "fail" ? failures + 1 < chain.length : null,
            });
            if (op === "fail") w.state.failures[key] = failures + 1;
        }
    },
    check(w) {
        for (const { sessionID, agent, selected, cooling } of w.snapshots.server) {
            const failures = w.state.failures[`${sessionID}:${agent}`] ?? 0;
            const chain = paths[agent];
            expect(selected, "agent-model-and-variant").toEqual(chain[Math.min(failures, chain.length - 1)]);
            expect(cooling, "session-agent-cooldowns").toEqual(
                chain
                    .slice(0, failures)
                    .map((ref) => ref.split("#")[0])
                    .sort(),
            );
            if (failures === chain.length) w.collect("exhausted");
            else if (failures === chain.length - 1)
                w.collect(chain.length === 3 ? "agent-to-openai" : "pattern-to-openai");
        }
    },
});
