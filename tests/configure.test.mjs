import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { buildDraft } from "../plugins/fallback/src/lib/configure.ts";
import { validate } from "../plugins/fallback/src/lib/chains.ts";
import { fallbackCommand, globalReport } from "../plugins/fallback/src/lib/command.ts";
import { registerTools } from "../plugins/fallback/src/lib/tools.ts";

const models = [
    { providerID: "a", id: "one", variants: ["fast"] },
    { providerID: "a", id: "two", variants: [] },
    { providerID: "b", id: "three", variants: ["careful"] },
];

test("global report includes disabled rules and ordered pattern backups without session details", () => {
    const report = globalReport(
        validate({
            patterns: { "a/*": ["b/two#fast", "c/three"] },
            disabled: { patterns: ["a/*"] },
        }),
    );
    assert.match(report, /a\/\* \(disabled\): b\/two#fast → c\/three/);
    assert.match(report, /Agents: none/);
    assert.match(report, /Provider defaults: none/);
    assert.doesNotMatch(report, /Selected:|Last failure:/);
});

test("approval is scoped to the calling session and form; stops and disposal discard the proposal", async () => {
    const forms = [];
    const cancelled = [];
    const command = fallbackCommand(
        {
            async create(form) {
                forms.push(form);
            },
            async cancel({ formID }) {
                cancelled.push(formID);
            },
        },
        {},
    );
    const tools = {};
    const writes = [];
    registerTools(
        {
            add(tool) {
                tools[tool.name] = tool;
            },
        },
        {
            approve: command.approve,
            async settings(input) {
                if (input) writes.push(input);
                return settings();
            },
        },
    );
    const ask = async (controller) => {
        const result = tools.fallback_configure.execute(
            { changes: [], cooldownSeconds: 30 },
            { sessionID: "one", signal: controller.signal },
        );
        await new Promise((resolve) => setImmediate(resolve));
        return { result, id: forms.at(-1).id };
    };
    const stop = new AbortController();
    const first = await ask(stop);
    command.settle("other", first.id, "save");
    command.settle("one", "wrong", "save");
    stop.abort();
    assert.equal(JSON.parse((await first.result).content).cancelled, true);
    const second = await ask(new AbortController());
    command.settle("one", first.id, "save");
    await command.dispose();
    assert.equal(JSON.parse((await second.result).content).cancelled, true);
    assert.deepEqual(cancelled, [first.id, second.id]);
    assert.deepEqual(writes, []);
});
const settings = (
    config = validate({
        agents: { helper: ["a/one#fast", "b/three"] },
        providers: { a: ["a/one"] },
        patterns: { "b/*": ["a/two"] },
        cooldownSeconds: 600,
        disabled: { agents: ["helper"] },
    }),
) => ({
    revision: "rev",
    config,
    agents: ["helper", "other"],
    models,
    agentModels: { helper: "a/one" },
});

test("builds immutable ordered snapshots, preserving exact variants and disabled status", () => {
    const before = settings();
    const result = buildDraft(before, {
        changes: [
            { action: "set", scope: "agents", name: "helper", models: ["a/one#fast", "b/*"] },
            { action: "set", scope: "patterns", name: "future/*", models: ["a/*"] },
        ],
    });
    assert.deepEqual(result.input.config.agents.helper, ["a/one#fast", "b/three"]);
    assert.deepEqual(result.input.config.patterns["future/*"], ["a/one", "a/two"]);
    assert.deepEqual(result.input.config.disabled.agents, ["helper"]);
    assert.deepEqual(before.config.agents.helper, ["a/one#fast", "b/three"]);
    assert.match(result.summary, /a\/one#fast → b\/three/);
    assert.match(result.summary, /disabled/);
    assert.match(result.summary, /Override warning/);
});

test("supports toggle, delete and cooldown-only drafts", () => {
    const fresh = buildDraft(settings(validate({})), {
        changes: [{ scope: "patterns", action: "set", name: "b/*", models: ["a/*"] }],
    });
    assert.deepEqual(fresh.input.config.patterns, { "b/*": ["a/one", "a/two"] });
    assert.match(fresh.summary, /Before: no rule\nAfter: enabled · a\/one → a\/two/);
    const first = buildDraft(settings(), {
        changes: [
            { action: "enable", scope: "agents", name: "helper" },
            { action: "disable", scope: "providers", name: "a" },
        ],
    });
    assert.equal(first.input.config.disabled.agents.includes("helper"), false);
    assert.equal(first.input.config.disabled.providers.includes("a"), true);
    const deleted = buildDraft(settings(), { changes: [{ action: "delete", scope: "agents", name: "helper" }] });
    assert.equal(Object.hasOwn(deleted.input.config.agents, "helper"), false);
    const cooldown = buildDraft(settings(), { changes: [], cooldownSeconds: 90 });
    assert.equal(cooldown.input.config.cooldownSeconds, 90);
});

test("rejects malformed, unknown, duplicate, unavailable and oversized edits", () => {
    const invalid = [
        { changes: [{ action: ["set"], scope: "agents", name: "helper" }] },
        { changes: [{ action: "delete", scope: ["agents"], name: "helper" }] },
        { changes: [{ action: "set", scope: "agents", name: "new", models: ["a/one"] }] },
        { changes: [{ action: "set", scope: "providers", name: "unknown", models: ["a/one"] }] },
        { changes: [{ action: "set", scope: "agents", name: "helper", models: ["a/*"] }] },
        { changes: [{ action: "set", scope: "agents", name: "helper", models: ["a/missing"] }] },
        { changes: [{ action: "set", scope: "agents", name: "helper", models: ["a/one", "a/one#fast"] }] },
        { changes: [{ action: "disable", scope: "agents", name: "helper", extra: true }] },
        {
            changes: [
                { action: "enable", scope: "agents", name: "helper" },
                { action: "delete", scope: "agents", name: "helper" },
            ],
        },
        { changes: [], cooldownSeconds: 0 },
        { changes: [{ action: "enable", scope: "agents", name: "other" }] },
        { changes: Array.from({ length: 33 }, () => ({ action: "enable", scope: "agents", name: "helper" })) },
    ];
    for (const input of invalid) assert.throws(() => buildDraft(settings(), input));
});
