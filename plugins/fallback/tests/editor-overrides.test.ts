import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { validate } from "../src/lib/chains.ts";
import { configure, type Dialog } from "../src/lib/editor.ts";
import type { Settings } from "../src/lib/types.ts";

type SelectInput = {
    title: string;
    current?: string;
    options: { value: string; title: string; description?: string }[];
};
type PromptInput = { title: string; value: string; description?: string };
type ConfirmInput = { title: string; message: string; label?: { confirm: string } };

function dialog(handlers: {
    select(input: SelectInput): Promise<string | undefined> | string | undefined;
    prompt?(input: PromptInput): Promise<string | undefined> | string | undefined;
    confirm?(input: ConfirmInput): Promise<boolean | undefined> | boolean | undefined;
}): Dialog {
    return {
        select: (async (input: SelectInput) => handlers.select(input)) as Dialog["select"],
        prompt: async (input) => handlers.prompt?.(input),
        confirm: async (input) => handlers.confirm?.(input),
    };
}

const models: Settings["models"] = [
    { providerID: "a", id: "one", variants: ["fast"] },
    { providerID: "a", id: "two", variants: [] },
    { providerID: "b", id: "two", variants: [] },
];

function sourced(): Settings {
    const config = validate({
        agents: { helper: ["a/one#fast", "b/two"] },
        providers: { a: ["a/one"], b: ["b/two"] },
        patterns: { "a/*": ["b/two"] },
        cooldownSeconds: 600,
    });
    return {
        revision: "rev-1",
        config,
        agents: ["helper", "other"],
        models,
        agentModels: { helper: "a/one#fast" },
        sources: {
            "agents:helper": "ui",
            "agents:old": "ui",
            "providers:a": "options",
            "providers:b": "default",
            "patterns:a/*": "options",
            "patterns:old/*": "ui",
            cooldownSeconds: "options",
        },
    };
}

function option(input: SelectInput, value: string) {
    const found = input.options.find((item) => item.value === value);
    assert(found, `Missing option ${value} in ${input.title}`);
    return found;
}

test("edit menu annotates effective sources, including deleted keys, without changing normal saves", async () => {
    const settings = sourced();
    const before = structuredClone(settings);
    let main: SelectInput | undefined;
    let prompt: PromptInput | undefined;
    let confirmation: ConfirmInput | undefined;
    let confirmed = false;
    const flow = dialog({
        select(input) {
            if (input.title === "Edit Fallback settings") {
                main = input;
                return "cooldownSeconds";
            }
            throw new Error(`Unexpected select: ${input.title}`);
        },
        prompt(input) {
            prompt = input;
            return "900";
        },
        confirm(input) {
            confirmation = input;
            return confirmed;
        },
    });
    assert.equal(await configure(flow, settings, "edit"), undefined);
    assert(main);
    for (const value of [
        "agents:helper",
        "providers:a",
        "patterns:a/*",
        "pattern",
        "apply",
        "cooldownSeconds",
        "resetOverrides",
    ]) {
        assert(option(main, value), `Existing choice ${value} missing`);
    }
    assert.match(option(main, "agents:helper").title, /Saved UI override/);
    assert.match(option(main, "agents:helper").description!, /Saved UI override \(ui\)/);
    assert.match(option(main, "providers:a").title, /Plugin options/);
    assert.match(option(main, "providers:a").description!, /Plugin options \(options\)/);
    assert.match(option(main, "providers:b").title, /Built-in default/);
    assert.match(option(main, "providers:b").description!, /Built-in default \(default\)/);
    assert.match(option(main, "patterns:a/*").title, /Plugin options/);
    assert.match(option(main, "cooldownSeconds").title, /Plugin options/);
    const removed = option(main, "agents:old");
    assert.match(removed.title, /Deleted/);
    assert.match(removed.title, /Saved UI override/);
    assert.match(option(main, "patterns:old/*").description!, /deleted rule/);
    assert.equal(prompt?.title, "Cooldown (1–86400 seconds)");
    assert.equal(confirmation?.title, "Save server-wide settings?");
    assert.match(confirmation!.message, /Cooldown: 900 seconds/);
    assert.match(confirmation!.message, /Listed providers can receive conversation context/);

    confirmed = true;
    const result = await configure(flow, settings, "edit");
    assert(result);
    assert.equal(result.input.revision, "rev-1");
    assert.equal(result.input.config.cooldownSeconds, 900);
    assert.equal("resetOverrides" in result.input, false);
    assert.deepEqual(result.input.config.agents, before.config.agents);
    assert.deepEqual(settings, before);
});

test("reset all confirms and saves the original revision and unedited config with resetOverrides true", async () => {
    const settings = sourced();
    const before = structuredClone(settings);
    let submenu: SelectInput | undefined;
    let confirmation: ConfirmInput | undefined;
    let confirmed = false;
    const flow = dialog({
        select(input) {
            if (input.title === "Edit Fallback settings") return "resetOverrides";
            if (input.title === "Reset routing overrides") {
                submenu = input;
                return "all";
            }
            throw new Error(`Unexpected select: ${input.title}`);
        },
        confirm(input) {
            confirmation = input;
            return confirmed;
        },
    });
    assert.equal(await configure(flow, settings, "edit"), undefined);
    assert(submenu);
    for (const value of ["all", "agents:helper", "agents:old", "patterns:old/*"]) {
        assert(option(submenu, value), `Missing reset choice ${value}`);
    }
    assert.equal(
        submenu.options.some((item) => item.value === "cooldownSeconds"),
        false,
    );
    assert.match(confirmation!.title, /Reset all routing overrides\?/);
    assert.match(confirmation!.message, /agents:helper/);
    assert.match(confirmation!.message, /agents:old/);
    assert.match(confirmation!.message, /patterns:old\//);
    assert.match(confirmation!.message, /plugin options or the built-in default/);
    assert.match(confirmation!.message, /Listed providers can receive conversation context/);
    assert.equal(confirmation!.label?.confirm, "Reset all overrides");

    confirmed = true;
    const result = await configure(flow, settings, "edit");
    assert(result);
    assert.deepEqual(result.input, {
        revision: "rev-1",
        config: before.config,
        resetOverrides: true,
    });
    assert.deepEqual(settings, before);
});

test("per-key reset works from the reset menu, including deleted rules and cooldown", async () => {
    for (const key of ["agents:helper", "agents:old", "patterns:old/*"]) {
        const settings = sourced();
        const before = structuredClone(settings);
        let confirmation: ConfirmInput | undefined;
        const flow = dialog({
            select(input) {
                if (input.title === "Edit Fallback settings") return "resetOverrides";
                if (input.title === "Reset routing overrides") {
                    option(input, key);
                    return key;
                }
                throw new Error(`Unexpected select: ${input.title}`);
            },
            confirm(input) {
                confirmation = input;
                return true;
            },
        });
        const result = await configure(flow, settings, "edit");
        assert(result, `No result for ${key}`);
        assert.match(confirmation!.title, /Reset .*override\?/);
        assert.match(confirmation!.message, new RegExp(key.replace(/[/*]/g, "\\$&")));
        assert.match(confirmation!.message, /plugin options or the built-in default/);
        assert.deepEqual(result.input, {
            revision: "rev-1",
            config: before.config,
            resetOverrides: [key],
        });
        assert.deepEqual(settings, before);
    }

    const cooldown = {
        ...sourced(),
        sources: { ...sourced().sources!, cooldownSeconds: "ui" as const },
    };
    let cooldownConfirm: ConfirmInput | undefined;
    const flow = dialog({
        select(input) {
            if (input.title === "Edit Fallback settings") return "resetOverrides";
            if (input.title === "Reset routing overrides") {
                option(input, "cooldownSeconds");
                return "cooldownSeconds";
            }
            throw new Error(`Unexpected select: ${input.title}`);
        },
        confirm(input) {
            cooldownConfirm = input;
            return true;
        },
    });
    const result = await configure(flow, cooldown, "edit");
    assert(result);
    assert.equal(cooldownConfirm?.title, "Reset cooldown override?");
    assert.deepEqual(result.input, {
        revision: cooldown.revision,
        config: cooldown.config,
        resetOverrides: ["cooldownSeconds"],
    });
    assert.deepEqual(cooldown.config, sourced().config);
});

test("reset override is available inside the chain editor and still requires confirmation", async () => {
    const settings = sourced();
    const before = structuredClone(settings);
    let confirmation: ConfirmInput | undefined;
    let confirmed = false;
    let chainOptions: string[] | undefined;
    const flow = dialog({
        select(input) {
            if (input.title === "Edit Fallback settings") return "agents:helper";
            if (input.title.startsWith("Chain for helper")) {
                chainOptions = input.options.map((item) => item.value);
                return "reset";
            }
            throw new Error(`Unexpected select: ${input.title}`);
        },
        confirm(input) {
            confirmation = input;
            return confirmed;
        },
    });
    assert.equal(await configure(flow, settings, "edit"), undefined);
    assert(chainOptions?.includes("reset"));
    assert(chainOptions?.includes("done"));
    assert.equal(confirmation?.title, "Reset agent helper override?");
    assert.match(confirmation!.message, /agents:helper/);
    assert.equal(confirmation!.label?.confirm, "Reset override");

    confirmed = true;
    const result = await configure(flow, settings, "edit");
    assert(result);
    assert.deepEqual(result.input, {
        revision: "rev-1",
        config: before.config,
        resetOverrides: ["agents:helper"],
    });
    assert.deepEqual(settings, before);
});

test("existing chain edits keep their save confirmation and omit resetOverrides", async () => {
    const settings = sourced();
    const before = structuredClone(settings);
    let confirmation: ConfirmInput | undefined;
    const flow = dialog({
        select(input) {
            if (input.title === "Edit Fallback settings") return "agents:helper";
            if (input.title.startsWith("Chain for helper")) {
                assert(input.options.some((item) => item.value === "done"));
                return "done";
            }
            throw new Error(`Unexpected select: ${input.title}`);
        },
        confirm(input) {
            confirmation = input;
            return true;
        },
    });
    const result = await configure(flow, settings, "edit");
    assert(result);
    assert.equal(confirmation?.title, "Save server-wide settings?");
    assert.match(confirmation!.message, /helper: a\/one#fast → b\/two/);
    assert.equal("resetOverrides" in result.input, false);
    assert.deepEqual(result.input.config, before.config);
    assert.deepEqual(settings, before);
});

test("legacy complete snapshots expose every saved key as an override and explain resetting", async () => {
    const config = validate({
        agents: { helper: ["a/one", "b/two"] },
        providers: { a: ["a/one"] },
        cooldownSeconds: 600,
    });
    const settings: Settings = {
        revision: "legacy",
        config,
        agents: ["helper"],
        models,
        legacy: true,
    };
    const before = structuredClone(settings);
    let main: SelectInput | undefined;
    let submenu: SelectInput | undefined;
    let confirmation: ConfirmInput | undefined;
    const flow = dialog({
        select(input) {
            if (input.title === "Edit Fallback settings") {
                main = input;
                return "resetOverrides";
            }
            if (input.title === "Reset routing overrides") {
                submenu = input;
                return "all";
            }
            throw new Error(`Unexpected select: ${input.title}`);
        },
        confirm(input) {
            confirmation = input;
            return true;
        },
    });
    const result = await configure(flow, settings, "edit");
    assert(result);
    assert(main);
    assert.match(option(main, "agents:helper").title, /Saved UI override/);
    assert.match(option(main, "agents:helper").title, /legacy complete snapshot/);
    assert.match(option(main, "cooldownSeconds").title, /Saved UI override/);
    assert.match(option(main, "resetOverrides").description!, /legacy complete snapshot/);
    assert(submenu);
    for (const key of ["all", "cooldownSeconds", "agents:helper", "providers:a"]) {
        assert(option(submenu, key), `Missing legacy reset choice ${key}`);
    }
    assert.match(confirmation!.title, /Reset all routing overrides\?/);
    assert.match(confirmation!.message, /Legacy saved snapshot/);
    assert.match(confirmation!.message, /cooldownSeconds/);
    assert.match(confirmation!.message, /agents:helper/);
    assert.deepEqual(result.input, {
        revision: "legacy",
        config: before.config,
        resetOverrides: true,
    });
    assert.deepEqual(settings, before);
});

test("settings without UI overrides do not offer reset", async () => {
    const settings: Settings = {
        ...sourced(),
        sources: {
            "agents:helper": "options",
            "providers:a": "default",
            cooldownSeconds: "default",
        },
    };
    let main: SelectInput | undefined;
    const flow = dialog({
        select(input) {
            main = input;
            return undefined;
        },
    });
    assert.equal(await configure(flow, settings, "edit"), undefined);
    assert(main);
    assert.equal(
        main.options.some((item) => item.value === "resetOverrides"),
        false,
    );
    assert.match(option(main, "agents:helper").title, /Plugin options/);
    assert.match(option(main, "providers:b").description!, /Built-in default \(default\)/);
    assert.match(option(main, "cooldownSeconds").title, /Built-in default/);
});
