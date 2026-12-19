import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { validate } from "../../src/lib/chains.ts";
import { targets, ruleDetails } from "../../src/lib/gui-rules.ts";
import {
    copyBackups,
    copySources,
    diagnosticsFor,
    expandFor,
    modelIndexFor,
    modelsForProvider,
    providerNamesFor,
    providersFor,
    visibleAgentsFor,
} from "../../src/lib/setup.ts";
import type { ModelEntry, Settings } from "../../src/lib/types.ts";

function trackedModel(providerID: string, id: string, variants: string[], onRead: () => void): ModelEntry {
    return {
        get providerID() {
            onRead();
            return providerID;
        },
        get id() {
            onRead();
            return id;
        },
        variants,
    };
}

test("catalog-derived helpers compute once per settings snapshot and stay fresh on config drafts", () => {
    let reads = 0;
    const models = [
        trackedModel("b", "two", [], () => reads++),
        trackedModel("a", "one", ["fast"], () => reads++),
        trackedModel("a", "also", [], () => reads++),
    ];
    const settings: Settings = {
        revision: "r1",
        config: validate({ agents: { build: ["a/one"] } }),
        agents: ["helper", "build", "hidden", "title"],
        hiddenAgents: ["hidden"],
        agentModels: { helper: "a/one", build: "b/two" },
        models,
    };
    assert.equal(modelIndexFor(settings).size, 3);
    assert.deepEqual(providerNamesFor(settings), ["b", "a"]);
    assert.deepEqual(providersFor(settings), ["a", "b"]);
    assert.deepEqual(modelsForProvider(settings, "a"), ["also", "one"]);
    assert.deepEqual(visibleAgentsFor(settings), ["helper", "build"]);
    assert.deepEqual(expandFor(settings, "a/*"), ["a/also", "a/one"]);
    assert.deepEqual(diagnosticsFor(settings, ["a/one#fast", "b/two"]), []);
    assert.deepEqual(targets(settings, "providers"), ["b", "a"]);
    assert.equal(ruleDetails(settings, "agents", "helper").chain[0], "a/one");
    const warmed = reads;
    assert.ok(warmed > 0);

    assert.equal(modelIndexFor(settings).size, 3);
    assert.deepEqual(providerNamesFor(settings), ["b", "a"]);
    assert.deepEqual(providersFor(settings), ["a", "b"]);
    assert.deepEqual(modelsForProvider(settings, "a"), ["also", "one"]);
    assert.deepEqual(visibleAgentsFor(settings), ["helper", "build"]);
    assert.deepEqual(expandFor(settings, "a/*"), ["a/also", "a/one"]);
    assert.deepEqual(diagnosticsFor(settings, ["a/one#fast", "b/two"]), []);
    assert.deepEqual(targets(settings, "providers"), ["b", "a"]);
    assert.equal(ruleDetails(settings, "agents", "helper").chain[0], "a/one");
    assert.equal(reads, warmed);

    assert.deepEqual(targets(settings, "agents"), ["build", "helper"]);
    settings.config.agents.extra = ["b/two"];
    assert.deepEqual(targets(settings, "agents"), ["build", "extra", "helper"]);
    assert.deepEqual(ruleDetails(settings, "agents", "extra").chain, ["b/two"]);
    assert.equal(reads, warmed);

    const next: Settings = { ...settings, revision: "r2" };
    assert.equal(modelIndexFor(next).size, 3);
    assert.ok(reads > warmed);
});

test("copySources checks target eligibility once across all source agents", () => {
    let targetReads = 0;
    const agentModels = new Proxy(
        { build: "a/one", source1: "b/two", source2: "a/one" },
        {
            get(target, property, receiver) {
                if (property === "build") targetReads++;
                return Reflect.get(target, property, receiver);
            },
        },
    );
    const settings: Settings = {
        revision: "r1",
        config: validate({
            agents: {
                source1: ["b/two", "a/also"],
                source2: ["a/one", "b/two"],
                paused: ["b/two", "a/also"],
            },
            disabled: { agents: ["paused"], providers: [] },
        }),
        agents: ["build", "source1", "source2", "paused"],
        agentModels,
        models: [
            { providerID: "a", id: "one", variants: ["fast"] },
            { providerID: "a", id: "also", variants: [] },
            { providerID: "b", id: "two", variants: [] },
        ],
    };
    const copies = copySources(settings, "build");
    assert.deepEqual(
        [...copies],
        [
            ["source1", ["a/one", "a/also"]],
            ["source2", ["a/one", "b/two"]],
        ],
    );
    assert.equal(targetReads, 1);
    for (const [source, chain] of copies) {
        assert.deepEqual(copyBackups(settings, settings.config.agents[source], ["build"]).agents.build, chain);
    }
    assert.equal(copySources(settings, "source1").size, 0);
    assert.equal(copySources(settings, "unknown").size, 0);
});
