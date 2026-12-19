import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { chainFor, ruleFor } from "../src/lib/chains.ts";
import { configure, type Dialog } from "../src/lib/editor.ts";
import { copyBackups, setDisabled } from "../src/lib/setup.ts";
import { suggestions } from "../src/lib/suggestions.ts";
import { validate } from "../src/lib/chains.ts";
import type { Settings } from "../src/lib/types.ts";

const config = validate({
    agents: { helper: ["a/one"] },
    providers: { a: ["a/default"], b: ["b/default"] },
    patterns: {
        "*/*": ["a/global"],
        "a/*": ["b/general"],
        "a/s*": ["b/specific"],
        "a/special": ["a/special#low", "b/exact"],
    },
});

test("original model and variant precede snapshots; priority and paused rules are stable", () => {
    const source = "a/special#high";
    assert.deepEqual(chainFor(config, "helper", "a", source), ["a/one"]);
    assert.deepEqual(chainFor(config, "build", "a", source), [source, "b/exact"]);
    assert.deepEqual(chainFor(config, "build", "a", "a/soon"), ["a/soon", "b/specific"]);
    assert.deepEqual(chainFor(config, "build", "a", "a/new#high"), ["a/new#high", "b/general"]);
    assert.deepEqual(chainFor(config, "build", "b", "b/new"), ["b/default"]);
    assert.deepEqual(chainFor(config, "build", "z", "z/new"), ["z/new", "a/global"]);
    const paused = structuredClone(config);
    setDisabled(paused, "patterns", "a/*", true);
    assert.deepEqual(validate(paused), paused);
    assert.equal(ruleFor(paused, "build", "a", "a/new")?.disabled, true);
    assert.deepEqual(chainFor(paused, "build", "a", "a/new"), []);
    setDisabled(paused, "patterns", "a/*", false);
    assert.deepEqual(paused, config);
});

test("only source keys can contain wildcards; invalid snapshots and disabled markers are rejected", () => {
    for (const patterns of [
        null,
        [],
        { "*": ["a/b"] },
        { "*/*": ["a/*"] },
        { "a/*": [] },
        { "a/*": ["a/b", "a/b#fast"] },
        { "a/*#fast": ["a/b"] },
    ]) {
        assert.throws(() => validate({ patterns }));
    }
    assert.throws(() => validate({ disabled: { patterns: ["a/*"] } }));
    assert.throws(() => validate({ providers: { a: ["*/*free"] } }));
    assert.deepEqual(validate({ patterns: {} }), validate({}));
});

test("suggestions and bulk copies skip agents already covered by model patterns", () => {
    const settings: Settings = {
        config: validate({ patterns: { "a/*": ["b/two"] } }),
        revision: "v1",
        models: [
            { providerID: "a", id: "one", variants: [] },
            { providerID: "b", id: "two", variants: [] },
        ],
        agents: ["build"],
        agentModels: { build: "a/one" },
    };
    assert.deepEqual(suggestions(settings), []);
    assert.deepEqual(copyBackups(settings, ["a/base", "b/two"], ["build"]).skipped, ["build"]);
});

test("snapshot review saves only selected exact refs, in order, and supports cancellation", async () => {
    const settings: Settings = {
        config: validate({}),
        revision: "v1",
        agents: [],
        models: ["z-free", "a-free", "paid"].map((id) => ({ providerID: "b", id, variants: [] })),
    };
    const run = async (save: boolean) => {
        const answers = ["*/*free"];
        const dialog: Dialog = {
            prompt: async () => answers.shift(),
            select: async ({ options }) => {
                const answer = options.some((o) => o.value === "glob") && answers.length ? "glob" : "done";
                return options.find((option) => option.value === answer)?.value;
            },
            multi: async (_, choices) => {
                assert.deepEqual(
                    choices.map((o) => o.value),
                    ["b/a-free", "b/z-free"],
                );
                return ["b/z-free", "b/a-free"];
            },
            confirm: async ({ message }) => {
                assert.match(message, /a\/\*/);
                assert.match(message, /b\/a-free → b\/z-free/);
                return save;
            },
        };
        return configure(dialog, settings, "edit", undefined, "a/*");
    };
    assert.equal(await run(false), undefined);
    const draft = await run(true);
    assert(draft);
    assert.equal(settings.config.patterns, undefined);
    assert.deepEqual(draft.input.config.patterns, { "a/*": ["b/a-free", "b/z-free"] });
});
