import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import type { ToolEditor } from "@opencode/plugin/promise/tool";
import { buildDraft } from "../src/lib/configure.ts";
import { validate } from "../src/lib/chains.ts";
import { fallbackCommand, globalReport } from "../src/lib/command.ts";
import { registerTools } from "../src/lib/tools.ts";
import type { Save, Settings, Status } from "../src/lib/types.ts";

type Forms = Plugin.Context["session"]["form"];
type FormInput = Parameters<Forms["create"]>[0];
type RegisteredTool = {
    execute(
        input: {
            changes?: unknown[];
            cooldownSeconds?: number;
            compact?: boolean;
            catalog?: { kind?: "agents" | "models"; query?: string; offset?: number; limit?: number };
            includeSuggestions?: boolean;
        },
        context: { sessionID: string; signal: AbortSignal },
    ): Promise<{ content: string }>;
};

const models: Settings["models"] = [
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
    const forms: FormInput[] = [];
    const cancelled: string[] = [];
    const command = fallbackCommand(
        {
            async list() {
                return [];
            },
            async create(form) {
                forms.push(form);
                assert(form.id);
                return {
                    id: form.id,
                    sessionID: form.sessionID,
                    title: form.title,
                    fields: form.fields,
                } as Awaited<ReturnType<Forms["create"]>>;
            },
            async get() {
                throw new Error("Not implemented");
            },
            async reply() {},
            async cancel({ formID }) {
                cancelled.push(formID);
            },
        },
        {
            async explain() {},
            async report() {},
            async settings(): Promise<Settings> {
                throw new Error("Not implemented");
            },
            async status(): Promise<Status> {
                throw new Error("Not implemented");
            },
            async reset(): Promise<Status> {
                throw new Error("Not implemented");
            },
        },
    );
    const tools: Record<string, RegisteredTool> = {};
    const writes: Save[] = [];
    const editor: ToolEditor = {
        list: () => [],
        get: () => undefined,
        namespace() {},
        add(tool) {
            tools[tool.name] = tool as unknown as RegisteredTool;
        },
        update() {},
        remove() {},
    };
    registerTools(editor, {
        approve: command.approve,
        async settings(input) {
            if (input) writes.push(input);
            return settings();
        },
        async status(): Promise<Status> {
            throw new Error("Not implemented");
        },
    });
    const ask = async (controller: AbortController, compact = false) => {
        const result = tools.fallback_configure.execute(
            { changes: [], cooldownSeconds: 30, ...(compact && { compact }) },
            { sessionID: "one", signal: controller.signal },
        );
        await new Promise((resolve) => setImmediate(resolve));
        const form = forms.at(-1);
        assert(form?.id);
        return { result, id: form.id };
    };
    const stop = new AbortController();
    const first = await ask(stop);
    command.settle("other", first.id, "save");
    command.settle("one", "wrong", "save");
    stop.abort();
    const cancelledResult = JSON.parse((await first.result).content) as { cancelled?: boolean };
    assert.equal(cancelledResult.cancelled, true);
    const second = await ask(new AbortController());
    command.settle("one", first.id, "save");
    await command.cancel("one");
    const disposedResult = JSON.parse((await second.result).content) as { cancelled?: boolean };
    assert.equal(disposedResult.cancelled, true);
    const third = await ask(new AbortController(), true);
    command.settle("one", forms.at(-1)!.id!, "save");
    const compactResult = JSON.parse((await third.result).content) as {
        saved: boolean;
        revision: string;
        applied: string[];
        cooldownSeconds: number;
    };
    assert.deepEqual(compactResult, {
        saved: true,
        revision: "rev",
        applied: [],
        cooldownSeconds: 600,
    });
    await command.dispose();
    assert.deepEqual(cancelled, [first.id, second.id]);
    assert.equal(writes.length, 1);
});
const settings = (
    config = validate({
        agents: { helper: ["a/one#fast", "b/three"] },
        providers: { a: ["a/one"] },
        patterns: { "b/*": ["a/two"] },
        cooldownSeconds: 600,
        disabled: { agents: ["helper"] },
    }),
): Settings => ({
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
    assert(result.input.config.patterns);
    assert(result.input.config.disabled);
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
    assert(first.input.config.disabled);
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

test("settings supports filtered pages with explicit continuation and opt-out suggestions", async () => {
    const tools: Record<string, RegisteredTool> = {};
    const editor: ToolEditor = {
        list: () => [],
        get: () => undefined,
        namespace() {},
        add(tool) {
            tools[tool.name] = tool as unknown as RegisteredTool;
        },
        update() {},
        remove() {},
    };
    registerTools(editor, {
        async approve() {
            return false;
        },
        async settings(input?: Save): Promise<Settings> {
            return input ? { ...settings(), revision: "next" } : settings();
        },
        async status(): Promise<Status> {
            throw new Error("Not implemented");
        },
    });
    const page = JSON.parse(
        (
            await tools.fallback_settings.execute(
                {
                    catalog: { kind: "models", query: "a/", limit: 1 },
                    includeSuggestions: false,
                },
                { sessionID: "one", signal: new AbortController().signal },
            )
        ).content,
    );
    assert.deepEqual(page.models, [models[0]]);
    assert.deepEqual(page.catalog, { kind: "models", offset: 0, count: 1, total: 2, hasMore: true, nextOffset: 1 });
    assert.equal("suggestions" in page, false);
    const next = JSON.parse(
        (
            await tools.fallback_settings.execute(
                {
                    catalog: { kind: "models", query: "a/", offset: page.catalog.nextOffset, limit: 1 },
                },
                { sessionID: "one", signal: new AbortController().signal },
            )
        ).content,
    );
    assert.deepEqual(next.models, [models[1]]);
    assert.equal(next.catalog.hasMore, false);
    assert(Array.isArray(next.suggestions));
});
