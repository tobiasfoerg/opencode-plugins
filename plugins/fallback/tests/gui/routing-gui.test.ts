import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { createWindowHost, type MockDialog } from "./window-host.ts";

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

function lastDialog(state: { dialogs: MockDialog[] }) {
    const dialog = state.dialogs.at(-1);
    if (!dialog) throw new Error("Expected a dialog");
    return dialog;
}

test("Rune shows rule, removed rule, disabled rule and cooldown sources", async () => {
    const { state, commands, get, find, change, text, flush } = windowHost();
    state.settings.config.providers = { b: ["b/two"] };
    state.settings.config.disabled = { agents: ["build"], providers: [] };
    state.settings.sources = {
        cooldownSeconds: "options",
        "agents:build": "ui",
        "providers:b": "default",
        "patterns:a/*": "ui",
    };
    await commands.edit.run();
    await flush();

    assert.match(text(), /Source: UI override · disabled/);
    assert.match(text(), /Source: Plugin options/);
    assert.equal(find("reset-rule")?.disabled, false);
    assert.equal(find("reset-cooldown"), undefined);

    change("scope", "providers");
    assert.equal(get("name").value, "b");
    assert.match(text(), /Source: Default/);
    assert.equal(find("reset-rule"), undefined);

    change("scope", "patterns");
    assert.equal(get("name").value, "a/*");
    assert.match(text(), /Source: UI override · deleted rule/);
    assert.match(
        get("name")
            .options!.map((option) => option.label)
            .join(" "),
        /a\/\* · Deleted/,
    );
    assert.equal(find("reset-rule")?.disabled, false);
});

test("Rune shows legacy snapshot warning and reset all even without source metadata", async () => {
    const { state, commands, calls, get, find, text, press, flush } = windowHost();
    state.settings.legacy = true;
    delete state.settings.sources;
    await commands.edit.run();
    await flush();
    assert.match(text(), /Legacy complete snapshot shadowing plugin options/);
    assert.match(text(), /Source: UI override · legacy complete snapshot/);
    assert.equal(find("reset-all")?.disabled, false);
    assert.equal(find("reset-rule")?.disabled, false);
    assert.equal(find("reset-cooldown")?.disabled, false);

    state.confirm = true;
    state.onConfirm = () => {
        state.onConfirm = undefined;
        state.settings.legacy = false;
        state.settings.sources = { cooldownSeconds: "options", "agents:build": "options" };
    };
    await press("reset-all");
    assert.equal(state.dialogs.length, 1);
    assert.match(lastDialog(state).title!, /Reset all routing overrides/);
    assert.equal(lastDialog(state).confirmLabel, "Reset all overrides");
    assert.equal(lastDialog(state).destructive, true);
    assert.match(lastDialog(state).body!, /Server: remote/);
    assert.deepEqual(calls.at(-1)!.input, {
        revision: "r1",
        config: {
            agents: { build: ["a/one", "missing/x"] },
            providers: {},
            cooldownSeconds: 600,
        },
        resetOverrides: true,
    });
    assert.doesNotMatch(text(), /Legacy complete snapshot/);
    assert.match(text(), /Source: Plugin options/);
    assert.equal(get("reset-all").disabled, true);
});

test("Rune per-setting reset cancels without RPC and confirms before saving the key", async () => {
    const { state, commands, calls, get, find, text, press, flush } = windowHost();
    state.settings.sources = {
        cooldownSeconds: "ui",
        "agents:build": "ui",
    };
    await commands.edit.run();
    await flush();
    assert.equal(calls.length, 1);

    state.confirm = false;
    await press("reset-rule");
    assert.equal(state.dialogs.length, 1);
    assert.match(lastDialog(state).title!, /Reset agent build override/);
    assert.match(lastDialog(state).body!, /Server: remote/);
    assert.match(lastDialog(state).body!, /agent build/);
    assert.equal(lastDialog(state).confirmLabel, "Reset override");
    assert.equal(calls.length, 1);
    assert.match(text(), /Source: UI override/);

    state.confirm = true;
    state.onConfirm = () => {
        state.onConfirm = undefined;
        state.settings.sources = { cooldownSeconds: "ui", "agents:build": "options" };
    };
    await press("reset-rule");
    assert.equal(state.dialogs.length, 2);
    assert.deepEqual(calls.at(-1), {
        method: "save",
        input: {
            revision: "r1",
            config: {
                agents: { build: ["a/one", "missing/x"] },
                providers: {},
                cooldownSeconds: 600,
            },
            resetOverrides: ["agents:build"],
        },
        options: { server: "remote", directory: "/repo" },
    });
    assert.match(text(), /Source: Plugin options/);
    assert.equal(find("reset-rule"), undefined);
    assert.equal(get("save").disabled, true);
    assert.equal(get("reset-cooldown").disabled, false);

    state.confirm = true;
    await press("reset-cooldown");
    assert.match(lastDialog(state).title!, /Reset cooldown override/);
    assert.match(lastDialog(state).body!, /shared cooldown/);
    assert.deepEqual(calls.at(-1)!.input, {
        revision: "r1",
        config: {
            agents: { build: ["a/one", "missing/x"] },
            providers: {},
            cooldownSeconds: 600,
        },
        resetOverrides: ["cooldownSeconds"],
    });
});

test("Rune resets a removed pattern override by its source key after confirmation", async () => {
    const { state, commands, calls, get, change, press, flush } = windowHost();
    state.settings.sources = { cooldownSeconds: "options", "patterns:a/*": "ui" };
    await commands.edit.run();
    await flush();
    change("scope", "patterns");
    assert.equal(get("name").value, "a/*");
    assert.equal(get("reset-rule").disabled, false);

    state.confirm = true;
    state.onConfirm = () => {
        state.onConfirm = undefined;
        delete state.settings.sources!["patterns:a/*"];
    };
    await press("reset-rule");
    assert.equal(state.dialogs.length, 1);
    assert.deepEqual(calls.at(-1)!.input, {
        revision: "r1",
        config: {
            agents: { build: ["a/one", "missing/x"] },
            providers: {},
            cooldownSeconds: 600,
        },
        resetOverrides: ["patterns:a/*"],
    });
    assert.equal(state.dialogs[0].title, "Reset model pattern a/* override?");
});

test("Rune reset all scopes confirmation to the current server and preserves selected scope", async () => {
    const { state, commands, calls, get, text, change, press, flush } = windowHost();
    state.settings.config.providers = { b: ["b/two"] };
    state.settings.sources = {
        cooldownSeconds: "ui",
        "agents:build": "ui",
        "providers:b": "ui",
    };
    await commands.edit.run();
    await flush();
    change("scope", "providers");
    assert.equal(get("scope").value, "providers");
    assert.equal(get("name").value, "b");

    state.confirm = false;
    await press("reset-all");
    assert.equal(state.dialogs.length, 1);
    assert.match(lastDialog(state).title!, /Reset all routing overrides/);
    assert.match(lastDialog(state).body!, /Server: remote/);
    assert.equal(calls.length, 1);

    state.confirm = true;
    state.onConfirm = () => {
        state.onConfirm = undefined;
        state.settings.sources = { cooldownSeconds: "options", "agents:build": "options", "providers:b": "default" };
    };
    await press("reset-all");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.at(-1), {
        method: "save",
        input: {
            revision: "r1",
            config: {
                agents: { build: ["a/one", "missing/x"] },
                providers: { b: ["b/two"] },
                cooldownSeconds: 600,
            },
            resetOverrides: true,
        },
        options: { server: "remote", directory: "/repo" },
    });
    assert.equal(get("scope").value, "providers");
    assert.equal(get("name").value, "b");
    assert.equal(get("reset-all").disabled, true);
    assert.match(text(), /Source: Default/);
});

test("Rune reset guards dirty drafts, read-only connections and confirmation changes", async () => {
    {
        const { state, commands, calls, get, text, press, flush } = windowHost();
        state.settings.sources = { cooldownSeconds: "ui", "agents:build": "ui" };
        await commands.edit.run();
        await flush();
        get("seconds").editor!.SetText("15");
        assert.match(text(), /Unsaved/);
        assert.equal(get("reset-rule").disabled, true);
        assert.equal(get("reset-cooldown").disabled, true);
        assert.equal(get("reset-all").disabled, true);
        await press("reset-all");
        await press("reset-rule");
        await press("reset-cooldown");
        assert.equal(state.dialogs.length, 0);
        assert.equal(calls.length, 1);
        assert.equal(get("seconds").editor!.Text(), "15");
        assert.match(text(), /Unsaved/);
        await press("save");
        assert.equal((calls.at(-1)!.input as { config: { cooldownSeconds: number } }).config.cooldownSeconds, 15);
    }
    {
        const { state, commands, get, text, press, flush } = windowHost();
        state.settings.sources = { cooldownSeconds: "ui", "agents:build": "ui" };
        await commands.edit.run();
        await flush();
        state.writable = false;
        assert.match(text(), /read-only/);
        assert.equal(get("reset-rule").disabled, true);
        assert.equal(get("reset-cooldown").disabled, true);
        assert.equal(get("reset-all").disabled, true);
        await press("reset-rule");
        assert.equal(state.dialogs.length, 0);
    }
    {
        const { state, commands, calls, text, press, flush } = windowHost();
        state.settings.sources = { cooldownSeconds: "ui", "agents:build": "ui" };
        await commands.edit.run();
        await flush();
        state.confirm = true;
        state.onConfirm = () => {
            state.onConfirm = undefined;
            state.writable = false;
        };
        await press("reset-rule");
        assert.equal(state.dialogs.length, 1);
        assert.equal(calls.length, 1);
        state.writable = true;
        await flush();
        text();
        state.confirm = true;
        state.onConfirm = () => {
            state.onConfirm = undefined;
            state.server = "other";
        };
        await press("reset-all");
        assert.equal(calls.length, 1);
    }
    {
        const { state, commands, calls, get, press, change, flush } = windowHost();
        state.settings.sources = { cooldownSeconds: "ui", "agents:build": "ui" };
        await commands.edit.run();
        await flush();
        state.confirm = true;
        state.onConfirm = () => {
            state.onConfirm = undefined;
            change("scope", "patterns");
        };
        await press("reset-rule");
        assert.equal(state.dialogs.length, 1);
        assert.equal(calls.length, 1);
        assert.equal(get("scope").value, "patterns");
    }
    {
        const { state, commands, calls, get, text, press, flush } = windowHost();
        state.settings.sources = { cooldownSeconds: "ui", "agents:build": "ui" };
        await commands.edit.run();
        await flush();
        state.confirm = true;
        state.onConfirm = () => {
            state.onConfirm = undefined;
            get("seconds").editor!.SetText("30");
        };
        await press("reset-cooldown");
        assert.equal(state.dialogs.length, 1);
        assert.equal(calls.length, 1);
        assert.equal(get("seconds").editor!.Text(), "30");
        assert.match(text(), /Unsaved/);
    }
});
