import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, vi } from "vite-plus/test";
import { reports } from "../src/lib/server-reports.ts";
import type { ReportChange } from "../src/lib/report-types.ts";
import { createWindowHost, type MockState, type RpcCall } from "./gui/window-host.ts";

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

import "../src/gui.ts";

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

function reportChangeInput(call: RpcCall | undefined) {
    if (!call) throw new Error("Expected an RPC call");
    return call.input as ReportChange;
}

const sessionID = "private-session";

function location(directory = "/project-a", extra: Record<string, unknown> = {}) {
    return { directory, project: { id: "project" }, ...extra };
}

function storageKey(loc: { directory?: string; project: { id: string }; workspaceID?: string }) {
    const digest = createHash("sha256")
        .update(JSON.stringify([loc.project.id, loc.directory, loc.workspaceID]))
        .digest("hex")
        .slice(0, 32);
    return `reports/v1/${digest}`;
}

function context(
    store: Map<string, unknown>,
    options: Record<string, unknown> | undefined,
    loc = location(),
    sessionLoc = loc,
) {
    return {
        location: loc,
        options: options === undefined ? {} : { reports: options },
        session: {
            async get({ sessionID: id }: { sessionID: string }) {
                return { id, location: sessionLoc, projectID: loc.project.id };
            },
        },
        storage: {
            async get(key: string) {
                return structuredClone(store.get(key));
            },
            async set(key: string, value: unknown) {
                store.set(key, structuredClone(value));
            },
        },
        event: { subscribe: () => [] },
    } as unknown as Parameters<typeof reports>[0];
}

function open(
    store: Map<string, unknown>,
    options: Record<string, unknown> | undefined,
    loc = location(),
    sessionLoc = loc,
) {
    const controller = new AbortController();
    const api = reports(context(store, options, loc, sessionLoc), controller.signal);
    return { api, controller };
}

test("built-in defaults and plugin options apply with visible effective sources", async () => {
    const store = new Map<string, unknown>();
    const defaults = open(store, undefined);
    const initial = await defaults.api.read({ sessionID });
    assert.equal(initial.enabled, true);
    assert.equal(initial.days, 30);
    assert.equal(initial.enabledSource, "builtin");
    assert.equal(initial.daysSource, "builtin");
    defaults.controller.abort();

    const disabledStore = new Map<string, unknown>();
    const disabled = open(disabledStore, { enabled: false, days: 14 });
    const off = await disabled.api.read({ sessionID });
    assert.equal(off.enabled, false);
    assert.equal(off.days, 14);
    assert.equal(off.enabledSource, "options");
    assert.equal(off.daysSource, "options");
    assert.equal(off.since, null);
    disabled.api.mark(sessionID, "manual");
    assert.equal((await disabled.api.read({ sessionID })).manual, 0);
    disabled.controller.abort();

    const partial = open(new Map(), { days: 7 });
    const report = await partial.api.read({ sessionID });
    assert.equal(report.enabled, true);
    assert.equal(report.enabledSource, "builtin");
    assert.equal(report.days, 7);
    assert.equal(report.daysSource, "options");
    partial.controller.abort();
});

test("overrides win over options per location, clear keeps preferences and reset is per key or all", async () => {
    const store = new Map<string, unknown>();
    const a = location("/project-a");
    const b = location("/project-b");
    const first = open(store, { enabled: false, days: 14 }, a);
    const other = open(store, { enabled: false, days: 14 }, b);

    assert.equal((await first.api.read({ sessionID })).enabled, false);
    const changed = await first.api.change({ sessionID, enabled: true, days: 5 });
    assert.equal(changed.enabled, true);
    assert.equal(changed.days, 5);
    assert.equal(changed.enabledSource, "override");
    assert.equal(changed.daysSource, "override");
    first.api.mark(sessionID, "manual");
    assert.equal((await first.api.read({ sessionID })).manual, 1);

    assert.equal((await other.api.read({ sessionID })).enabled, false);
    assert.equal((await other.api.read({ sessionID })).days, 14);
    assert.equal((await other.api.read({ sessionID })).enabledSource, "options");
    assert.equal((await other.api.read({ sessionID })).daysSource, "options");

    const cleared = await first.api.change({ sessionID, clear: true });
    assert.equal(cleared.manual, 0);
    assert.equal(cleared.enabled, true);
    assert.equal(cleared.enabledSource, "override");
    assert.equal(cleared.days, 5);
    assert.equal(cleared.daysSource, "override");

    const daysReset = await first.api.change({ sessionID, resetOverrides: ["days"] });
    assert.equal(daysReset.enabled, true);
    assert.equal(daysReset.enabledSource, "override");
    assert.equal(daysReset.days, 14);
    assert.equal(daysReset.daysSource, "options");

    const enabledReset = await first.api.change({ sessionID, resetOverrides: ["enabled"] });
    assert.equal(enabledReset.enabled, false);
    assert.equal(enabledReset.enabledSource, "options");
    assert.equal(enabledReset.daysSource, "options");
    assert.equal(enabledReset.days, 14);

    await first.api.change({ sessionID, enabled: true, days: 4 });
    first.api.mark(sessionID, "manual");
    assert.equal((await first.api.read({ sessionID })).manual, 1);
    const allReset = await first.api.change({ sessionID, resetOverrides: true });
    assert.equal(allReset.enabled, false);
    assert.equal(allReset.enabledSource, "options");
    assert.equal(allReset.days, 14);
    assert.equal(allReset.daysSource, "options");
    assert.equal(allReset.manual, 1);
    assert.ok([...store.values()].some((value) => JSON.stringify(value).includes('"overrides":{}')));
    first.controller.abort();
    other.controller.abort();
});

test("legacy stored opt-outs and explicit settings survive options; legacy defaults follow options", async () => {
    const loc = location("/legacy");
    const store = new Map<string, unknown>();
    const now = Date.now();
    const hashed = createHash("sha256").update(sessionID).digest("hex").slice(0, 32);
    const fact = { id: "legacy-fact", session: hashed, at: now - 1000, kind: "manual" };
    store.set(storageKey(loc), {
        enabled: false,
        days: 17,
        since: now - 5000,
        gaps: 0,
        facts: [fact],
    });
    const first = open(store, { enabled: true, days: 7 }, loc);
    const preserved = await first.api.read({ sessionID });
    assert.equal(preserved.enabled, false);
    assert.equal(preserved.enabledSource, "override");
    assert.equal(preserved.days, 17);
    assert.equal(preserved.daysSource, "override");
    assert.equal(preserved.manual, 1);
    first.api.mark(sessionID, "manual");
    assert.equal((await first.api.read({ sessionID })).manual, 1);
    first.controller.abort();

    const restarted = open(store, { enabled: true, days: 9 }, loc);
    const still = await restarted.api.read({ sessionID });
    assert.equal(still.enabled, false);
    assert.equal(still.days, 17);
    assert.equal(still.enabledSource, "override");
    assert.equal(still.daysSource, "override");
    const reset = await restarted.api.change({ sessionID, resetOverrides: true });
    assert.equal(reset.enabled, true);
    assert.equal(reset.enabledSource, "options");
    assert.equal(reset.days, 9);
    assert.equal(reset.daysSource, "options");
    assert.equal(reset.manual, 1);
    restarted.controller.abort();

    const defaultsLoc = location("/legacy-defaults");
    const defaultsStore = new Map<string, unknown>();
    defaultsStore.set(storageKey(defaultsLoc), {
        enabled: true,
        days: 30,
        since: now - 5000,
        gaps: 0,
        facts: [fact],
    });
    const defaults = open(defaultsStore, { enabled: false, days: 12 }, defaultsLoc);
    const follows = await defaults.api.read({ sessionID });
    assert.equal(follows.enabled, false);
    assert.equal(follows.enabledSource, "options");
    assert.equal(follows.days, 12);
    assert.equal(follows.daysSource, "options");
    defaults.controller.abort();
});

test("options changes apply after restart unless overridden and report storage stays private", async () => {
    const store = new Map<string, unknown>();
    const first = open(store, { enabled: false, days: 14 });
    await first.api.read({ sessionID });
    await first.api.change({ sessionID, days: 5 });
    first.api.mark(sessionID, "manual");
    const written = await first.api.read({ sessionID });
    assert.equal(written.enabledSource, "options");
    assert.equal(written.daysSource, "override");
    assert.doesNotMatch(JSON.stringify([...store]), /private-session|\/project-a/);
    first.controller.abort();

    const second = open(store, { enabled: true, days: 7 });
    const restarted = await second.api.read({ sessionID });
    assert.equal(restarted.enabled, true);
    assert.equal(restarted.enabledSource, "options");
    assert.equal(restarted.days, 5);
    assert.equal(restarted.daysSource, "override");
    const reset = await second.api.change({ sessionID, resetOverrides: ["days"] });
    assert.equal(reset.days, 7);
    assert.equal(reset.daysSource, "options");
    second.controller.abort();

    const third = open(store, { enabled: true, days: 21 });
    const latest = await third.api.read({ sessionID });
    assert.equal(latest.days, 21);
    assert.equal(latest.enabledSource, "options");
    assert.equal(latest.daysSource, "options");
    third.controller.abort();
});

test("invalid report options and reset selections are rejected", async () => {
    for (const options of [{ days: 0 }, { days: 91 }, { days: 1.5 }, { enabled: "yes" }, { days: 7, extra: true }]) {
        assert.throws(() => open(new Map(), options), /Invalid report options/);
    }
    assert.throws(() => open(new Map(), [] as unknown as Record<string, unknown>), /Invalid report options/);

    const store = new Map<string, unknown>();
    const api = open(store, undefined);
    await api.api.read({ sessionID });
    for (const resetOverrides of [false, "enabled", ["bogus"], [1], {}]) {
        await assert.rejects(
            api.api.change({ sessionID, resetOverrides } as unknown as ReportChange),
            /Invalid report settings/,
        );
    }
    api.controller.abort();
});

test("Rune reports show effective sources and enable reset controls only for project overrides", async () => {
    const { state, commands, text, flush, get, press } = windowHost();
    state.report.enabledSource = "options";
    state.report.daysSource = "builtin";
    await commands.reports.run();
    await flush();
    assert.match(text(), /Source: Plugin options/);
    assert.match(text(), /Source: Built-in default/);
    assert.equal(get("report-reset-enabled").disabled, true);
    assert.equal(get("report-reset-days").disabled, true);
    assert.equal(get("report-reset-overrides").disabled, true);

    state.report.enabledSource = "override";
    state.report.daysSource = "override";
    await press("report-reload");
    assert.match(text(), /Source: Project override/);
    assert.equal(get("report-reset-enabled").disabled, false);
    assert.equal(get("report-reset-days").disabled, false);
    assert.equal(get("report-reset-overrides").disabled, false);

    state.writable = false;
    text();
    assert.equal(get("report-reset-enabled").disabled, true);
    assert.equal(get("report-reset-days").disabled, true);
    assert.equal(get("report-reset-overrides").disabled, true);
});

test("Rune report overrides reset separately with confirmation and never clear history implicitly", async () => {
    const { state, commands, calls, press, flush } = windowHost();
    state.report.enabledSource = "override";
    state.report.daysSource = "override";
    await commands.reports.run();
    await flush();

    state.confirm = false;
    await press("report-reset-days");
    const declinedDays = lastDialog(state);
    assert.match(declinedDays.title!, /Reset retention override/);
    assert.match(declinedDays.body!, /Retention will follow plugin options or built-in defaults/);
    assert.match(declinedDays.body!, /history is not cleared/);
    assert.equal(declinedDays.destructive, true);
    assert.equal(calls.filter((call) => call.method === "reportChange").length, 0);

    state.confirm = true;
    await press("report-reset-days");
    assert.deepEqual(reportChangeInput(calls.find((call) => call.method === "reportChange")), {
        sessionID: "one",
        resetOverrides: ["days"],
    });

    state.confirm = false;
    await press("report-reset-enabled");
    const declinedEnabled = lastDialog(state);
    assert.match(declinedEnabled.title!, /Reset collection override/);
    assert.match(declinedEnabled.body!, /may resume collection/);
    assert.equal(calls.filter((call) => call.method === "reportChange").length, 1);

    state.confirm = true;
    await press("report-reset-enabled");
    assert.deepEqual(reportChangeInput(calls.filter((call) => call.method === "reportChange").at(-1)), {
        sessionID: "one",
        resetOverrides: ["enabled"],
    });

    await press("report-reset-overrides");
    const all = lastDialog(state);
    assert.match(all.title!, /Reset all Reports overrides/);
    assert.match(all.body!, /project \/repo/);
    assert.match(all.body!, /history is not cleared/);
    assert.deepEqual(reportChangeInput(calls.filter((call) => call.method === "reportChange").at(-1)), {
        sessionID: "one",
        resetOverrides: true,
    });
    assert.equal(
        calls.some((call) => call.method === "reportChange" && reportChangeInput(call).clear === true),
        false,
    );
});
