import type { Report, Usage } from "./report-types.ts";

export type Section = "Overview" | "Models" | "Agents" | "Fallbacks";

function usage(row: Usage) {
    const coverage = (n: number) =>
        row.steps ? `${n} / ${row.steps} (${((100 * n) / row.steps).toFixed(1)}%)` : "No samples";
    const cost =
        row.cost === null ? "Unavailable" : `$${row.cost.toFixed(4)}${row.costSamples < row.steps ? " (partial)" : ""}`;
    return [
        `Steps: ${row.steps}`,
        `Tokens: ${row.tokens?.toLocaleString() ?? "Unavailable"} · Token coverage: ${coverage(row.tokenSamples)}`,
        `Cost: ${cost} · Cost coverage: ${coverage(row.costSamples)}`,
    ].join("\n");
}

export function reportText(r: Report, section: Section | "Summary" = "Overview"): string {
    switch (section) {
        case "Models":
            return (
                r.models
                    .map((row) => `${row.model} · selected ${row.selected ?? "unknown"}\n${usage(row)}`)
                    .join("\n\n") || "No model usage recorded."
            );
        case "Agents":
            return (
                r.agents.map((row) => `${row.agent}${row.child ? " · child" : ""}\n${usage(row)}`).join("\n\n") ||
                "No agent usage recorded."
            );
        case "Fallbacks":
            return (
                r.fallbacks
                    .map((row) => `${row.agent}: ${row.from} → ${row.to ?? "no backup"} · ${row.reason} · ${row.count}`)
                    .join("\n") || "No fallback events recorded."
            );
        case "Summary":
        case "Overview": {
            const lines = [
                `Fallback report · ${r.scope}`,
                `${new Date(r.from).toLocaleDateString()} – ${new Date(r.to - 1).toLocaleDateString()}`,
                `Executions: ${r.executions} · Blocked: ${r.blocked} · Affected executions: ${r.affected}`,
            ];
            if (r.affected) {
                lines.push(
                    `Recovered: ${r.recovered} · Recovery rate: ${((100 * r.recovered) / r.affected).toFixed(1)}%`,
                    `Failed: ${r.failed} · Interrupted: ${r.interrupted} · Unknown outcomes: ${r.unknown}`,
                    `Fallback hops: ${r.hops} · Exhausted chains: ${r.exhausted}`,
                );
                if (r.recoveryMs !== null) lines.push(`Average recovery time: ${(r.recoveryMs / 1000).toFixed(1)}s`);
            } else if (r.executions) lines.push("No fallback decisions observed.");
            else lines.push("No executions recorded in this window.");
            lines.push("", usage(r), `Tracking: ${r.enabled ? "enabled" : "disabled"}`);
            if (section === "Summary") {
                if (r.gaps || r.since === null || r.since > r.from)
                    lines.push("Partial coverage. See Fallback: Reports.");
            } else {
                lines.push(
                    `Coverage start: ${r.since === null ? "No history" : new Date(r.since).toLocaleString()} · Coverage gaps: ${r.gaps}`,
                    `Retention: ${r.days} days`,
                    "",
                    `Native retries: ${r.nativeRetries} · Cooldown recoveries: ${r.cooldown}`,
                    `Non-plugin model selections: ${r.manual}`,
                );
            }
            return lines.join("\n");
        }
    }
}

type Cell = string | number | boolean | null;
function csvCell(value: Cell): string {
    let text = String(value ?? "");
    if (/^[=+\-@]/.test(text.trimStart())) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
}

export function reportCSV(report: Report): string {
    const { models, agents, fallbacks, days, ...summary } = report;
    const columns = [
        "section",
        "entity",
        "selected",
        "child",
        "from",
        "to",
        "reason",
        "count",
        "steps",
        "tokens",
        "tokenSamples",
        "cost",
        "costSamples",
        "metric",
        "value",
    ];
    const rows = [columns.map(csvCell).join(",")];
    function add(section: Section, fields: Record<string, Cell>) {
        rows.push(columns.map((key) => csvCell(key === "section" ? section : fields[key])).join(","));
    }
    for (const [metric, value] of Object.entries({ ...summary, retentionDays: days }))
        add("Overview", { metric, value });
    for (const { model, ...row } of models) add("Models", { entity: model, ...row });
    for (const { agent, ...row } of agents) add("Agents", { entity: agent, ...row });
    for (const { agent, ...row } of fallbacks) add("Fallbacks", { entity: agent, ...row });
    return rows.join("\n");
}

export function reportJSON(report: Report): string {
    return JSON.stringify(report, null, 2);
}
