import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { validate } from "../src/lib/chains.ts";
import { isFree, suggestions, validRef, visibleAgents } from "../src/lib/suggestions.ts";
import type { ModelEntry, Settings } from "../src/lib/types.ts";

const model = (providerID: string, id: string, variants: string[] = []): ModelEntry => ({
    providerID,
    id,
    variants,
});

function fixture(input: {
    config?: unknown;
    models: ModelEntry[];
    agents: string[];
    agentModels?: Record<string, string>;
    hiddenAgents?: string[];
}): Settings {
    return {
        revision: "optimization-test",
        config: validate(input.config ?? {}),
        models: input.models,
        agents: input.agents,
        agentModels: input.agentModels,
        hiddenAgents: input.hiddenAgents,
    };
}

test("suggestion targets keep visible agent order and skip ineligible agents", () => {
    const settings = fixture({
        config: { agents: { source: ["p/main", "q/backup"] } },
        models: [model("p", "main"), model("p", "other"), model("p", "solo"), model("q", "backup")],
        agents: ["zeta", "source", "alpha", "hidden", "title", "compaction", "noPrimary", "badPrimary"],
        agentModels: {
            zeta: "p/other",
            source: "p/main",
            alpha: "p/solo",
            hidden: "p/main",
            title: "p/main",
            compaction: "p/main",
            badPrimary: "p/missing",
        },
        hiddenAgents: ["hidden"],
    });
    assert.deepEqual(visibleAgents(settings), ["zeta", "source", "alpha", "noPrimary", "badPrimary"]);
    assert.deepEqual(suggestions(settings), [
        {
            name: "zeta",
            primary: "p/other",
            backups: ["q/backup"],
            reason: "Backup used by source · different provider",
        },
        {
            name: "alpha",
            primary: "p/solo",
            backups: ["q/backup"],
            reason: "Backup used by source · different provider",
        },
    ]);
});

test("suggestions without an eligible backup keep the agent with an explicit reason", () => {
    const settings = fixture({
        config: {},
        models: [model("p", "main", ["low", "high"])],
        agents: ["target", "other"],
        agentModels: { target: "p/main#low", other: "p/missing" },
    });
    assert.deepEqual(suggestions(settings), [
        {
            name: "target",
            primary: "p/main#low",
            backups: [],
            reason: "No eligible backup is currently available.",
        },
    ]);
});

test("a different provider is preferred over a same-provider saved backup", () => {
    const settings = fixture({
        config: { agents: { source: ["p/other", "p/same-saved"] } },
        models: [model("p", "main"), model("p", "other"), model("p", "same-saved"), model("q", "cross")],
        agents: ["target"],
        agentModels: { target: "p/main" },
    });
    assert.deepEqual(suggestions(settings), [
        {
            name: "target",
            primary: "p/main",
            backups: ["q/cross"],
            reason: "Available in the catalog · different provider",
        },
    ]);
});

test("within the chosen provider group, a backup used with the same primary wins even when listed later", () => {
    const settings = fixture({
        config: {
            agents: {
                early: ["p/alpha", "q/earlier-backup"],
                samePrimary: ["p/main#low", "q/same-primary-backup"],
            },
        },
        models: [
            model("p", "main", ["low", "high"]),
            model("p", "alpha"),
            model("q", "earlier-backup"),
            model("q", "same-primary-backup"),
            model("q", "catalog"),
        ],
        agents: ["target"],
        agentModels: { target: "p/main#high" },
    });
    assert.deepEqual(suggestions(settings), [
        {
            name: "target",
            primary: "p/main#high",
            backups: ["q/same-primary-backup"],
            reason: "Backup used by samePrimary · different provider",
        },
    ]);
});

test("saved backup ranking follows chain order, then provider rules before agent primaries and catalog entries", () => {
    const chainOrder = fixture({
        config: {
            agents: { first: ["p/a", "q/first", "r/second"] },
            providers: { x: ["x/default", "q/provider"] },
        },
        models: [
            model("p", "main"),
            model("p", "a"),
            model("x", "default"),
            model("q", "first"),
            model("r", "second"),
            model("q", "provider"),
            model("q", "catalog"),
        ],
        agents: ["target"],
        agentModels: { target: "p/main" },
    });
    assert.deepEqual(suggestions(chainOrder), [
        {
            name: "target",
            primary: "p/main",
            backups: ["q/first"],
            reason: "Backup used by first · different provider",
        },
    ]);

    const providerSaved = fixture({
        config: { providers: { x: ["x/default", "q/provider-saved"] } },
        models: [
            model("p", "main"),
            model("x", "default"),
            model("q", "provider-saved"),
            model("r", "agent-primary"),
            model("s", "catalog"),
        ],
        agents: ["source", "target"],
        agentModels: { source: "r/agent-primary", target: "p/main" },
    });
    assert.deepEqual(suggestions(providerSaved), [
        {
            name: "source",
            primary: "r/agent-primary",
            backups: ["q/provider-saved"],
            reason: "Backup used by x · different provider",
        },
        {
            name: "target",
            primary: "p/main",
            backups: ["q/provider-saved"],
            reason: "Backup used by x · different provider",
        },
    ]);
});

test("another agent's exact primary beats catalog entries, and catalog order breaks the final tie", () => {
    const primaryTier = fixture({
        config: {},
        models: [model("q", "catalog-first"), model("q", "agent-primary", ["fast"]), model("p", "main")],
        agents: ["source", "target", "hidden"],
        agentModels: { source: "q/agent-primary#fast", target: "p/main", hidden: "r/hidden" },
        hiddenAgents: ["hidden"],
    });
    assert.deepEqual(suggestions(primaryTier), [
        {
            name: "source",
            primary: "q/agent-primary#fast",
            backups: ["p/main"],
            reason: "Primary for target · different provider",
        },
        {
            name: "target",
            primary: "p/main",
            backups: ["q/agent-primary#fast"],
            reason: "Primary for source · different provider",
        },
    ]);

    const catalogTier = fixture({
        config: {},
        models: [model("p", "main"), model("q", "first"), model("r", "second")],
        agents: ["target"],
        agentModels: { target: "p/main" },
    });
    assert.deepEqual(suggestions(catalogTier), [
        {
            name: "target",
            primary: "p/main",
            backups: ["q/first"],
            reason: "Available in the catalog · different provider",
        },
    ]);
});

test("free labels restrict backups before provider grouping and are case-insensitive", () => {
    assert.equal(isFree("p/main-free"), true);
    assert.equal(isFree("p/main:free#high"), true);
    assert.equal(isFree("p/main-FREE"), true);
    assert.equal(isFree("p/free-main"), false);
    assert.equal(isFree("p/main-free#high"), true);

    const crossFree = fixture({
        config: {},
        models: [model("p", "main-free"), model("q", "paid"), model("r", "free:free"), model("s", "free-FREE")],
        agents: ["target"],
        agentModels: { target: "p/main-free" },
    });
    assert.deepEqual(suggestions(crossFree), [
        {
            name: "target",
            primary: "p/main-free",
            backups: ["r/free:free"],
            reason: "Labeled free in the catalog · different provider",
        },
    ]);

    const sameFree = fixture({
        config: { agents: { source: ["x/src", "p/same-free"] } },
        models: [
            model("p", "main:free", ["high"]),
            model("p", "same-free"),
            model("q", "paid-cross"),
            model("x", "src"),
        ],
        agents: ["target"],
        agentModels: { target: "p/main:free#high" },
    });
    assert.deepEqual(suggestions(sameFree), [
        {
            name: "target",
            primary: "p/main:free#high",
            backups: ["p/same-free"],
            reason: "Backup used by source · same provider",
        },
    ]);
});

test("only exact available variants are eligible, while disabled rules and covered agents are skipped", () => {
    const settings = fixture({
        config: {
            agents: {
                disabledSource: ["p/x", "q/disabled-source"],
                disabledTarget: ["p/x", "q/disabled-target"],
                invalidVariant: ["p/x", "q/backup#slow"],
                missingModel: ["p/x", "missing/model"],
                sameModel: ["p/x", "p/main#low"],
                valid: ["p/x", "q/backup#fast"],
            },
            providers: {
                r: ["p/x", "q/provider-disabled"],
                s: ["p/x", "q/disabled-provider"],
            },
            patterns: { "m/*": ["q/backup"] },
            disabled: { agents: ["disabledSource", "disabledTarget"], providers: ["s"] },
        },
        models: [
            model("p", "main", ["low", "high"]),
            model("p", "x"),
            model("p", "y"),
            model("p", "z"),
            model("q", "backup", ["fast"]),
            model("q", "disabled-source"),
            model("q", "disabled-target"),
            model("q", "provider-disabled"),
            model("q", "disabled-provider"),
            model("r", "other"),
            model("r", "other/manual"),
            model("m", "covered"),
        ],
        agents: [
            "eligible",
            "disabledTarget",
            "patternCovered",
            "providerCovered",
            "hiddenTarget",
            "title",
            "compaction",
        ],
        agentModels: {
            eligible: "p/main#high",
            disabledTarget: "p/main",
            patternCovered: "m/covered",
            providerCovered: "r/other",
            hiddenTarget: "p/main",
            title: "p/main",
            compaction: "p/main",
        },
        hiddenAgents: ["hiddenTarget"],
    });
    assert.equal(validRef("q/backup#fast", settings.models), true);
    assert.equal(validRef("q/backup#slow", settings.models), false);
    assert.equal(validRef("r/other/manual", settings.models), true);
    assert.equal(validRef("p/main#default", settings.models), true);
    assert.deepEqual(suggestions(settings), [
        {
            name: "eligible",
            primary: "p/main#high",
            backups: ["q/backup#fast"],
            reason: "Backup used by valid · different provider",
        },
    ]);

    const primaryVariants = fixture({
        config: {},
        models: [model("p", "main", ["low", "high"]), model("q", "backup")],
        agents: ["unsupported", "missing", "malformed", "defaultVariant"],
        agentModels: {
            unsupported: "p/main#turbo",
            missing: "p/nope",
            malformed: "not-a-ref",
            defaultVariant: "p/main#default",
        },
    });
    assert.deepEqual(suggestions(primaryVariants), [
        {
            name: "defaultVariant",
            primary: "p/main#default",
            backups: ["q/backup"],
            reason: "Available in the catalog · different provider",
        },
    ]);
});

test("duplicate candidate models retain the attribution from a matching primary source", () => {
    const settings = fixture({
        config: {
            agents: {
                early: ["p/other", "q/shared"],
                exact: ["p/main#low", "q/shared"],
            },
        },
        models: [model("p", "main", ["low", "high"]), model("p", "other"), model("q", "shared")],
        agents: ["target"],
        agentModels: { target: "p/main#high" },
    });
    assert.deepEqual(suggestions(settings), [
        {
            name: "target",
            primary: "p/main#high",
            backups: ["q/shared"],
            reason: "Backup used by exact · different provider",
        },
    ]);
});

test("suggestion computation is deterministic and does not mutate settings", () => {
    const settings = fixture({
        config: {
            agents: { source: ["p/main", "q/backup"], paused: ["r/pattern"] },
            disabled: { agents: ["paused"], providers: [] },
        },
        models: [model("p", "main"), model("p", "other"), model("q", "backup"), model("r", "pattern")],
        agents: ["zeta", "source", "alpha", "paused"],
        agentModels: { zeta: "p/other", source: "p/main", alpha: "q/backup", paused: "r/pattern" },
    });
    const before = structuredClone(settings);
    const first = suggestions(settings);
    const second = suggestions(settings);
    assert.deepEqual(first, second);
    assert.deepEqual(settings, before);
    assert.deepEqual(
        first.map(({ name, backups }) => [name, backups]),
        [
            ["zeta", ["q/backup"]],
            ["alpha", ["p/other"]],
        ],
    );
});
