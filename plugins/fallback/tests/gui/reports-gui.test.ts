import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { reportCSV, reportJSON } from "../../src/lib/report-view.ts";
import { createWindowHost, type MockState, type RpcCall } from "./window-host.ts";

const captured = vi.hoisted(() => ({
    setup: undefined as ((ctx: unknown) => void) | undefined,
}));

vi.mock("@opencode/plugin", () => ({
    default: {
        defineWindow(setup: (ctx: unknown) => void) {
            captured.setup = setup;
            return {};
        },
    },
}));

vi.mock("@opencode/ui", () => {
    const make = (type: string, props: Record<string, unknown>, children: unknown[] = []) => ({
        type,
        ...props,
        children: [children].flat(),
    });
    return {
        default: {
            text: (text: string) => ({ text }),
            button: (props: Record<string, unknown>) => make("button", props),
            row: (props: Record<string, unknown>, children: unknown[] = []) => make("row", props, children),
            col: (props: Record<string, unknown>, children: unknown[] = []) => make("col", props, children),
            frame: (props: Record<string, unknown>, children: unknown[] = []) => make("frame", props, children),
            settingsList: (props: Record<string, unknown>, children: unknown[] = []) =>
                make("settingsList", props, children),
            settingsRow: (props: Record<string, unknown>, children: unknown[] = []) =>
                make("settingsRow", props, children),
            field: (props: Record<string, unknown>) => make("field", props),
            select: (props: Record<string, unknown>) => make("select", props),
            tabs: (props: Record<string, unknown>) => make("tabs", props),
            switch: (props: Record<string, unknown>) => make("switch", props),
        },
    };
});

// Evaluate the public GUI entry against the mocked Rune host modules.
import "../../src/gui.ts";

function windowHost() {
    const setup = captured.setup;
    if (!setup) throw new Error("GUI setup was not registered");
    return createWindowHost(setup);
}

function lastDialog(state: MockState) {
    const dialog = state.dialogs.at(-1);
    if (!dialog) throw new Error("Expected a dialog");
    return dialog;
}

function reportInput(call: RpcCall | undefined) {
    if (!call) throw new Error("Expected an RPC call");
    return call.input as {
        sessionID: string;
        scope?: string;
        range?: string;
        from?: number;
        to?: number;
        enabled?: boolean;
        days?: number;
        clear?: boolean;
    };
}

test("Rune reports open for the routed session by default and switch sections", async () => {
    const { state, commands, calls, text, change, get, flush } = windowHost();
    await commands.reports.run();
    await flush();
    assert.equal(state.open, "fallback-reports");
    assert.equal(state.page.id, "fallback-reports");
    assert.equal(state.page.title, "Reports");
    assert.deepEqual(calls[0], {
        method: "report",
        input: { sessionID: "one", scope: "session", range: "7d" },
        options: { server: "remote", directory: "/repo" },
    });
    assert.equal(get("report-scope").value, "session");
    assert.equal(get("report-range").value, "7d");
    assert.equal(get("report-tabs").value, "Overview");
    assert.match(text(), /Fallback report · session/);
    assert.match(text(), /Retention: 30 days/);
    assert.match(text(), /Steps: 12/);

    change("report-tabs", "Models");
    assert.match(text(), /a\/one/);
    assert.match(text(), /selected a\/one/);
    assert.match(text(), /b\/two/);
    change("report-tabs", "Agents");
    assert.match(text(), /build/);
    assert.match(text(), /helper · child/);
    change("report-tabs", "Fallbacks");
    assert.match(text(), /build: a\/one → b\/two · HTTP 503 · 2/);
    assert.equal(calls.length, 1);
});

test("Rune reports offer today, 7d, 30d and validated custom date ranges", async () => {
    const { state, commands, calls, text, change, get, press, flush } = windowHost();
    await commands.reports.run();
    await flush();

    change("report-range", "today");
    await flush();
    assert.equal(reportInput(calls.at(-1)).range, "today");
    assert.equal(reportInput(calls.at(-1)).from, undefined);
    assert.match(text(), /Fallback report · session/);

    change("report-range", "30d");
    await flush();
    assert.equal(reportInput(calls.at(-1)).range, "30d");
    assert.match(text(), /Fallback report · session/);

    const before = calls.length;
    change("report-range", "custom");
    await flush();
    assert.equal(calls.length, before);
    assert.match(text(), /YYYY-MM-DD/);

    get("report-from").editor!.SetText("2026-02-30");
    get("report-to").editor!.SetText("2026-03-02");
    await press("report-apply-range");
    assert.equal(calls.length, before);
    assert.match(text(), /YYYY-MM-DD/);

    get("report-from").editor!.SetText("2026-03-05");
    get("report-to").editor!.SetText("2026-03-02");
    await press("report-apply-range");
    assert.equal(calls.length, before);
    assert.match(text(), /From must be on or before To/);

    get("report-from").editor!.SetText("2026-03-01");
    get("report-to").editor!.SetText("2026-03-02");
    await press("report-apply-range");
    assert.equal(calls.length, before + 1);
    assert.deepEqual(calls.at(-1)!.input, {
        sessionID: "one",
        scope: "session",
        range: "custom",
        from: new Date(2026, 2, 1, 0, 0, 0, 0).getTime(),
        to: new Date(2026, 2, 3).getTime(),
    });
    assert.equal(state.page.id, "fallback-reports");
});

test("Rune reports require an explicit project selection before project queries", async () => {
    const { state, commands, calls, text, change, get, flush } = windowHost();
    state.sessions = [
        { id: "one", serverId: "remote", directory: "/repo", projectId: "p1" },
        { id: "two", serverId: "remote", directory: "/work", projectId: "p2" },
        { id: "zz", serverId: "remote", directory: "/work", projectId: "p2" },
        { id: "four", serverId: "remote", directory: "/work-other", projectId: "p2" },
        { id: "other", serverId: "other", directory: "/elsewhere", projectId: "p3" },
    ];
    await commands.reports.run();
    await flush();
    assert.equal(calls.length, 1);

    change("report-scope", "project");
    await flush();
    assert.equal(calls.length, 1);
    assert.match(text(), /Choose a project/);
    assert.deepEqual(
        get("report-project")
            .options!.map((option) => option.value)
            .sort(),
        ["p1|/repo", "p2|/work", "p2|/work-other"],
    );

    change("report-project", "p2|/work");
    await flush();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], {
        method: "report",
        input: { sessionID: "two", scope: "project", range: "7d" },
        options: { server: "remote", directory: "/work" },
    });
    assert.match(text(), /Fallback report · project/);

    change("report-project", "p2|/work-other");
    await flush();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], {
        method: "report",
        input: { sessionID: "four", scope: "project", range: "7d" },
        options: { server: "remote", directory: "/work-other" },
    });
});

test("Rune collection defaults on, confirms resuming after opt-out and respects read-only", async () => {
    const { state, commands, calls, text, toggle, get, flush } = windowHost();
    await commands.reports.run();
    await flush();
    assert.equal(get("report-collection-toggle").checked, true);
    assert.match(text(), /Tracking: enabled/);
    await toggle("report-collection-toggle", false);
    assert.equal(get("report-collection-toggle").checked, false);

    const before = calls.length;
    state.confirm = false;
    await toggle("report-collection-toggle", true);
    assert.equal(calls.length, before);
    const declined = lastDialog(state);
    assert.match(declined.title!, /Enable project collection/);
    assert.match(declined.body!, /project \/repo/);
    assert.match(declined.body!, /Only future events/);
    assert.equal(declined.confirmLabel, "Enable collection");

    state.confirm = true;
    await toggle("report-collection-toggle", true);
    const enabled = calls.findLast((call) => call.method === "reportChange");
    assert.ok(enabled);
    assert.deepEqual(enabled.input, { sessionID: "one", enabled: true });
    assert.deepEqual(enabled.options, { server: "remote", directory: "/repo" });
    assert.equal(calls.at(-1)!.method, "report");
    assert.equal(get("report-collection-toggle").checked, true);
    assert.match(text(), /Tracking: enabled/);

    state.confirm = false;
    const dialogs = state.dialogs.length;
    await toggle("report-collection-toggle", false);
    assert.equal(state.dialogs.length, dialogs);
    assert.deepEqual(calls.filter((call) => call.method === "reportChange").at(-1)!.input, {
        sessionID: "one",
        enabled: false,
    });
    assert.equal(get("report-collection-toggle").checked, false);

    state.writable = false;
    assert.equal(get("report-collection-toggle").disabled, true);
    assert.equal(get("report-retention").disabled, true);
    assert.equal(get("report-retention-save").disabled, true);
    assert.equal(get("report-clear").disabled, true);
    assert.match(text(), /read-only/);
});

test("Rune retention accepts only 1 to 90 days and reloads the current report after changes", async () => {
    const { state, commands, calls, text, get, press, flush } = windowHost();
    await commands.reports.run();
    await flush();
    assert.equal(get("report-retention").editor!.Text(), "30");
    assert.equal(get("report-retention-save").disabled, true);

    for (const invalid of ["0", "91", "30 days", ""]) {
        get("report-retention").editor!.SetText(invalid);
        await press("report-retention-save");
        assert.match(text(), /1 to 90 days/);
        assert.equal(calls.filter((call) => call.method === "reportChange").length, 0);
    }

    get("report-retention").editor!.SetText("14");
    await press("report-retention-save");
    const changed = calls.find((call) => call.method === "reportChange");
    assert.ok(changed);
    assert.deepEqual(changed.input, { sessionID: "one", days: 14 });
    assert.equal(calls.at(-1)!.method, "report");
    assert.equal(get("report-retention").editor!.Text(), "14");
    assert.equal(get("report-retention-save").disabled, true);
    assert.match(text(), /Retention: 14 days/);
    assert.match(text(), /Steps: 12/);
    assert.equal(state.page.id, "fallback-reports");
});

test("Rune clear asks for destructive confirmation and refreshes the report", async () => {
    const { state, commands, calls, text, change, press, flush } = windowHost();
    await commands.reports.run();
    await flush();

    state.confirm = false;
    await press("report-clear");
    const cancelled = lastDialog(state);
    assert.match(cancelled.title!, /Clear collected events/);
    assert.match(cancelled.body!, /cannot be undone/);
    assert.equal(cancelled.destructive, true);
    assert.equal(calls.filter((call) => call.method === "reportChange").length, 0);

    state.confirm = true;
    await press("report-clear");
    const cleared = calls.find((call) => call.method === "reportChange");
    assert.ok(cleared);
    assert.deepEqual(cleared.input, { sessionID: "one", clear: true });
    assert.equal(calls.at(-1)!.method, "report");
    assert.match(text(), /Steps: 0/);
    change("report-tabs", "Models");
    assert.match(text(), /No model usage recorded/);
});

test("Rune exports the displayed report as local CSV or JSON only on explicit press", async () => {
    const { state, commands, get, find, press, text, flush } = windowHost();
    await commands.reports.run();
    await flush();
    assert.equal(state.exports, undefined);
    assert.ok(find("report-export-csv"));
    assert.ok(find("report-export-json"));
    const shown = { ...state.report, scope: "session" as const };

    await Promise.all([press("report-export-csv"), press("report-export-csv")]);
    assert.equal(state.exports!.length, 1);
    assert.equal(state.exports![0].name, "fallback-report-session.csv");
    assert.equal(state.exports![0].content, reportCSV(shown));

    await press("report-export-json");
    assert.equal(state.exports!.length, 2);
    assert.equal(state.exports![1].name, "fallback-report-session.json");
    assert.equal(state.exports![1].content, reportJSON(shown));

    state.exportError = "Export permission denied";
    await press("report-export-csv");
    assert.equal(state.error, "Export permission denied");
    assert.equal(state.exports!.length, 2);

    state.exportSupported = false;
    text();
    assert.equal(find("report-export-csv"), undefined);
    assert.equal(find("report-export-json"), undefined);
    assert.equal(get("report-tabs").value, "Overview");
    assert.match(text(), /not available/);
});

test("Rune reports surface server errors and reset project selection when the server changes", async () => {
    const { state, commands, calls, text, change, press, get, flush } = windowHost();
    state.sessions = [
        { id: "one", serverId: "remote", directory: "/repo", projectId: "p1" },
        { id: "two", serverId: "remote", directory: "/work", projectId: "p2" },
    ];
    state.reportError = "Open a session in this project.";
    await commands.reports.run();
    await flush();
    assert.match(text(), /Open a session in this project/);

    state.reportError = undefined;
    await press("report-reload");
    assert.doesNotMatch(text(), /Open a session in this project/);
    assert.match(text(), /Fallback report/);

    change("report-scope", "project");
    change("report-project", "p2|/work");
    await flush();
    assert.equal(reportInput(calls.at(-1)).sessionID, "two");

    state.server = "other";
    state.sessions = [{ id: "x", serverId: "other", directory: "/x", projectId: "px" }];
    text();
    assert.match(text(), /Choose a project/);
    assert.equal(get("report-project").value, "");
    assert.deepEqual(
        get("report-project").options!.map((option) => option.value),
        ["px|/x"],
    );
    change("report-project", "px|/x");
    await flush();
    assert.deepEqual(calls.at(-1), {
        method: "report",
        input: { sessionID: "x", scope: "project", range: "7d" },
        options: { server: "other", directory: "/x" },
    });

    state.offline = true;
    await press("report-reload");
    assert.match(text(), /Could not reach Fallback/);
});
