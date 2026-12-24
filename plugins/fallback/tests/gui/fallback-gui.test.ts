import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { createWindowHost, type MockDialog, type MockState } from "./window-host.ts";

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

function lastDialog(state: MockState): MockDialog {
    const dialog = state.dialogs.at(-1);
    if (!dialog) throw new Error("Expected a dialog");
    return dialog;
}

test("Rune init suggests the active agent and previews the full chain before saving", async () => {
    const { state, commands, calls, get } = windowHost();
    state.settings.agentModels = { helper: "a/one#fast" };
    state.answers.push("agents:helper");
    state.confirm = true;
    await commands.init.run();
    assert.equal(state.dialogs.length, 2);
    assert.equal(state.dialogs[0].options![0].value, "agents:helper");
    assert.match(lastDialog(state).body!, /a\/one#fast → b\/two/);
    assert.match(lastDialog(state).body!, /charge/);
    assert.deepEqual(
        calls.map((call) => call.method),
        ["read", "save"],
    );
    assert.deepEqual(calls[1].options, { server: "remote", directory: "/repo" });
    assert.deepEqual(calls[1].input, {
        revision: "r1",
        config: {
            agents: { build: ["a/one", "missing/x"], helper: ["a/one#fast", "b/two"] },
            providers: {},
            cooldownSeconds: 600,
        },
    });
    assert.equal(get("name").value, "helper");
    assert(get("save").disabled);
});

test("Rune init aborts on a server change and respects read-only connections and pending edits", async () => {
    const { state, commands, calls, text, press, flush } = windowHost();
    state.writable = false;
    await commands.init.run();
    assert.match(state.info!, /read-only/);
    assert.equal(calls.length, 0);
    state.writable = true;
    state.answers.push("agents:helper", "a/one", "fast", "b/two");
    state.confirm = true;
    state.onConfirm = () => {
        state.server = "other";
    };
    await commands.init.run();
    assert.match(state.error!, /connection changed/);
    assert.deepEqual(
        calls.map((call) => call.method),
        ["read"],
    );
    text();
    await flush();
    await press("remove-1");
    await commands.init.run();
    assert.match(state.info!, /pending edits/);
    assert.match(text(), /Unsaved/);
});

test("Rune editor updates models, variants, ordering, provider rules and cooldown with revision checks", async () => {
    const { state, commands, calls, get, text, change, press, flush } = windowHost();
    await commands.edit.run();
    await flush();
    assert.equal(state.open, state.page.id);
    assert.equal(state.page.id, "fallback");
    assert.equal(state.page.title, "Fallback");
    assert.deepEqual(calls[0].options, { server: "remote", directory: "/repo" });
    assert.match(text(), /Unavailable/);
    await press("remove-1");
    change("variant-0", "fast");
    change("provider", "a");
    change("model", "one");
    assert(get("add").disabled);
    change("provider", "b");
    change("model", "two");
    await press("add");
    await press("up-1");
    change("scope", "providers");
    change("name", "b");
    change("provider", "a");
    change("model", "one");
    change("variant", "fast");
    await press("add");
    get("seconds").editor!.SetText("0");
    await press("save");
    assert.match(text(), /86400/);
    assert.equal(calls.length, 1);
    get("seconds").editor!.SetText("20");
    state.stale = true;
    await press("save");
    assert.match(text(), /Reload before saving/);
    assert.match(text(), /Unsaved/);
    assert.deepEqual(calls[1].input, {
        revision: "r1",
        config: { agents: { build: ["b/two", "a/one#fast"] }, providers: { b: ["a/one#fast"] }, cooldownSeconds: 20 },
    });
    state.stale = false;
    await press("save");
    assert(get("save").disabled);
    await press("remove-0");
    await press("save");
    assert.deepEqual(state.settings.config.providers, {});
});

test("Rune per-rule toggle is draft-only and deleting a rule clears its disabled marker", async () => {
    const { state, text, press, flush } = windowHost();
    text();
    await flush();
    await press("toggle-rule");
    assert.equal(state.settings.config.disabled, undefined);
    await press("save");
    assert.deepEqual(state.settings.config.disabled, { agents: ["build"], providers: [] });
    assert.match(text(), /Automatic routing is paused/);
    await press("remove-0");
    await press("remove-0");
    await press("save");
    assert.equal(state.settings.config.disabled, undefined);
});

test("Rune model patterns create backup-only chains, review exact snapshots, reorder, and toggle", async () => {
    const { state, get, text, change, press, flush } = windowHost();
    text();
    await flush();
    change("scope", "patterns");
    state.answers.push("a/*");
    await press("new-pattern");
    assert(get("save").disabled);
    state.answers.push("b/*", "b/two");
    await press("snapshot-pattern");
    assert(get("save").disabled);
    change("provider", "b");
    change("model", "two");
    await press("add");
    assert.match(text(), /matching model/);
    state.confirm = true;
    state.answers.push("*/*", "a/one");
    await press("snapshot-pattern");
    assert.match(lastDialog(state).body!, /a\/one/);
    assert.equal(state.settings.config.patterns, undefined);
    assert.match(text(), /Backup 2/);
    await press("up-1");
    await press("toggle-rule");
    await press("save");
    const patterns = state.settings.config.patterns;
    const disabled = state.settings.config.disabled;
    if (!patterns || !disabled) throw new Error("Expected saved pattern rules");
    assert.deepEqual(patterns["a/*"], ["a/one", "b/two"]);
    assert.deepEqual(Object.keys(patterns), ["a/*"]);
    assert.deepEqual(disabled.patterns, ["a/*"]);
    await press("remove-1");
    await press("save");
    const remaining = state.settings.config.patterns;
    if (!remaining) throw new Error("Expected remaining pattern rule");
    assert.deepEqual(remaining["a/*"], ["a/one"]);
    await press("remove-0");
    await press("save");
    assert.equal(state.settings.config.patterns, undefined);
    assert.equal(state.settings.config.disabled, undefined);
});

test("Rune editor uses primary models for unconfigured agents, hides hidden agents, and copies a chain", async () => {
    const { state, get, find, text, change, press, flush } = windowHost();
    state.settings.agentModels = { helper: "b/two", build: "c/other" };
    state.settings.config.agents.build = ["c/other", "a/one#fast"];
    state.settings.hiddenAgents = ["hidden"];
    state.settings.agents.push("hidden");
    text();
    await flush();
    change("scope", "agents");
    change("name", "helper");
    assert.match(text(), /b\/two/);
    assert.equal(find("toggle-rule"), undefined);
    assert(get("save").disabled);
    assert.doesNotMatch(
        get("name")
            .options!.map((option) => option.value)
            .join(" "),
        /hidden/,
    );
    change("copy-source", "build");
    assert.match(text(), /Unsaved/);
    await press("save");
    assert.deepEqual(state.settings.config.agents.helper, ["b/two", "a/one#fast"]);
});

test("Rune asks before overriding an inherited provider chain", async () => {
    const { state, get, find, text, change, press, flush } = windowHost();
    state.settings.agentModels = { helper: "a/one#fast" };
    state.settings.config.providers.a = ["b/two", "a/one"];
    text();
    await flush();
    change("name", "helper");
    assert.match(text(), /a default: b\/two → a\/one/);
    assert.equal(find("add"), undefined);
    await press("override");
    assert(get("save").disabled);
    change("provider", "b");
    change("model", "two");
    await press("add");
    await press("save");
    assert.deepEqual(state.settings.config.agents.helper, ["a/one#fast", "b/two"]);
    assert.deepEqual(state.settings.config.providers.a, ["b/two", "a/one"]);
});

test("Rune can apply backups to several agents in a single draft", async () => {
    const { state, text, press, flush } = windowHost();
    state.settings.agentModels = { helper: "a/one#fast", plan: "a/one" };
    state.settings.agents.push("plan");
    state.settings.config.agents.build = ["a/one", "b/two"];
    text();
    await flush();
    state.answers.push("multiple", "agents:plan", "agents:helper", "review");
    await press("apply");
    assert.match(text(), /Unsaved/);
    assert.equal(state.settings.config.agents.helper, undefined);
    await press("save");
    assert.deepEqual(state.settings.config.agents.helper, ["a/one#fast", "b/two"]);
    assert.deepEqual(state.settings.config.agents.plan, ["a/one", "b/two"]);
});

test("Rune draft shows diagnostics and status includes last failure and diagnostics", async () => {
    const { state, commands, text, press, flush } = windowHost();
    text();
    await flush();
    assert.match(text(), /Unavailable model: missing\/x/);
    await press("remove-0");
    assert.match(text(), /No usable model/);
    await press("remove-0");
    assert.doesNotMatch(text(), /Unavailable model/);
    await commands.show.run("show");
    assert.match(state.alert!, /Last failure: a\/one · HTTP 503/);
    assert.match(state.alert!, /Provider unavailable/);
});

test("an unsaved draft cannot be written to another server or via a read-only connection", async () => {
    const { state, calls, get, text, press, flush } = windowHost();
    text();
    await flush();
    await press("remove-0");
    state.server = "other";
    await press("save");
    await press("reload");
    assert.equal(calls.length, 1);
    assert.match(text(), /Switch back/);
    state.confirm = true;
    state.writable = false;
    await press("reload");
    assert.deepEqual(calls[1].options, { server: "other" });
    assert(get("remove-0").disabled);
    assert(get("save").disabled);
    state.offline = true;
    await press("reload");
    assert.match(text(), /Could not reach/);
});

test("cooldown typing redraws once for dirty state, keeps the async guard, and saves the latest text", async () => {
    const { state, commands, calls, get, text, press, flush, signals } = windowHost();
    await commands.edit.run();
    await flush();
    const changed = signals[0];
    if (!changed) throw new Error("Expected the page signal");
    const settled = changed.Version();
    assert.equal(settled, 2);
    assert.equal(get("save").disabled, true);
    const editor = get("seconds").editor!;
    editor.SetText("3");
    assert.equal(changed.Version(), settled + 1);
    assert.match(text(), /Unsaved/);
    editor.SetText("30");
    editor.SetText("45");
    assert.equal(changed.Version(), settled + 1);
    assert.equal(editor.Text(), "45");
    await press("save");
    const save = calls.at(-1);
    if (!save) throw new Error("Expected a save call");
    assert.equal(save.method, "save");
    assert.equal((save.input as { config: { cooldownSeconds: number } }).config.cooldownSeconds, 45);
    assert.equal(state.settings.config.cooldownSeconds, 45);
});

test("cooldown typing in a dirty draft invalidates an outstanding backup confirmation", async () => {
    const { state, get, text, change, press, flush } = windowHost();
    text();
    await flush();
    change("scope", "patterns");
    state.answers.push("a/*");
    await press("new-pattern");
    const editor = get("seconds").editor!;
    editor.SetText("30");
    state.confirm = true;
    state.onConfirm = () => editor.SetText("45");
    state.answers.push("b/*", "b/two");
    await press("snapshot-pattern");
    assert.equal(editor.Text(), "45");
    assert.doesNotMatch(text(), /Backup 1/);
});

test("server-loaded cooldown text does not dirty the draft while the load is busy", async () => {
    const { state, commands, get, press, flush, signals } = windowHost();
    state.settings.config.cooldownSeconds = 123;
    await commands.edit.run();
    await flush();
    assert.equal(signals[0]?.Version(), 2);
    assert.equal(get("seconds").editor!.Text(), "123");
    assert.equal(get("save").disabled, true);
    await press("save");
    assert.equal(state.settings.config.cooldownSeconds, 123);
});

test("Rune palette status shows the active chain and cooldown", async () => {
    const { state, commands } = windowHost();
    assert.equal(commands.show.slash, undefined);
    await commands.show.run();
    assert.match(state.alert!, /Recover to: a\/one/);
    assert.match(state.alert!, /5s left/);
});

test("Rune reset restores the routed session's preferred model and switched notices are session/server scoped", async () => {
    const { state, commands, calls, emit } = windowHost();
    assert.deepEqual(state.subscription, { type: "rpc.fallback.", options: { server: "*" } });
    emit({ sessionID: "one", reason: "Cooling down" }, "remote", "rpc.fallback.blocked");
    assert.equal(state.error, "Cooling down");
    emit({ sessionID: "one", agent: "helper", from: "a/one", to: "b/two", reason: "HTTP 429" });
    assert.equal(state.notifications![0].title, "Model fallback");
    assert.match(state.notifications![0].body, /HTTP 429/);
    assert.equal(state.notifications![0].sessionId, "one");
    assert.equal(state.notifications![0].server, "remote");
    emit({ sessionID: "other", agent: "helper", from: "a/one", to: "b/two", reason: "fallback" });
    emit({ sessionID: "one", agent: "helper", from: "b/two", to: "a/one", reason: "recovery" }, "other");
    assert.equal(state.notifications!.length, 1);
    state.server = "other";
    emit({ sessionID: "one", agent: "helper", from: "b/two", to: "a/one", reason: "recovery" });
    assert.equal(state.notifications!.length, 1);
    state.server = "remote";
    emit({ sessionID: "one", agent: "helper", from: "b/two", to: "a/one", reason: "Cooldown ended" });
    assert.equal(state.notifications![1].title, "Fallback recovered");
    await commands.reset.run();
    assert.deepEqual(calls.at(-1), {
        method: "reset",
        input: { sessionID: "one" },
        options: { server: "remote", directory: "/repo" },
    });
});
