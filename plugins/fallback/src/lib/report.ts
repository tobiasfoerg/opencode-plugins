import type { Report, ReportQuery, ReportSource, Usage } from "./report-types.ts";

export type Fact = { id: string; session: string; at: number } & (
    | { kind: "begin"; child: boolean; selected: string | null }
    | { kind: "start"; message: string; agent: string; model: string }
    | { kind: "end"; message: string; ok: boolean; tokens: number | null; cost: number | null }
    | { kind: "hop"; agent: string; from: string; to: string | null; reason: string; attempt: number }
    | { kind: "retry"; attempt: number; message: string }
    | { kind: "manual" | "cooldown" | "success" | "failure" | "interrupt" | "blocked" | "gap" }
);
export type History = {
    enabled: boolean;
    days: number;
    enabledSource?: ReportSource;
    daysSource?: ReportSource;
    since: number | null;
    gaps: number;
    facts: Fact[];
};

function usage(): Usage {
    return { steps: 0, tokens: null, cost: null, tokenSamples: 0, costSamples: 0 };
}

function add(row: Usage, end?: Extract<Fact, { kind: "end" }>) {
    row.steps++;
    if (end?.tokens != null) {
        row.tokenSamples++;
        row.tokens = (row.tokens ?? 0) + end.tokens;
    }
    if (end?.cost != null) {
        row.costSamples++;
        row.cost = (row.cost ?? 0) + end.cost;
    }
}

export function range(query: ReportQuery, now: number) {
    const period = query.range ?? "7d";
    if (period === "custom") {
        const { from, to } = query;
        if (
            from == null ||
            to == null ||
            !Number.isSafeInteger(from) ||
            !Number.isSafeInteger(to) ||
            from < 0 ||
            from >= to
        )
            throw new Error("Choose a valid date range.");
        return { from, to };
    }
    if (!["today", "7d", "30d"].includes(period)) throw new Error("Unknown report range.");
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (period === "today" ? 0 : period === "7d" ? 6 : 29));
    return { from: start.getTime(), to: now + 1 };
}

type Hop = Extract<Fact, { kind: "hop" }>;
type Start = Extract<Fact, { kind: "start" }>;
type Run = {
    child: boolean;
    selected: string | null;
    inRange: boolean;
    first?: number;
    hop?: Hop;
    scheduled?: Extract<Fact, { kind: "retry" }>;
    consumed?: boolean;
    step?: Start;
    matching?: boolean;
    verified?: number;
    ambiguous?: boolean;
};

// Replay only sanitized, ordered observations. A retry can reuse the same
// assistant ID, so never deduplicate attempts by assistant ID alone.
export function summarize(history: History, query: ReportQuery, session: string, now: number): Report {
    const { from, to } = range(query, now);
    const scope = query.scope ?? "session";
    const result: Report = {
        ...usage(),
        from,
        to,
        scope,
        enabled: history.enabled,
        days: history.days,
        enabledSource: history.enabledSource ?? "builtin",
        daysSource: history.daysSource ?? "builtin",
        since: history.since,
        gaps: history.gaps,
        executions: 0,
        affected: 0,
        hops: 0,
        recovered: 0,
        failed: 0,
        interrupted: 0,
        unknown: 0,
        blocked: 0,
        recoveryMs: null,
        nativeRetries: 0,
        manual: 0,
        cooldown: 0,
        exhausted: 0,
        models: [],
        agents: [],
        fallbacks: [],
    };
    const models = new Map<string, Report["models"][number]>();
    const agents = new Map<string, Report["agents"][number]>();
    const reasons = new Map<string, Report["fallbacks"][number]>();
    const runs = new Map<string, Run>();
    let elapsed = 0;
    function finishStep(run: Run, end?: Extract<Fact, { kind: "end" }>) {
        const step = run.step;
        if (!step) return;
        run.step = undefined;
        if (run.matching && end?.ok && end.at >= step.at) run.verified = end.at;
        run.matching = false;
        if (step.at < from || step.at >= to) return;
        const modelKey = JSON.stringify([step.model, run.selected]);
        const agentKey = JSON.stringify([step.agent, run.child]);
        const model = models.get(modelKey) ?? { ...usage(), model: step.model, selected: run.selected };
        const agent = agents.get(agentKey) ?? { ...usage(), agent: step.agent, child: run.child };
        models.set(modelKey, model);
        agents.set(agentKey, agent);
        for (const row of [result, model, agent]) add(row, end);
    }
    function finish(run: Run, outcome?: Fact["kind"]) {
        finishStep(run);
        if (run.first === undefined) return;
        if (outcome === "failure") result.failed++;
        else if (outcome === "interrupt") result.interrupted++;
        else if (outcome === "success" && !run.ambiguous && run.verified !== undefined && run.verified >= run.first) {
            result.recovered++;
            elapsed += run.verified - run.first;
        } else result.unknown++;
    }
    for (const fact of history.facts) {
        if (fact.at >= to || (scope === "session" && fact.session !== session)) continue;
        const included = fact.at >= from && fact.at < to;
        const run = runs.get(fact.session);
        if (fact.kind === "begin") {
            if (run) finish(run);
            runs.set(fact.session, { child: fact.child, selected: fact.selected, inRange: included });
            if (included) result.executions++;
            continue;
        }
        if (fact.kind === "manual" || fact.kind === "cooldown") {
            if (included) result[fact.kind]++;
            if (run?.hop) run.ambiguous = true;
            continue;
        }
        if (!run) {
            if (included) result.gaps++;
            continue;
        }
        switch (fact.kind) {
            case "hop": {
                if (run.hop?.to && !run.consumed) run.ambiguous = true;
                if (!run.inRange && included) {
                    run.inRange = true;
                    result.executions++;
                }
                if (included) {
                    if (run.first === undefined) {
                        run.first = fact.at;
                        result.affected++;
                    }
                    if (fact.to) result.hops++;
                    else result.exhausted++;
                    const { agent, from: source, to: target, reason } = fact;
                    const key = JSON.stringify([agent, source, target, reason]);
                    const row = reasons.get(key) ?? { agent, from: source, to: target, reason, count: 0 };
                    row.count++;
                    reasons.set(key, row);
                }
                if (!included && run.first !== undefined) run.ambiguous = true;
                run.verified = undefined;
                run.hop = fact;
                run.scheduled = undefined;
                run.consumed = false;
                run.matching = false;
                break;
            }
            case "retry":
                if (run.hop?.to && !run.consumed && run.hop.attempt === fact.attempt && fact.at >= run.hop.at) {
                    run.scheduled = fact;
                    run.consumed = true;
                } else {
                    if (included) result.nativeRetries++;
                    if (run.hop && !run.verified) run.ambiguous = true;
                }
                break;
            case "start":
                finishStep(run);
                run.step = fact;
                run.matching =
                    run.scheduled &&
                    run.scheduled.at <= fact.at &&
                    run.scheduled.message === fact.message &&
                    run.hop?.agent === fact.agent &&
                    run.hop.to === fact.model;
                if (run.scheduled && !run.matching) run.ambiguous = true;
                run.scheduled = undefined;
                break;
            case "end":
                if (run.step?.message === fact.message) finishStep(run, fact);
                else if (included) {
                    result.gaps++;
                    run.ambiguous = true;
                }
                break;
            case "blocked":
                finishStep(run);
                if (included) {
                    if (!run.inRange) result.executions++;
                    result.blocked++;
                }
                runs.delete(fact.session);
                break;
            default:
                finish(run, fact.kind);
                runs.delete(fact.session);
        }
    }
    for (const run of runs.values()) finish(run);
    if (result.recovered) result.recoveryMs = Math.round(elapsed / result.recovered);
    result.models = [...models.values()].sort((a, b) => b.steps - a.steps);
    result.agents = [...agents.values()].sort((a, b) => b.steps - a.steps);
    result.fallbacks = [...reasons.values()].sort((a, b) => b.count - a.count);
    return result;
}
