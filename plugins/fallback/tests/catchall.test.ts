import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { MAX_CHAIN, chainFor, ruleFor, validate } from "../src/lib/chains.ts";
import { diagnostics } from "../src/lib/rules.ts";
import { specificPattern } from "../src/lib/patterns.ts";
import { buildDraft } from "../src/lib/configure.ts";
import type { ModelEntry, Settings } from "../src/lib/types.ts";

test("global catch-all appends unique destinations after specific patterns, agents and providers", () => {
    const config = validate({
        agents: { helper: ["a/one#low", "b/two#high"] },
        providers: { p: ["a/default"] },
        patterns: {
            "*/*": ["openai/sol#high", "go/paid#low", "a/one#high", "shared/two#low", "free/one#max"],
            "openai/*": ["go/paid#high"],
        },
    });
    // Specific pattern wins the base, then the catch-all is appended in order.
    assert.deepEqual(chainFor(config, "build", "openai", "openai/sol#low"), [
        "openai/sol#low",
        "go/paid#high",
        // catch-all: openai/sol is the source itself; go/paid is already in the base
        "a/one#high",
        "shared/two#low",
        "free/one#max",
    ]);
    // Agent base keeps exact variants and order; duplicate model bases are skipped.
    assert.deepEqual(chainFor(config, "helper", "a", "a/one#high"), [
        "a/one#low",
        "b/two#high",
        // a/one already in base, source is a/one
        "openai/sol#high",
        "go/paid#low",
        "shared/two#low",
        "free/one#max",
    ]);
    // Provider base wins over catch-all when no more-specific pattern/agent exists.
    assert.deepEqual(chainFor(config, "build", "p", "p/anything"), [
        "a/default",
        "openai/sol#high",
        "go/paid#low",
        "a/one#high",
        "shared/two#low",
        "free/one#max",
    ]);
    // Catch-all alone is the base and is never appended twice.
    assert.deepEqual(chainFor(config, "build", "z", "z/new"), [
        "z/new",
        "openai/sol#high",
        "go/paid#low",
        "a/one#high",
        "shared/two#low",
        "free/one#max",
    ]);
    const alone = chainFor(config, "build", "z", "z/new");
    assert.equal(alone.filter((ref) => ref === "z/new").length, 1);
    assert.equal(new Set(alone.map((ref) => ref.split("#")[0])).size, alone.length);
    assert.equal(specificPattern(config.patterns!, "openai/sol"), "openai/*");
    assert.equal(specificPattern(config.patterns!, "z/new"), undefined);
});

test("disabled base rules suppress the catch-all tier; a disabled catch-all only suppresses itself", () => {
    const base = {
        agents: { helper: ["a/one"] },
        providers: { p: ["a/default"] },
        patterns: { "*/*": ["free/one#high"], "openai/*": ["go/paid#high"], "a/*": ["b/two"] },
    };
    for (const disabled of [
        { agents: ["helper"], providers: [] },
        { agents: [], providers: ["p"] },
        { agents: [], providers: [], patterns: ["openai/*"] },
        { agents: [], providers: [], patterns: ["a/*"] },
    ]) {
        const config = validate({ ...base, disabled });
        if (disabled.agents.length) {
            assert.deepEqual(chainFor(config, "helper", "a", "openai/sol"), []);
            assert.deepEqual(ruleFor(config, "helper", "a", "openai/sol")?.chain, ["a/one"]);
        } else if (disabled.providers.length) {
            assert.deepEqual(chainFor(config, "build", "p", "p/x"), []);
            assert.deepEqual(ruleFor(config, "build", "p", "p/x")?.chain, ["a/default"]);
        } else {
            const source = disabled.patterns?.includes("a/*") ? "a/new" : "openai/sol";
            assert.deepEqual(chainFor(config, "build", source.split("/")[0], source), []);
            assert.equal(ruleFor(config, "build", source.split("/")[0], source)?.disabled, true);
            assert(!ruleFor(config, "build", source.split("/")[0], source)?.chain.includes("free/one#high"));
        }
    }
    const catchAllOff = validate({
        ...base,
        disabled: { agents: [], providers: [], patterns: ["*/*"] },
    });
    assert.deepEqual(chainFor(catchAllOff, "build", "openai", "openai/sol"), ["openai/sol", "go/paid#high"]);
    assert.deepEqual(chainFor(catchAllOff, "build", "z", "z/new"), []);
    assert.equal(ruleFor(catchAllOff, "build", "z", "z/new")?.disabled, true);
});

test("combined chains stay bounded, preserve order, and warn near the OpenCode retry cap", () => {
    const base = Array.from({ length: 10 }, (_, i) => `a/m${String(i).padStart(2, "0")}#high`);
    const catchAll = Array.from({ length: 10 }, (_, i) => `b/m${String(i).padStart(2, "0")}#low`);
    const catalog: ModelEntry[] = [...base, ...catchAll].map((ref) => {
        const [providerID, rest] = ref.split("/");
        const [id, variant] = rest.split("#");
        return { providerID, id, variants: [variant] };
    });
    const config = validate({ patterns: { "openai/*": base.slice(0, 9), "*/*": catchAll } });
    const chain = chainFor(config, "build", "openai", "openai/sol");
    assert.equal(chain.length, MAX_CHAIN);
    assert.deepEqual(chain.slice(0, 10), ["openai/sol", ...base.slice(0, 9)]);
    assert.deepEqual(chain.slice(10), catchAll.slice(0, 6));
    const notes = diagnostics(chain, [...catalog, { providerID: "openai", id: "sol", variants: [] }]);
    assert(notes.some((note) => /Beyond the first 11 attempts/.test(note)));
    assert(notes.some((note) => /OpenCode allows 10 retries/.test(note)));

    const fullBase = Array.from({ length: MAX_CHAIN }, (_, i) => `a/x${i}`);
    const full = validate({
        agents: { helper: fullBase },
        patterns: { "*/*": catchAll },
    });
    assert.deepEqual(chainFor(full, "helper", "a"), fullBase);
    const tooMany = [...base, "a/one", "a/two", "a/three", "a/four", "a/five", "a/six", "a/seven"];
    assert.throws(() => validate({ patterns: { "*/*": tooMany } }), /1 and 16/);
});

test("configuring */* expands backup patterns to explicit ordered destinations without wildcards", () => {
    const catalog: ModelEntry[] = [
        { providerID: "openai", id: "sol", variants: ["high"] },
        { providerID: "openai", id: "paid-free", variants: ["low"] },
        { providerID: "opencode", id: "zeta-free", variants: ["high"] },
        { providerID: "opencode", id: "alpha-free", variants: [] },
        { providerID: "opencode", id: "paid", variants: [] },
    ];
    const settings: Settings = {
        config: validate({ patterns: { "openai/*": ["opencode/zeta-free#high"] } }),
        revision: "rev",
        models: catalog,
        agents: ["build"],
        agentModels: { build: "openai/sol#high" },
    };
    const draft = buildDraft(settings, {
        changes: [{ action: "set", scope: "patterns", name: "*/*", models: ["openai/sol", "*/*free"] }],
    });
    assert.deepEqual(draft.input.config.patterns, {
        "openai/*": ["opencode/zeta-free#high"],
        "*/*": ["openai/sol", "openai/paid-free", "opencode/alpha-free", "opencode/zeta-free"],
    });
    assert(draft.input.config.patterns!["*/*"].every((ref) => !ref.includes("*")));
    const chain = chainFor(draft.input.config, "build", "openai", "openai/sol#high");
    assert.deepEqual(chain, ["openai/sol#high", "opencode/zeta-free#high", "openai/paid-free", "opencode/alpha-free"]);
});
