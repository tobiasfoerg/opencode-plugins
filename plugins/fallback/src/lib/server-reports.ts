import { createHash, randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { format, object } from "./chains.ts";
import { notifications, type Notifications } from "./notify.ts";
import { summarize, type Fact, type History } from "./report.ts";
import type { ReportChange, ReportOverrideKey, ReportOverrides, ReportQuery } from "./report-types.ts";
import type { ModelRef } from "./types.ts";

const digest = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32);
const day = 86400000;
const limit = 2048;
const defaultEnabled = true;
const defaultDays = 30;

function readReportOptions(ctx: Plugin.Context): ReportOverrides {
    const raw = (ctx.options as { reports?: unknown } | undefined)?.reports;
    if (raw === undefined) return {};
    if (!object(raw) || Object.keys(raw).some((name) => name !== "enabled" && name !== "days"))
        throw new Error("Invalid report options.");
    const options: ReportOverrides = {};
    if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== "boolean") throw new Error("Invalid report options.");
        options.enabled = raw.enabled;
    }
    if (raw.days !== undefined) {
        if (!Number.isInteger(raw.days) || (raw.days as number) < 1 || (raw.days as number) > 90)
            throw new Error("Invalid report options.");
        options.days = raw.days as number;
    }
    return options;
}

function readOverrides(value: unknown): ReportOverrides {
    if (
        !object(value) ||
        Object.keys(value).some((name) => name !== "enabled" && name !== "days") ||
        (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
        (value.days !== undefined &&
            (!Number.isInteger(value.days) || (value.days as number) < 1 || (value.days as number) > 90))
    )
        throw new Error("Invalid report history.");
    const overrides: ReportOverrides = {};
    if (value.enabled !== undefined) overrides.enabled = value.enabled;
    if (value.days !== undefined) overrides.days = value.days as number;
    return overrides;
}

function applyPreferences(history: History, overrides: ReportOverrides, options: ReportOverrides) {
    history.enabled = overrides.enabled ?? options.enabled ?? defaultEnabled;
    history.days = overrides.days ?? options.days ?? defaultDays;
    history.enabledSource =
        overrides.enabled !== undefined ? "override" : options.enabled !== undefined ? "options" : "builtin";
    history.daysSource = overrides.days !== undefined ? "override" : options.days !== undefined ? "options" : "builtin";
}

function resetKeys(value: unknown): ReportOverrideKey[] | undefined {
    if (value === undefined) return;
    if (value === true) return ["enabled", "days"];
    if (!Array.isArray(value) || value.some((name) => name !== "enabled" && name !== "days"))
        throw new Error("Invalid report settings.");
    return [...new Set(value)] as ReportOverrideKey[];
}
// Separate from the configuration and route barriers. Never wait for this
// queue from a prompt, switch, retry, or dispatch hook.
const queues = new Map<string, Promise<void>>();
const disabled = new Set<string>();
const missed = new Set<string>();
const instances = new Map<string, number>();

function interruptCoverage(history: History) {
    const open = new Set<string>();
    for (const f of history.facts) {
        if (f.kind === "begin") open.add(f.session);
        if (
            f.kind === "success" ||
            f.kind === "failure" ||
            f.kind === "blocked" ||
            f.kind === "interrupt" ||
            f.kind === "gap"
        )
            open.delete(f.session);
    }
    for (const session of open) history.facts.push({ kind: "gap", session, at: Date.now(), id: randomUUID() });
    history.gaps++;
}

export function reports(
    ctx: Plugin.Context,
    signal: AbortSignal,
    defaultModel?: (agent: string) => Promise<ModelRef | null | undefined>,
    sharedNotifications?: Notifications,
) {
    const notify = sharedNotifications ?? notifications(ctx, signal);
    const options = readReportOptions(ctx);
    const directory = ctx.location?.directory;
    const started = Date.now();
    const workspace = ctx.location?.workspaceID;
    const key = `reports/v1/${digest(JSON.stringify([ctx.location?.project.id, directory, workspace]))}`;
    const deletions = new Set<string>();
    let overrides: ReportOverrides = {};
    type Observation = { fact: Fact; beginID?: string };
    let batch: { tail: Promise<void>; items: Observation[] } | undefined;
    let pending = 0;
    let overflow = false;
    function queue<T>(task: () => Promise<T>) {
        const work = (queues.get(key) ?? Promise.resolve()).then(task);
        const done = work.then(
            () => {},
            () => {
                missed.add(key);
            },
        );
        queues.set(key, done);
        void done.then(() => {
            if (queues.get(key) === done) queues.delete(key);
        });
        return work;
    }
    async function load(): Promise<History> {
        const data = await ctx.storage.get(key);
        if (data === undefined) {
            overrides = {};
            const history: History = {
                enabled: false,
                days: defaultDays,
                since: started,
                gaps: 0,
                facts: [],
            };
            applyPreferences(history, overrides, options);
            if (!history.enabled) history.since = null;
            return history;
        }
        if (!object(data) || !Array.isArray(data.facts) || typeof data.gaps !== "number")
            throw new Error("Invalid report history.");
        if (Object.hasOwn(data, "overrides")) {
            overrides = readOverrides(data.overrides);
        } else {
            if (
                (data.enabled !== undefined && typeof data.enabled !== "boolean") ||
                !Number.isInteger(data.days) ||
                (data.days as number) < 1 ||
                (data.days as number) > 90
            )
                throw new Error("Invalid report history.");
            overrides = {};
            if (data.enabled === false) overrides.enabled = false;
            if ((data.days as number) !== defaultDays) overrides.days = data.days as number;
        }
        const history: History = {
            enabled: false,
            days: defaultDays,
            since: typeof data.since === "number" ? data.since : null,
            gaps: data.gaps,
            facts: data.facts as Fact[],
        };
        const previousCoverage = history.since != null || history.facts.length > 0;
        applyPreferences(history, overrides, options);
        if (history.enabled) history.since ??= started;
        if (deletions.size) history.facts = history.facts.filter((f) => !deletions.has(f.session));
        if (missed.has(key) && history.enabled && previousCoverage) {
            // A missing event can hide a selection change or execution boundary.
            // Invalidate every open run before appending any new observation.
            interruptCoverage(history);
        }
        return history;
    }
    async function save(history: History, dirty: boolean) {
        const cutoff = Date.now() - history.days * day;
        const retained = history.facts.filter((f) => f.at >= cutoff);
        if (retained.length !== history.facts.length || retained.length > limit) {
            history.facts = retained.slice(-limit);
            history.since = history.facts[0]?.at ?? (history.enabled ? Date.now() : null);
            history.gaps++;
            dirty = true;
        }
        if (dirty || deletions.size || (missed.has(key) && history.enabled)) {
            missed.delete(key);
            await ctx.storage.set(key, {
                overrides: { ...overrides },
                since: history.since,
                gaps: history.gaps,
                facts: history.facts,
            });
            deletions.clear();
        }
        if (history.enabled) disabled.delete(key);
        else disabled.add(key);
    }
    async function check(id: string) {
        const info = await ctx.session.get({ sessionID: id });
        if (
            !directory ||
            info.location.directory !== directory ||
            ("workspaceID" in info.location ? info.location.workspaceID : undefined) !== workspace ||
            info.projectID !== ctx.location.project.id
        )
            throw new Error("Open a session in this project.");
        return info;
    }
    async function read(query: ReportQuery) {
        if (query.scope !== undefined && query.scope !== "project" && query.scope !== "session")
            throw new Error("Invalid scope.");
        await check(query.sessionID);
        return queue(async () => {
            const history = await load();
            await save(history, false);
            return summarize(history, query, digest(query.sessionID), Date.now());
        });
    }
    async function change(input: ReportChange) {
        const { days, enabled: active, clear, sessionID, resetOverrides } = input;
        if (
            (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 90)) ||
            (active !== undefined && typeof active !== "boolean") ||
            (clear !== undefined && typeof clear !== "boolean")
        )
            throw new Error("Invalid report settings.");
        const reset = resetKeys(resetOverrides);
        await check(sessionID);
        return queue(async () => {
            const history = await load();
            const wasEnabled = history.enabled;
            if (reset) {
                for (const name of reset) delete overrides[name];
            }
            if (days !== undefined) overrides.days = days;
            if (active !== undefined) overrides.enabled = active;
            applyPreferences(history, overrides, options);
            if (wasEnabled && !history.enabled) interruptCoverage(history);
            if (clear) {
                history.facts = [];
                history.since = null;
                history.gaps = 0;
                missed.delete(key);
            }
            if (history.enabled) history.since ??= Date.now();
            await save(history, true);
            return summarize(history, { sessionID }, digest(sessionID), Date.now());
        });
    }
    async function append(history: History, { fact, beginID }: Observation) {
        if (fact.at < (history.since ?? 0) || history.facts.some((f) => f.id === fact.id)) return;
        if (beginID) {
            const info = await check(beginID);
            if (fact.kind === "begin") {
                fact.child = Boolean(info.parentID && !info.fork);
                const selected =
                    info.model ??
                    (info.agent && defaultModel ? await defaultModel(info.agent).catch(() => null) : null);
                fact.selected = selected ? format(selected) : null;
            }
        } else if (!history.facts.some((f) => f.session === fact.session && f.kind === "begin")) return;
        history.facts.push(fact);
    }
    function record(fact: Fact, beginID?: string) {
        // The initial storage read is queued before the subscription. Keep early
        // observations in order, then check the persisted choice before writing.
        if (!directory || disabled.has(key)) return;
        if (overflow) return;
        if (pending >= 256) {
            // A write already in flight must not consume this gap.
            overflow = true;
            void queue(async () => {
                overflow = false;
                missed.add(key);
            });
            return;
        }
        pending++;
        // Combine only adjacent observations. A read, clear, settings change
        // or another instance's write closes the batch immediately.
        if (batch && batch.tail === queues.get(key)) {
            batch.items.push({ fact, beginID });
            return;
        }
        const items = [{ fact, beginID }];
        void queue(async () => {
            if (batch?.items === items) batch = undefined;
            try {
                const history = await load();
                if (!history.enabled) return;
                const size = history.facts.length;
                const gaps = history.gaps;
                for (const item of items) {
                    try {
                        await append(history, item);
                    } catch {
                        interruptCoverage(history);
                    }
                }
                await save(history, size !== history.facts.length || gaps !== history.gaps);
            } finally {
                pending -= items.length;
            }
        });
        batch = { tail: queues.get(key)!, items };
    }
    function remove(id: string) {
        void queue(async () => {
            const session = digest(id);
            deletions.add(session);
            const history = await load();
            if (!history.enabled && history.since === null && !history.facts.length) {
                deletions.clear();
                return;
            }
            await save(history, false);
        }).catch(() => {});
    }
    function mark(id: string, kind: "manual" | "cooldown", eventID?: string, at = Date.now()) {
        if (directory && !disabled.has(key))
            record({ kind, session: digest(id), at, id: eventID ? digest(eventID) : randomUUID() }, id);
    }
    function hop(
        id: string,
        agent: string,
        from: string,
        to: string | null,
        reason: string,
        attempt: number,
        at: number,
    ) {
        if (directory && !disabled.has(key))
            record({ kind: "hop", session: digest(id), agent, from, to, reason, attempt, at, id: randomUUID() });
    }
    async function watch() {
        const events = ctx.event.subscribe({
            signal,
            types: [
                "session.execution.started",
                "session.execution.failed",
                "session.execution.succeeded",
                "session.execution.interrupted",
                "session.step.started",
                "session.step.ended",
                "session.step.failed",
                "session.retry.scheduled",
            ],
        });
        for await (const event of events) {
            if (
                event.location &&
                (event.location.directory !== directory ||
                    (event.location.workspaceID !== undefined && event.location.workspaceID !== workspace))
            )
                continue;
            const blocked =
                event.type === "session.execution.failed" && event.data.error?.type === "provider.content-filter";
            if (blocked) void notify.contentFilter(event.data.sessionID, event.id).catch(() => {});
            if (disabled.has(key)) continue;
            const base = { id: digest(event.id), session: digest(event.data.sessionID), at: event.created };
            switch (event.type) {
                case "session.execution.started":
                    record({ ...base, kind: "begin", child: false, selected: null }, event.data.sessionID);
                    break;
                case "session.execution.succeeded":
                    record({ ...base, kind: "success" });
                    break;
                case "session.execution.failed":
                    record({ ...base, kind: blocked ? "blocked" : "failure" });
                    break;
                case "session.execution.interrupted":
                    record({ ...base, kind: "interrupt" });
                    break;
                case "session.retry.scheduled":
                    record({
                        ...base,
                        kind: "retry",
                        attempt: event.data.attempt,
                        message: digest(event.data.assistantMessageID),
                    });
                    break;
                case "session.step.started":
                    record({
                        ...base,
                        kind: "start",
                        agent: event.data.agent,
                        model: format(event.data.model),
                        message: digest(event.data.assistantMessageID),
                    });
                    break;
                case "session.step.ended":
                case "session.step.failed": {
                    const { tokens, cost, assistantMessageID, finish } = event.data;
                    const total =
                        tokens &&
                        tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
                    record({
                        ...base,
                        kind: "end",
                        message: digest(assistantMessageID),
                        ok: event.type === "session.step.ended" && (finish === "stop" || finish === "tool-calls"),
                        // 2.6.4 emits all-zero usage for a stream without a usage frame.
                        tokens: total !== undefined && Number.isFinite(total) && total > 0 ? total : null,
                        cost:
                            cost !== undefined &&
                            Number.isFinite(cost) &&
                            (cost > 0 || (cost === 0 && total && total > 0))
                                ? cost
                                : null,
                    });
                }
            }
        }
    }
    if (directory) {
        const first = !instances.has(key);
        instances.set(key, (instances.get(key) ?? 0) + 1);
        signal.addEventListener(
            "abort",
            () => {
                const count = (instances.get(key) ?? 1) - 1;
                if (count) instances.set(key, count);
                else {
                    instances.delete(key);
                    disabled.delete(key);
                    missed.delete(key);
                }
            },
            { once: true },
        );
        void queue(async () => {
            if (first) missed.add(key);
            const history = await load();
            if (!history.enabled) missed.delete(key);
            await save(history, history.enabled);
        }).catch(() => {});
        void watch().catch(() => {
            missed.add(key);
        });
    }
    function safe<A extends unknown[]>(callback: (...args: A) => void) {
        return (...args: A) => {
            try {
                callback(...args);
            } catch {
                missed.add(key);
            }
        };
    }
    return { read, change, mark: safe(mark), hop: safe(hop), remove: safe(remove) };
}
