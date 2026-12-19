import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format } from "../src/lib/chains.ts";
import type { Config } from "../src/lib/types.ts";
import { base, openServer, paths, unwrap, type Server } from "./plugin-host.ts";

type Action =
    | { op: "prompt" }
    | { op: "status" }
    | { op: "read" }
    | { op: "save"; cooldown: number; revision: string; config: Config; round: number };
type Reply =
    | { op: "prompt"; model: string | null }
    | { op: "status"; agent: string | null; selected: string | null; chain: string[] }
    | { op: "read"; cooldown: number }
    | { op: "save"; saved: boolean; startRevision: string; cooldown?: number; error?: string };
type Snapshot = { config: Config; revision: string; selected: string | null; chain: string[] };
type State = { expectedCooldown: number; round: number; usedRevisions: string[] };

async function open() {
    const app = await openServer();
    app.sessions.s = { agent: "general" };
    return app;
}

const server = host<Server, Action, Reply, Snapshot>({
    clock: "virtual",
    open,
    close: (app) => app.close?.(),
    async act(app, action) {
        if (action.op === "prompt") {
            const request = await app.prompt("s", "general");
            return { op: "prompt", model: request ? format(request.model) : null };
        }
        if (action.op === "status") {
            const status = await app.rpc.status({ sessionID: "s" });
            return { op: "status", agent: status.agent, selected: status.selected, chain: status.chain };
        }
        if (action.op === "read") {
            const settings = unwrap(await app.rpc.read());
            return { op: "read", cooldown: settings.config.cooldownSeconds };
        }
        const config = structuredClone(action.config);
        config.cooldownSeconds = action.cooldown;
        const result = await app.rpc.save({ revision: action.revision, config });
        if ("error" in result) {
            return { op: "save", saved: false, startRevision: action.revision, error: result.error };
        }
        return {
            op: "save",
            saved: true,
            startRevision: action.revision,
            cooldown: result.config.cooldownSeconds,
        };
    },
    async observe(app) {
        const status = await app.rpc.status({ sessionID: "s" });
        const settings = unwrap(await app.rpc.read());
        return {
            config: settings.config,
            revision: settings.revision,
            selected: status.selected,
            chain: status.chain,
        };
    },
});

export default test<Action, State, { server: typeof server }>({
    id: "fallback-refresh",
    hosts: { server },
    maxSteps: 10,
    concurrency: 2,
    state: () => ({ expectedCooldown: 600, round: -1, usedRevisions: [] }),
    choices(w) {
        const snapshot = w.snapshots.server;
        const current = snapshot.config.cooldownSeconds;
        const first = current === 120 ? 121 : 120;
        const second = [120, 121, 122].find((value) => value !== current && value !== first)!;
        return [
            choice<Action>({ op: "prompt" }),
            choice<Action>({ op: "status" }),
            choice<Action>({ op: "read" }),
            choice<Action>({
                op: "save",
                cooldown: first,
                revision: snapshot.revision,
                config: snapshot.config,
                round: w.step,
            }),
            choice<Action>({
                op: "save",
                cooldown: second,
                revision: snapshot.revision,
                config: snapshot.config,
                round: w.step,
            }),
        ];
    },
    act(w, action) {
        w.hosts.server.send(action);
    },
    reply(w, { action }, reply) {
        if (action.op === "save") {
            const result = reply as Extract<Reply, { op: "save" }>;
            if (w.state.round !== action.round) {
                w.state.round = action.round;
                w.state.usedRevisions = [];
            }
            if (result.saved) {
                expect(result.cooldown, "save-returns-committed-cooldown").toEqual(action.cooldown);
                expect(w.state.usedRevisions.includes(result.startRevision), "one-save-wins-each-revision").toEqual(
                    false,
                );
                w.state.usedRevisions.push(result.startRevision);
                w.state.expectedCooldown = action.cooldown;
            } else {
                expect((result.error ?? "").includes("Reload before saving"), "stale-save-rejected").toEqual(true);
            }
        } else if (action.op === "prompt") {
            const result = reply as Extract<Reply, { op: "prompt" }>;
            expect(result.model, "prompt-admits-general-primary").toEqual(paths.general[0]);
        } else if (action.op === "status") {
            const result = reply as Extract<Reply, { op: "status" }>;
            expect(result.agent, "status-agent").toEqual("general");
            expect(result.chain, "status-chain").toEqual(paths.general);
            expect([base, paths.general[0]].includes(result.selected ?? ""), "status-selected").toEqual(true);
        } else {
            const result = reply as Extract<Reply, { op: "read" }>;
            expect(
                Number.isInteger(result.cooldown) && result.cooldown >= 1 && result.cooldown <= 86400,
                "read-cooldown-valid",
            ).toEqual(true);
        }
    },
    check(w) {
        const snapshot = w.snapshots.server;
        expect(snapshot.config.cooldownSeconds, "last-save-persisted").toEqual(w.state.expectedCooldown);
        expect(snapshot.chain, "chain-matches-general-rule").toEqual(paths.general);
        expect(snapshot.selected, "selection-matches-general-rule").toEqual(paths.general[0]);
    },
});
