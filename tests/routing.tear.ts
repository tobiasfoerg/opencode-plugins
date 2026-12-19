import { choice, expect, host, test } from "@anomaly/tear/mbt";
import {
    catalog,
    chainFor,
    fallback,
    format,
    parseRef,
    recover,
    validate,
} from "../plugins/fallback/src/lib/chains.ts";
import type { Cooldowns } from "../plugins/fallback/src/lib/types.ts";

const primary = "a/main#high";
const approved = [primary, "b/fast#low", "c/last"];
const models = catalog(
    ["d/unapproved", "a/main", "b/fast", "c/last"].map((id) => ({
        ...parseRef(id),
        variants: ["high", "low"],
    })),
);
const config = validate({
    cooldownSeconds: 1,
    patterns: {
        "a/*": ["a/main#low", "missing/model", "b/fast#low", "c/last"],
        "b/*": ["d/unapproved"],
    },
});

type Action = { op: "fail" | "prompt" | "advance" };
type Route = { current: string | null; failed: Cooldowns; now: number };

const routing = host<Route, Action, null, { current: string | null }>({
    open: () => ({ current: primary, failed: {}, now: 0 }),
    act(route, action) {
        const chain = chainFor(config, "build", "a", primary);
        if (action.op === "fail") {
            const retry = fallback(chain, models, parseRef(route.current), route, route.now, config.cooldownSeconds);
            route.failed = retry.failed;
            route.current = retry.target ?? null;
        } else {
            if (action.op === "advance") route.now += 1000;
            const next = recover(chain, models, { preferred: primary, failed: route.failed }, route.now);
            route.current = next ? format(next) : null;
            route.failed = Object.fromEntries(Object.entries(route.failed).filter(([, until]) => until > route.now));
        }
        return null;
    },
    observe: (route) => ({ current: route.current }),
});

export default test<Action, { failures: number }, { routing: typeof routing }>({
    id: "fallback-routing",
    maxSteps: 10,
    // One session serializes its retry and prompt hooks.
    hosts: { routing },
    state: () => ({ failures: 0 }),
    choices(w) {
        const actions = [choice<Action>({ op: "prompt" }), choice<Action>({ op: "advance" })];
        if (w.snapshots.routing.current) actions.push(choice<Action>({ op: "fail" }, 3));
        return actions;
    },
    act(w, action) {
        if (action.op === "fail") w.state.failures++;
        if (action.op === "advance") w.state.failures = 0;
        w.hosts.routing.send(action);
    },
    check(w) {
        const expected = approved[w.state.failures] ?? null;
        expect(w.snapshots.routing.current, w.state.failures ? "approved-retry-order" : "original-variant").toEqual(
            expected,
        );
    },
});
