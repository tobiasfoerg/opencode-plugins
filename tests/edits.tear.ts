import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { format } from "../plugins/fallback/src/lib/chains.ts";
import { base, openServer, paths } from "./plugin-host.ts";

const sessionID = "s";
const [primary, free, sol] = paths.general;
const rules = {
    full: [primary, free, sol],
    removeFree: [primary, sol],
    removeOpenAI: [primary, free],
    primaryOnly: [primary],
    disabled: [primary, free, sol],
};
type Rule = keyof typeof rules;
type Action = { op: "edit"; rule: Rule } | { op: "fail" | "prompt" | "reset" };
type Snapshot = { pending: string | null; cooling: string[]; chain: string[]; disabled: boolean };

async function open() {
    const app = await openServer();
    return { app, pending: await app.prompt(sessionID, "general") };
}

// Keep the actual request alive across saves. Only the next prompt runs
// admission again; retries within the same turn go straight to model.request.
const server = host<Awaited<ReturnType<typeof open>>, Action, boolean | null, Snapshot>({
    clock: "virtual",
    open,
    close: ({ app }) => app.close?.(),
    async act(trial, action) {
        const { app } = trial;
        if (action.op === "edit") {
            const current = await app.rpc.read();
            if ("error" in current) throw new Error(current.error);
            const config = structuredClone(current.config);
            config.agents.general = [...rules[action.rule]];
            if (action.rule === "disabled") config.disabled = { agents: ["general"], providers: [] };
            else delete config.disabled;
            const saved = await app.rpc.save({ revision: current.revision, config });
            if ("error" in saved) throw new Error(saved.error);
        } else if (action.op === "fail") {
            const retry = await app.fail(trial.pending!);
            trial.pending = retry ? await app.request(sessionID) : null;
            return retry;
        } else {
            if (action.op === "reset") await app.reset(sessionID, "general");
            trial.pending = await app.prompt(sessionID, "general");
        }
        return null;
    },
    async observe({ app, pending }) {
        const { chain, disabled, cooldowns } = await app.rpc.status({ sessionID });
        return {
            pending: pending && format(pending.model),
            cooling: Object.keys(cooldowns),
            chain,
            disabled: !!disabled,
        };
    },
});

type State = { rule: Rule; last: Action["op"]; expected: string | null; edited: boolean };
export default test<Action, State, { server: typeof server }>({
    id: "fallback-edits",
    hosts: { server },
    maxSteps: 12,
    state: () => ({ rule: "full", last: "prompt", expected: primary, edited: false }),
    choices(w) {
        const actions = [choice<Action>({ op: "prompt" })];
        if (w.snapshots.server.pending) actions.push(choice<Action>({ op: "fail" }, 5));
        else actions.push(choice<Action>({ op: "reset" }, 3));
        for (const rule of Object.keys(rules) as Rule[]) {
            if (rule !== w.state.rule) actions.push(choice<Action>({ op: "edit", rule }));
        }
        return actions;
    },
    act(w, action) {
        const { pending, cooling } = w.snapshots.server;
        w.state.edited = w.state.last === "edit";
        w.state.last = action.op;
        if (action.op === "edit") {
            w.state.rule = action.rule;
            w.state.expected = pending;
        } else if (w.state.rule === "disabled") {
            w.state.expected = action.op === "fail" ? null : base;
        } else {
            // Only exclude failures visible before this step and the request
            // that just failed. No plugin route lookup in the expectation.
            const excluded = new Set(action.op === "reset" ? [] : cooling);
            if (action.op === "fail") excluded.add(pending!.split("#")[0]);
            w.state.expected = rules[w.state.rule].find((ref) => !excluded.has(ref.split("#")[0])) ?? null;
        }
        w.hosts.server.send(action);
    },
    reply(w, { action }, result) {
        if (action.op !== "fail") return;
        const retry = w.state.rule === "disabled" ? null : w.state.expected !== null;
        expect(result, "retry-honors-current-rule").toEqual(retry);
    },
    check(w) {
        const { pending, chain, disabled } = w.snapshots.server;
        expect({ chain, disabled }, "committed-rule").toEqual({
            chain: rules[w.state.rule],
            disabled: w.state.rule === "disabled",
        });
        expect(pending, "request-after-edit").toEqual(w.state.expected);
        if (w.state.edited && w.state.last === "fail") w.collect(`fail-after-${w.state.rule}`);
    },
});
