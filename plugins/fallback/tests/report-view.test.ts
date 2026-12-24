import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { ToolEditor } from "@opencode/plugin/promise/tool";
import { reportCSV, reportJSON, reportText } from "../src/lib/report-view.ts";
import { registerTools } from "../src/lib/tools.ts";
import type { Report } from "../src/lib/report-types.ts";
import type { Settings, Status } from "../src/lib/types.ts";

const report: Report = {
    scope: "session",
    from: 1_700_000_000_000,
    to: 1_700_000_086_400,
    enabled: true,
    days: 1,
    since: 1_699_999_000_000,
    gaps: 2,
    steps: 4,
    tokens: 1200,
    cost: 0.0123,
    tokenSamples: 3,
    costSamples: 2,
    executions: 4,
    affected: 3,
    hops: 2,
    recovered: 1,
    failed: 1,
    interrupted: 0,
    unknown: 1,
    blocked: 1,
    recoveryMs: 1250,
    nativeRetries: 2,
    manual: 1,
    cooldown: 3,
    exhausted: 1,
    models: [
        {
            model: '=cmd|"/C calc"!A0',
            selected: "provider/model",
            steps: 4,
            tokens: 1200,
            cost: 0.0123,
            tokenSamples: 3,
            costSamples: 2,
        },
    ],
    agents: [
        {
            agent: "agent",
            child: true,
            steps: 4,
            tokens: 1200,
            cost: 0.0123,
            tokenSamples: 3,
            costSamples: 2,
        },
    ],
    fallbacks: [{ agent: "agent", from: "a/model", to: "b/model", reason: "rate limit", count: 2 }],
};

test("report text covers totals, quality gaps and each detail section", () => {
    const text = reportText(report);
    for (const value of [
        "Coverage gaps: 2",
        "Cost: $0.0123",
        "Cost coverage: 2 / 4 (50.0%)",
        "Executions: 4",
        "Affected executions: 3",
        "Recovery rate: 33.3%",
        "Fallback hops: 2",
        "Recovered: 1",
        "Failed: 1",
        "Interrupted: 0",
        "Unknown outcomes: 1",
        "Blocked: 1",
        "Average recovery time: 1.3s",
        "Native retries: 2",
        "Non-plugin model selections: 1",
        "Cooldown recoveries: 3",
        "Exhausted chains: 1",
    ])
        assert(text.includes(value), value);
    assert.ok(text.indexOf("Recovered:") < text.indexOf("Cost:"));
    assert.match(reportText(report, "Models"), /selected provider\/model/);
    assert.match(reportText(report, "Agents"), /agent · child/);
    assert.match(reportText(report, "Fallbacks"), /a\/model → b\/model · rate limit · 2/);
    const standalone = { ...report, executions: 1, affected: 0, recovered: 0, failed: 0, unknown: 0, blocked: 1 };
    const standaloneText = reportText(standalone);
    assert.match(standaloneText, /Blocked: 1/);
    assert.doesNotMatch(standaloneText, /Recovery rate/);
});

test("report CSV escapes spreadsheet formulas and quotes", () => {
    const csv = reportCSV(report);
    assert.match(csv, /"'=cmd\|""\/C calc""!A0"/);
    assert.match(csv, /"rate limit"/);
    assert.match(csv, /"blocked","1"/);
    assert.equal(reportJSON(report), JSON.stringify(report, null, 2));
    assert.match(reportJSON(report), /"blocked": 1/);
});

test("fallback_report accepts only a session range and returns aggregate totals", async () => {
    const registered: Record<
        string,
        { execute(input: unknown, context: { sessionID: string; signal: AbortSignal }): Promise<{ content: string }> }
    > = {};
    const editor: ToolEditor = {
        list: () => [],
        get: () => undefined,
        namespace() {},
        add(tool) {
            registered[tool.name] = tool as unknown as (typeof registered)[string];
        },
        update() {},
        remove() {},
    };
    const requested: unknown[] = [];
    registerTools(editor, {
        async settings(): Promise<Settings> {
            throw new Error("Not implemented");
        },
        async status(): Promise<Status> {
            throw new Error("Not implemented");
        },
        async approve() {
            return false;
        },
        async usage(query) {
            requested.push(query);
            return report;
        },
    });
    const response = JSON.parse(
        (
            await registered.fallback_report.execute(
                { range: "30d" },
                { sessionID: "sensitive-session-id", signal: new AbortController().signal },
            )
        ).content,
    );
    assert.deepEqual(requested, [{ sessionID: "sensitive-session-id", scope: "session", range: "30d" }]);
    assert.equal(response.steps, report.steps);
    assert.equal(response.cost, report.cost);
    assert.equal(response.executions, report.executions);
    assert.equal(response.blocked, report.blocked);
    assert.equal("models" in response || "agents" in response || "fallbacks" in response, false);
    assert.equal("since" in response || "gaps" in response || "days" in response, false);
    assert.equal(JSON.stringify(response).includes("sensitive-session-id"), false);
});
