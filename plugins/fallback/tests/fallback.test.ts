import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import type { StorageDomain } from "@opencode/plugin/promise/storage";
import { configStore } from "../src/lib/config.ts";
import { copyBackups, diagnostics, setDisabled, setupChain, statusLines, type Guide } from "../src/lib/setup.ts";
import {
    available,
    billingExhaustion,
    billingSkipped,
    catalog,
    chainFor,
    cleanBilling,
    failureReason,
    fallback,
    format,
    parseRef,
    recover,
    temporary,
    validate,
} from "../src/lib/chains.ts";
import { suggestions, validRef, visibleAgents } from "../src/lib/suggestions.ts";
import type { Save, Settings } from "../src/lib/types.ts";

const models = catalog([
    { providerID: "a", id: "one", variants: [{ id: "fast" }] },
    { providerID: "b", id: "two" },
    { providerID: "c", id: "three", enabled: false },
    { providerID: "c", id: "picture", type: "image" },
    { providerID: "c", id: "other/manual" },
]);
const chain = ["a/one#fast", "c/three", "b/two"];
const config = validate({ agents: { helper: chain }, providers: { a: ["b/two"] } });

test("exact references, bounds and agent precedence", () => {
    assert.equal(config.cooldownSeconds, 600);
    assert.deepEqual(chainFor(config, "helper", "a"), chain);
    assert.deepEqual(chainFor(config, "build", "a"), ["b/two"]);
    assert.deepEqual(chainFor(config, "build", "b"), []);
    assert.equal(format(parseRef("c/other/manual#default")), "c/other/manual");
    for (const ref of [null, "*", "*/one", "a/*", "a/one#*", "a/one#", "a/one#x#y", " a/one", "a/"]) {
        assert.throws(() => parseRef(ref));
    }
    for (const input of [
        null,
        { typo: true },
        { cooldownSeconds: 0 },
        { cooldownSeconds: 86401 },
        { cooldownSeconds: 1.1 },
        { agents: { "*": chain } },
        { agents: { build: [] } },
        { providers: { a: ["a/one", "a/one#fast"] } },
        { agents: { build: Array.from({ length: 17 }, (_, i) => `a/${i}`) } },
    ])
        assert.throws(() => validate(input));
});

test("disabled rules keep their entries, shadow provider defaults and validate their targets", () => {
    const paused = structuredClone(config);
    setDisabled(paused, "agents", "helper", true);
    assert.deepEqual(chainFor(validate(paused), "helper", "a"), []);
    assert.deepEqual(paused.agents.helper, chain);
    assert.deepEqual(chainFor(paused, "build", "a"), ["b/two"]);
    setDisabled(paused, "providers", "a", true);
    assert.deepEqual(chainFor(paused, "build", "a"), []);
    setDisabled(paused, "agents", "helper", false);
    assert.deepEqual(chainFor(paused, "helper", "a"), chain);
    setDisabled(paused, "providers", "a", false);
    assert.deepEqual(paused, config);
    for (const disabled of [null, [], { invalid: [] }, { agents: "helper" }, { providers: ["unknown"] }]) {
        assert.throws(() => validate({ ...config, disabled }));
    }
});

test("diagnostics identify missing models, variants and entries beyond the retry budget", () => {
    assert.deepEqual(diagnostics(["a/one#fast", "b/two#default"], models), []);
    const warnings = diagnostics(["a/one#unknown", "c/three"], models);
    assert.deepEqual(warnings, [
        "Unsupported variant: a/one#unknown",
        "Unavailable model: c/three",
        "No usable model in this chain.",
    ]);
    const long = Array.from({ length: 12 }, (_, i) => ({ providerID: "a", id: String(i), variants: [] }));
    const issues = diagnostics(
        long.map((m) => `a/${m.id}`),
        long,
    );
    assert.match(issues[0], /11 attempts: a\/11/);
    assert.match(issues[1], /10 retries/);
    const lines = statusLines(
        {
            agent: "helper",
            selected: "b/two",
            preferred: null,
            rule: "agent:helper",
            disabled: true,
            chain,
            cooldowns: {},
            diagnostics: warnings,
            lastFailure: { model: "a/one", reason: "HTTP 429", at: 1000 },
        },
        4000,
    );
    assert.match(lines.join("\n"), /agent:helper \(disabled\)/);
    assert.match(lines.join("\n"), /HTTP 429 · 3s ago/);
    assert(lines.includes(warnings[0]));
});

test("skip disabled, non-chat, absent and unsupported variants; never loop or add unlisted models", () => {
    assert.equal(models.length, 3);
    assert(!available(models, parseRef("a/one#slow")));
    assert(available(models, parseRef("a/one#default")));
    const manual = parseRef("c/other/manual");
    const first = fallback(chain, models, manual, undefined, 0, 10);
    assert(first.target);
    assert.equal(first.target, "a/one#fast");
    const second = fallback(chain, models, parseRef(first.target), first, 500, 10);
    assert(second.target);
    assert.equal(second.target, "b/two");
    const exhausted = fallback(chain, models, parseRef("b/two"), second, 20000, 10);
    assert.equal(exhausted.target, undefined);
    assert.equal(exhausted.failed["b/two"], 30000);
    const route = { ...second, preferred: format(manual) };
    const early = recover(chain, models, route, 9999);
    assert(early);
    assert.equal(format(early), "b/two");
    const later = recover(chain, models, route, 10000);
    assert(later);
    assert.equal(format(later), "c/other/manual");
    assert.equal(fallback(["a/one#slow", "missing/nope"], models, manual, undefined, 0, 1).target, undefined);
});

test("cooldowns respect the longer delay and cap untrusted provider hints at one day", () => {
    const delay = (retryAfterMs: number) =>
        fallback(chain, models, parseRef("a/one"), undefined, 0, 60, { retryAfterMs }).failed["a/one"];
    assert.equal(delay(1000), 60000);
    assert.equal(delay(90000), 90000);
    assert.equal(delay(Number.MAX_SAFE_INTEGER), 86400000);
});

test("workspace limits cool down the provider's configured entries; model limits only affect one", () => {
    type Failure = NonNullable<Parameters<typeof fallback>[6]>;
    const list = [...models, { providerID: "a", id: "another", variants: [] }];
    const tryNext = (error: Failure) =>
        fallback(["a/one", "a/another", "b/two"], list, parseRef("a/one"), undefined, 0, 60, error);
    const metadata = { coverage: "all", resetsAt: new Date(120000).toISOString() };
    const google = { error: { details: [{ reason: "BudgetLimitError", metadata }] } };
    const workspace = tryNext({ type: "provider.budget-limit", response: { body: JSON.stringify(google) } });
    assert.equal(workspace.target, "b/two");
    assert.deepEqual(workspace.failed, { "a/one": 120000, "a/another": 120000 });
    const model = { error: { type: "BudgetLimitError" }, metadata: { ...metadata, coverage: "models" } };
    assert.equal(
        tryNext({ type: "provider.model-budget-limit", response: { body: JSON.stringify(model) } }).target,
        "a/another",
    );
    // Malformed budget envelopes fail closed instead of falling back.
    const malformed = { response: { body: "{BudgetLimitError" } };
    assert(!temporary(malformed));
    assert.equal(tryNext(malformed).target, undefined);
    assert.deepEqual(tryNext(malformed).failed, {});
});

test("classify retryable provider failures conservatively", () => {
    for (const status of [429, 500, 503, 529]) assert(temporary({ status }));
    for (const message of ["overloaded", "usage_limit", "too many requests"]) assert(temporary({ message }));
    for (const status of [400, 401, 403, 404, 422]) assert(!temporary({ status, message: "quota" }));
    for (const message of [
        "authentication failed",
        "content_filter",
        "context length",
        "request cancelled",
        "quota exceeded",
    ]) {
        assert(!temporary({ status: 503, message }));
    }
    assert(!temporary({ message: "bad request" }));

    // Only positive, unambiguous hard billing is a skip.
    for (const error of [
        { status: 402, message: "Insufficient credits" },
        { status: 429, type: "provider.unknown", code: "insufficient_quota" },
        {
            status: 402,
            type: "provider.quota",
            response: { body: JSON.stringify({ error: { code: "insufficient_quota" } }) },
        },
        { status: 400, message: "billing hard limit reached" },
        { error: { code: "CreditLimitExceeded" } },
        { status: 402, code: "billing_account_exhausted" },
        { status: 429, type: "provider.unknown", code: "billing_account_exhausted" },
        { status: 402, code: "account_billing_limit_exceeded" },
    ]) {
        assert(billingExhaustion(error), JSON.stringify(error));
        assert(!temporary(error), JSON.stringify(error));
    }
    assert.equal(failureReason({ status: 402, code: "billing_account_exhausted" }), "Provider account unavailable");

    // Ambiguous billing, authentication, refusal, policy and cancellation
    // signals are explicit unsafe vetoes, never skips or cooldowns.
    for (const error of [
        { status: 402 },
        { status: 402, type: "provider.quota" },
        { status: 402, type: "provider.unknown" },
        { status: 400, message: "Insufficient credits: private-account-detail" },
        { status: 429, type: "provider.quota", message: "Insufficient credits raw-secret" },
        { type: "provider.billing-limit" },
        { status: 401 },
        { status: 403 },
        { status: 401, code: "insufficient_quota" },
        { status: 429, type: "provider.auth", code: "insufficient_quota" },
        { status: 402, type: "provider.content-filter" },
        { status: 503, message: "request cancelled insufficient credits" },
        { status: 402, type: "provider.rate-limit" },
    ]) {
        assert(!billingExhaustion(error), JSON.stringify(error));
        assert(!temporary(error), JSON.stringify(error));
    }

    // Explicit reset or typed transient signals beat conflicting credit hints.
    for (const error of [
        { status: 402, type: "provider.free-limit" },
        { status: 402, type: "provider.budget-limit" },
        { status: 429, type: "provider.rate-limit" },
        { status: 429, type: "provider.rate-limit", code: "insufficient_quota" },
        { status: 429, type: "provider.budget-limit", code: "insufficient_quota" },
    ]) {
        assert(!billingExhaustion(error), JSON.stringify(error));
        assert(temporary(error), JSON.stringify(error));
    }
});

test("billing exhaustion skips the provider without consuming a cooldown and survives prompt recovery", () => {
    const list = [
        ...models,
        { providerID: "a", id: "another", variants: [] },
        { providerID: "d", id: "go", variants: [] },
    ];
    const chain = ["a/one", "a/another", "d/go"];
    const billing = { status: 402, type: "provider.unknown", code: "insufficient_quota" };
    const first = fallback(chain, list, parseRef("a/one"), undefined, 1000, 600, billing);
    assert.equal(first.target, "d/go");
    assert.deepEqual(first.failed, {});
    assert.deepEqual(first.attempted, ["a/one"]);
    assert.deepEqual(first.billing, { providers: ["a"], models: ["a/one"] });
    assert(billingSkipped(parseRef("a/another"), first.billing));

    // A transient cooldown on another provider is still recorded and recovered.
    const second = fallback(chain, list, parseRef("d/go"), first, 1000, 600, {
        status: 429,
        type: "provider.rate-limit",
    });
    assert.equal(second.target, undefined);
    assert.equal(second.failed["d/go"], 601000);
    assert.equal(second.failed["a/one"], undefined);
    assert.deepEqual(second.billing, first.billing);
    const recovered = recover(chain, list, { preferred: "a/one", failed: {}, billing: first.billing }, 700000);
    assert(recovered);
    assert.equal(format(recovered), "d/go");
    assert.equal(cleanBilling({ providers: ["a", "a", 7], models: ["a/one#high", "bad"] })?.providers[0], "a");
});

test("native storage layers changes over options, protects revisions and leaves routes untouched", async () => {
    const values = new Map<string, unknown>([["route/s", { agent: "helper" }]]);
    const storage: StorageDomain = {
        async get(key) {
            return structuredClone(values.get(key)) as Awaited<ReturnType<StorageDomain["get"]>>;
        },
        async set(key, value) {
            values.set(key, structuredClone(value));
        },
        async remove(key) {
            values.delete(key);
        },
        async scan() {
            return { entries: [] };
        },
    };
    const options = { cooldownSeconds: 90 };
    const a = configStore({ storage, options });
    const b = configStore({ storage, options });
    const initial = await a.readConfig();
    assert.deepEqual(initial.config, validate(options));
    assert.equal(values.size, 1);
    const saves = await Promise.allSettled([
        a.saveConfig({ revision: initial.revision, config }),
        b.saveConfig({ revision: initial.revision, config: validate({ cooldownSeconds: 2 }) }),
    ]);
    assert.deepEqual(
        saves.map((s) => s.status),
        ["fulfilled", "rejected"],
    );
    assert.equal(saves[1].status, "rejected");
    assert(saves[1].reason instanceof Error);
    assert.match(saves[1].reason.message, /Reload/);
    const restored = await configStore({ storage, options: {} }).readConfig();
    assert.deepEqual(restored.config, config);
    assert.deepEqual(values.get("route/s"), { agent: "helper" });
    await assert.rejects(b.saveConfig(initial), /Reload/);
    const stored = structuredClone(values.get("config"));
    const invalid = { ...(await b.readConfig()), config: { cooldownSeconds: 0 } } as unknown as Save;
    await assert.rejects(b.saveConfig(invalid), /Cooldown/);
    assert.deepEqual(values.get("config"), stored);
    values.set("config", null);
    await assert.rejects(a.readConfig(), /Expected/);
    assert.equal(values.get("config"), null);
});

test("setup cancels at any step, requires two distinct models and protects existing rules", async () => {
    const settings = { config, models, revision: "v1", agents: ["build", "helper"] };
    const before = structuredClone(settings);
    const choices: (string | boolean)[] = ["agents:build", "a/one", "fast", "b/two", true];
    const unused: Guide = {
        select: async () => undefined,
        confirm: async () => undefined,
    };
    for (let i = 0; i < choices.length; i++) {
        const answers = choices.slice(0, i);
        const guide: Guide = {
            select: async () => {
                const answer = answers.shift();
                return typeof answer === "string" ? answer : undefined;
            },
            confirm: async () => {
                const answer = answers.shift();
                return typeof answer === "boolean" ? answer : undefined;
            },
        };
        assert.equal(await setupChain(settings, "build", guide), undefined);
    }
    assert.deepEqual(settings, before);
    assert.equal(
        await setupChain(settings, "helper", {
            select: async (_, options) => {
                assert(!options.some((o) => o.value === "agents:helper"));
                return "agents:helper";
            },
            confirm: async () => {
                throw new Error("Unexpected confirmation");
            },
        }),
        undefined,
    );
    await assert.rejects(setupChain({ ...settings, models: [models[0]] }, "build", unused), /at least two/);
});

// The host provides both identity helpers at load time.
vi.mock("@opencode/plugin/tui", () => ({ Plugin: { define: (value: unknown) => value } }));
vi.mock("@opencode/plugin/rpc", () => ({ Rpc: { define: (value: unknown) => value } }));

test("TUI palette uses the routed location and asks before saving an edited chain", async () => {
    const { default: tui } = await import("../src/tui.ts");
    const answers = ["agents:helper", "1", "remove", "done"];
    let confirmed = false;
    const saved: { input?: Save } = {};
    const currentSave = () => {
        if (!saved.input) throw new Error("Expected a saved draft");
        return saved.input;
    };
    let message: string | undefined;
    let commands: {
        slash?: unknown;
        run(input?: string): void | false | Promise<void>;
    }[] = [];
    const notify: Record<string, (event: { data: unknown }) => void> = {};
    let toastValue: { message: string; variant?: string } | undefined;
    const currentToast = () => {
        if (!toastValue) throw new Error("Expected a toast");
        return toastValue;
    };
    const client = {
        events: {
            on(event: string, handler: (event: { data: unknown }) => void) {
                notify[event] = handler;
                return () => {
                    delete notify[event];
                };
            },
        },
        async reset(input: { sessionID: string }, options: { location: { directory: string } }) {
            assert.equal(input.sessionID, "s");
            assert.equal(options.location.directory, "/project");
            return { selected: "a/one#fast" };
        },
        async status(input: { sessionID: string }, options: { location: { directory: string } }) {
            assert.deepEqual(input, { sessionID: "s" });
            assert.deepEqual(options.location, { directory: "/project" });
            return { selected: "a/one", chain, cooldowns: {} };
        },
        async read(): Promise<Settings> {
            return { config: structuredClone(config), models, agents: ["helper"], revision: "v1" };
        },
        async save(input: Save): Promise<Settings> {
            saved.input = input;
            return { config: input.config, revision: input.revision, models, agents: ["helper"] };
        },
    };
    const cleanup = tui.setup({
        keymap: {
            layer(
                fn: () => {
                    commands: readonly { slash?: unknown; run(input?: string): void | false | Promise<void> }[];
                },
            ) {
                commands = [...fn().commands];
            },
        },
        client: {
            rpc(spec: { id: string }) {
                assert.equal(spec.id, "fallback");
                return client;
            },
        },
        data: { session: { get: () => ({ agent: "helper", location: { directory: "/project" } }) } },
        ui: {
            router: { current: () => ({ type: "session", sessionID: "s" }) },
            toast: {
                show(value: { message: string; variant?: string }) {
                    toastValue = value;
                },
            },
            dialog: {
                select: async ({ options }: { options: { value: string }[] }) => {
                    const answer = answers.shift();
                    if (answer !== undefined)
                        assert(
                            options.some((o) => o.value === answer),
                            `missing option: ${answer}`,
                        );
                    return answer;
                },
                prompt: async ({ title }: { title: string }) => {
                    assert.match(title, /Cooldown/);
                    return "120";
                },
                confirm: async () => confirmed,
                alert: async (value: { message: string }) => {
                    message = value.message;
                },
            },
        },
    } as unknown as Parameters<typeof tui.setup>[0]);
    assert(!commands.some((command) => command.slash));
    await commands[0].run();
    assert.match(message!, /a\/one#fast → c\/three → b\/two/);
    await commands[1].run();
    assert.equal(saved.input, undefined);
    confirmed = true;
    answers.push("agents:helper", "1", "remove", "1", "up", "done");
    await commands[1].run();
    assert.equal(currentSave().revision, "v1");
    assert.deepEqual(currentSave().config.agents.helper, ["b/two", "a/one#fast"]);
    answers.push("agents:helper", "toggle", "done");
    await commands[1].run();
    assert.deepEqual(currentSave().config.disabled, { agents: ["helper"], providers: [] });
    assert.deepEqual(currentSave().config.agents.helper, chain);
    answers.push("agents:helper", "0", "variant", "default", "2", "remove", "add", "c/other/manual", "done");
    await commands[1].run();
    assert.deepEqual(currentSave().config.agents.helper, ["a/one", "c/three", "c/other/manual"]);
    answers.push("providers:a", "0", "remove", "done");
    await commands[1].run();
    assert.deepEqual(currentSave().config.providers, {});
    answers.push("providers:b", "b/two", "a/one", "default");
    await commands[2].run();
    assert.deepEqual(currentSave().config.providers, { a: ["b/two"], b: ["b/two", "a/one"] });
    assert.deepEqual(currentSave().config.agents, config.agents);
    assert.equal(currentSave().config.cooldownSeconds, 600);
    assert.match(message!, /Saved the chain for b/);
    answers.push("cooldownSeconds");
    await commands[1].run();
    assert.equal(currentSave().config.cooldownSeconds, 120);
    await commands[3].run();
    assert.match(message!, /Restored a\/one#fast/);
    const data = { sessionID: "s", from: "a/one", to: "b/two", agent: "build", reason: "HTTP 429" };
    notify.switched({ data: { ...data, sessionID: "other" } });
    assert.equal(toastValue, undefined);
    notify.switched({ data });
    assert.match(currentToast().message, /a\/one → b\/two · HTTP 429/);
    notify.blocked({ data: { sessionID: "s", reason: "Cooling down" } });
    assert.equal(currentToast().message, "Cooling down");
    assert.equal(currentToast().variant, "error");
    if (typeof cleanup !== "function") throw new Error("Expected TUI cleanup");
    await cleanup();
    assert.deepEqual(notify, {});
});

test("suggestions use exact available refs and omit configured, default-covered and hidden agents", () => {
    const settings: Settings = {
        revision: "v1",
        config: validate({
            agents: { ready: ["a/one#fast", "b/two", "a/missing"], disabled: ["b/two"] },
            providers: { c: ["b/two"] },
            disabled: { agents: ["disabled"], providers: [] },
        }),
        models: [...models, { providerID: "a", id: "third", variants: ["precise"] }],
        agents: ["ready", "new", "defaulted", "disabled", "hidden", "title"],
        agentModels: {
            ready: "a/one#fast",
            new: "a/one#fast",
            defaulted: "c/three",
            disabled: "b/two",
            hidden: "a/third#precise",
        },
        hiddenAgents: ["hidden"],
    };
    assert.deepEqual(visibleAgents(settings), ["ready", "new", "defaulted", "disabled"]);
    assert.equal(validRef("a/third#precise", settings.models), true);
    assert.equal(validRef("a/third#unknown", settings.models), false);
    const result = suggestions(settings);
    assert.deepEqual(
        result.map(({ name }) => name),
        ["new"],
    );
    assert.deepEqual(result[0], {
        name: "new",
        primary: "a/one#fast",
        backups: ["b/two"],
        reason: "Backup used by ready · different provider",
    });
});

test("suggestions retain empty backup recommendations and restrict free primaries to free backups", () => {
    const settings: Settings = {
        revision: "v1",
        config: validate({ agents: { source: ["x/main:free", "y/backup:free"] }, providers: {} }),
        models: [
            { providerID: "x", id: "main:free", variants: [] },
            { providerID: "x", id: "paid", variants: [] },
            { providerID: "y", id: "backup:free", variants: [] },
        ],
        agents: ["freeAgent", "paidAgent"],
        agentModels: { freeAgent: "x/main:free", paidAgent: "x/paid" },
    };
    const result = suggestions(settings);
    assert.deepEqual(
        result.map(({ backups }) => backups),
        [["y/backup:free"], ["y/backup:free"]],
    );
    const alone = {
        ...settings,
        config: validate({ agents: {}, providers: {} }),
        agents: ["freeAgent"],
        agentModels: { freeAgent: "x/main:free" },
        models: settings.models.slice(0, 1),
    };
    assert.deepEqual(suggestions(alone)[0].backups, []);
});

test("bulk setup reviews once, prioritizes a matching primary across variants and preserves existing settings", async () => {
    const settings: Settings = {
        config: validate({
            agents: { other: ["a/other", "c/other/manual"], ready: ["a/one", "b/two"] },
            cooldownSeconds: 127,
        }),
        revision: "r1",
        agents: ["build", "helper", "ready", "plan", "title"],
        models,
        agentModels: { build: "a/one#fast", helper: "a/one", ready: "a/one", plan: "b/two" },
    };
    const before = structuredClone(settings);
    const calls: string[] = [];
    const guide: Guide = {
        select: async () => {
            throw new Error("Unexpected custom selection");
        },
        multi: async (title, choices) => {
            calls.push("select");
            assert.match(title, /1\/4 agents/);
            assert.match(choices[0].label, /build → b\/two/);
            assert.match(choices[0].description!, /a\/one#fast/);
            assert.match(choices[0].description!, /ready/);
            return ["agents:build", "agents:helper", "agents:ready", "agents:title"];
        },
        confirm: async (_, lines) => {
            calls.push("review");
            assert.match(lines, /build\na\/one#fast → b\/two/);
            assert.match(lines, /helper\na\/one → b\/two/);
            assert.doesNotMatch(lines, /plan|title|ready/);
            return true;
        },
    };
    const result = await setupChain(settings, "build", guide);
    assert(result);
    assert.deepEqual(calls, ["select", "review"]);
    assert.equal(result.count, 2);
    assert.deepEqual(result.input, {
        revision: "r1",
        config: {
            ...settings.config,
            agents: { ...settings.config.agents, build: ["a/one#fast", "b/two"], helper: ["a/one", "b/two"] },
        },
    });
    assert.deepEqual(settings, before);
    assert.equal(await setupChain(settings, "build", { ...guide, confirm: async () => false }), undefined);
    assert.deepEqual(settings, before);
});

test("free suffix, provider limits and disabled defaults constrain suggestions; copies preserve target primaries", () => {
    const settings: Settings = {
        revision: "v1",
        config: validate({ providers: { c: ["b/two"] }, disabled: { providers: ["c"] }, agents: { ready: ["b/two"] } }),
        agents: ["ready", "demo", "build", "plan", "helper", "title"],
        agentModels: {
            ready: "b/two",
            demo: "a/demo-free#high",
            build: "a/one#fast",
            plan: "c/other/manual",
            helper: "b/two",
        },
        models: [
            ...models,
            { providerID: "a", id: "demo-free", variants: ["high"] },
            { providerID: "a", id: "also-free", variants: [] },
        ],
    };
    const proposals = suggestions(settings);
    assert.deepEqual(
        proposals.map((s) => s.name),
        ["demo", "build", "helper"],
    );
    assert.deepEqual(proposals[0].backups, ["a/also-free"]);
    assert.deepEqual(proposals[1].backups, ["b/two"]);
    assert.deepEqual(
        copyBackups(
            settings,
            ["c/other/manual", "a/one", "b/two", "z/missing"],
            ["build", "helper", "ready", "plan", "absent", "title", "demo"],
        ),
        {
            agents: { build: ["a/one#fast", "b/two"], helper: ["b/two", "a/one"] },
            skipped: ["ready", "plan", "absent", "title", "demo"],
        },
    );
    assert.deepEqual(copyBackups(settings, ["b/two", "a/one", "a/also-free"], ["demo"]).agents, {
        demo: ["a/demo-free#high", "a/also-free"],
    });
});
