import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { fallbackCommand } from "../src/lib/command.ts";
import { format, parseRef, validate } from "../src/lib/chains.ts";
import { explainText } from "../src/lib/explain.ts";
import type { Route, Selection } from "../src/lib/server-routes.ts";
import type { ModelEntry, Status } from "../src/lib/types.ts";
import { openServer, paths } from "./plugin-host.ts";

type Forms = Plugin.Context["session"]["form"];
type FormInput = Parameters<Forms["create"]>[0];

const now = 1_000_000;
const models: ModelEntry[] = [
    { providerID: "a", id: "one", variants: ["fast"] },
    { providerID: "a", id: "two", variants: [] },
    { providerID: "b", id: "three", variants: ["high"] },
    { providerID: "c", id: "four", variants: ["low"] },
    { providerID: "e", id: "five", variants: [] },
];

function route(overrides: Partial<Route> = {}): Route {
    return {
        agent: "build",
        provider: "a",
        source: "a/one#fast",
        preferred: "a/one#fast",
        target: "a/two",
        manual: false,
        failed: {},
        ...overrides,
    };
}

function selection(value: Route, target = value.target): Selection {
    return { stored: { target, routes: [value] }, route: value };
}

test("explain shows effective rule, variants, billing and cooldown skips, recovery and retry exclusions", () => {
    const config = validate({
        agents: {
            build: ["a/one#fast", "a/two", "b/three#high", "d/missing", "c/four#high", "e/five"],
        },
        cooldownSeconds: 60,
    });
    const value = route({
        failed: { "a/two": now + 45_000, "b/three": now - 1 },
        billing: { providers: ["b"], models: ["a/one"] },
        attempted: ["a/one", "a/two", "b/three"],
        lastFailure: { model: "a/one", reason: "raw-secret-legacy", at: now - 3_000 },
    });
    const text = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("a/two"),
        defaultModel: parseRef("a/one#fast"),
        selection: selection(value),
    });
    assert.match(text, /^Fallback · Routing explanation/m);
    assert.match(text, /^Agent: build$/m);
    assert.match(text, /^Selected: a\/two$/m);
    assert.match(text, /^Selection: automatic fallback route \(preferred a\/one#fast\)$/m);
    assert.match(text, /^Rule: agent:build$/m);
    assert.match(text, /^Chain \(in order\):$/m);
    const lines = text.split("\n");
    assert(
        lines.includes("- a/one#fast — skipped: billing/account skip (not a timed cooldown); excluded from retries"),
    );
    assert(lines.includes("- a/two — skipped: timed cooldown 45s remaining; excluded from retries"));
    assert(
        lines.includes("- b/three#high — skipped: billing/account skip (not a timed cooldown); excluded from retries"),
    );
    assert(lines.includes("- d/missing — skipped: model not in catalog"));
    assert(lines.includes("- c/four#high — skipped: unsupported variant #high"));
    assert(lines.includes("- e/five — eligible"));
    assert.match(text, /^Next prompt: e\/five \(recovers from a\/two\)$/m);
    assert.match(text, /Retries exclude the current model/);
    assert.doesNotMatch(text, /raw-secret/);
    assert.match(
        text,
        /^Timed cooldowns end on their own; billing\/account skips have no timer\. \/fallback reset clears timed cooldowns, billing\/account skips and the last failure; rule changes only drop skips no longer in the routed chain\.$/m,
    );
    assert.doesNotMatch(text, /sent/i);
});

test("explain keeps manual selections ahead of the chain and distinguishes manual retry backups", () => {
    const config = validate({ agents: { build: ["a/one#fast", "e/five"] } });
    const pinned = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("c/four#low"),
        defaultModel: parseRef("a/one#fast"),
        selection: { manual: parseRef("c/four#low") },
    });
    assert.match(pinned, /^Selection: manual session model \(takes precedence on the next prompt\)$/m);
    assert.match(pinned, /^Chain for fallback retries/m);
    assert.match(
        pinned,
        /^Next prompt: c\/four#low \(manual selection takes precedence on the next prompt; the rule chain is not used to choose it\)$/m,
    );
    assert.doesNotMatch(pinned, /automatic fallback route/);
    assert.match(pinned, /Retries exclude the current model/);

    const manualRoute = route({
        preferred: "c/four#low",
        target: "e/five",
        manual: true,
        attempted: ["c/four", "e/five"],
    });
    const backup = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("e/five"),
        selection: selection(manualRoute),
    });
    assert.match(backup, /^Selection: manual selection route \(currently on backup; preferred c\/four#low\)$/m);
    assert.match(backup, /^Next prompt: c\/four#low \(recovers from e\/five\)$/m);
    assert.doesNotMatch(backup, /manual session model/);
});

test("explain reports disabled rules truthfully with and without a stored route", () => {
    const config = validate({
        agents: { build: ["a/one#fast", "a/two"] },
        disabled: { agents: ["build"] },
    });
    const fresh = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("a/one#fast"),
        defaultModel: parseRef("a/one#fast"),
        selection: {},
    });
    assert.match(fresh, /^Rule: agent:build \(disabled\)$/m);
    assert.match(fresh, /^Rule disabled: no automatic backup chain or fallback retries\.$/m);
    assert(fresh.split("\n").includes("- a/one#fast — skipped: rule disabled"));
    assert(fresh.split("\n").includes("- a/two — skipped: rule disabled"));
    assert.match(fresh, /^Next prompt: a\/one#fast \(rule is disabled; selection stays\)$/m);

    const value = route({
        target: "a/two",
        attempted: ["a/two"],
    });
    const stored = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("a/two"),
        defaultModel: parseRef("a/one#fast"),
        selection: selection(value),
    });
    assert.match(stored, /^Rule: agent:build \(disabled\)$/m);
    assert.match(stored, /^Next prompt: a\/one#fast \(recovers from a\/two\)$/m);
    assert(stored.split("\n").includes("- a/one#fast — skipped: rule disabled"));
    assert(stored.split("\n").includes("- a/two — skipped: rule disabled"));
});

test("manual pins stay selected without catalog approval; a removed rule drops timed exclusions on recovery", () => {
    const config = validate({});
    for (const id of ["absent/model", "a/one#unknown"]) {
        const pin = parseRef(id);
        const text = explainText({ config, models, now, agent: "build", selected: pin, selection: { manual: pin } });
        assert.match(text, /Manual selection retained: (model not in catalog|unsupported variant)/);
        assert(text.includes(`Next prompt: ${id} `));
        assert.doesNotMatch(text, /skipped:/);
    }
    const value = route({ manual: true, failed: { "a/one": now + 30_000 } });
    const text = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef(value.target),
        selection: selection(value),
    });
    assert.match(text, /Next prompt: a\/one#fast /);
    assert.doesNotMatch(text, /skipped:|timed cooldown/);
});

test("explain resets retry exclusions on a new prompt while expired cooldowns stop skipping", () => {
    const config = validate({ agents: { build: ["a/one#fast", "a/two", "b/three"] } });
    const value = route({
        failed: { "a/one": now - 1_000, "a/two": now - 1_000 },
        target: "b/three",
        attempted: ["a/one", "b/three"],
    });
    const text = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("b/three"),
        defaultModel: parseRef("a/one#fast"),
        selection: selection(value),
    });
    const lines = text.split("\n");
    assert(lines.includes("- a/one#fast — eligible on a new prompt; excluded from retries"));
    assert(lines.includes("- a/two — eligible on a new prompt; excluded from retries"));
    assert.match(text, /^Next prompt: a\/one#fast \(recovers from b\/three\)$/m);
    assert.doesNotMatch(text, /timed cooldown/);
});

test("explain reports all-skipped billing and cooling states without inventing skips", () => {
    const config = validate({ agents: { build: ["a/one#fast", "a/two"] } });
    const value = route({
        failed: { "a/two": now + 5_000 },
        billing: { providers: ["a"], models: [] },
        attempted: ["a/one", "a/two"],
    });
    const text = explainText({
        config,
        models,
        now,
        agent: "build",
        selected: parseRef("a/two"),
        defaultModel: parseRef("a/one#fast"),
        selection: selection(value),
    });
    assert.match(
        text,
        /^Next prompt: blocked — All eligible models are cooling down or blocked by a billing or account issue\. Check provider access or wait for recovery, then run \/fallback reset\.$/m,
    );
    const noRule = explainText({
        config: validate({}),
        models,
        now,
        agent: "orphan",
        selected: parseRef("a/one#fast"),
        defaultModel: parseRef("a/one#fast"),
        selection: {},
    });
    assert.match(noRule, /^Rule: none \(no fallback rule matches this agent or source\)$/m);
    assert.match(noRule, /^Chain: none$/m);
    assert.match(noRule, /^Next prompt: a\/one#fast \(no matching rule; selection stays\)$/m);
    assert.doesNotMatch(noRule, /billing|cooldown/);
});

test("fallback command explains directly and lists explain and billing reset in its menu", async () => {
    const formsSeen: FormInput[] = [];
    const forms = {
        async list() {
            return [];
        },
        async create(form: FormInput) {
            formsSeen.push(form);
            return {
                id: form.id,
                sessionID: form.sessionID,
                title: form.title,
                fields: form.fields,
            };
        },
        async get() {
            throw new Error("Not implemented");
        },
        async reply() {},
        async cancel() {},
    } as unknown as Forms;
    const explained: string[] = [];
    let statusCalls = 0;
    const command = fallbackCommand(forms, {
        async explain(sessionID) {
            explained.push(sessionID);
        },
        async report() {
            throw new Error("Unexpected report");
        },
        async settings() {
            throw new Error("Unexpected settings");
        },
        async status(): Promise<Status> {
            statusCalls++;
            return {
                agent: "build",
                selected: "a/one",
                rule: "agent:build",
                chain: ["a/one", "a/two"],
                preferred: null,
                cooldowns: {},
                diagnostics: [],
            };
        },
        async reset() {
            throw new Error("Unexpected reset");
        },
    });
    await command.execute({ sessionID: "s", prompt: { text: "explain" } });
    assert.deepEqual(explained, ["s"]);
    assert.equal(formsSeen.length, 0);
    await command.execute({ sessionID: "s", prompt: { text: "" } });
    const form = formsSeen.at(-1);
    assert(form?.id);
    const field = form.fields[0] as { options?: { value: string; label?: string }[] };
    assert(field.options?.some((option) => option.value === "explain" && /Explain/.test(option.label ?? "")));
    assert(field.options?.some((option) => option.value === "reset" && /billing skips/.test(option.label ?? "")));
    command.settle("s", form.id, "explain");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(explained, ["s", "s"]);
    assert.equal(statusCalls, 1);
    await command.dispose();
});

function need<T>(value: T | null | undefined): T {
    assert(value);
    return value;
}

test("named command explains a real server route without storage writes or model switches", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const command = app.commands.find((entry) => entry.name === "fallback");
        assert(command, "Expected the fallback command");
        assert.match(command.description ?? "", /explain/);
        const source = need(await app.prompt("s", "general"));
        assert.equal(format(source.model), paths.general[0]);
        const billing = await app.failEvent(
            source,
            { retry: true, delay: 500 },
            { status: 402, type: "provider.unknown", code: "insufficient_quota", message: "raw-secret-explain" },
        );
        assert.deepEqual(billing.decision, { retry: true, delay: 0 });
        const backup = await app.request("s");
        assert.equal(format(backup.model), paths.general[1]);
        const cooled = await app.failEvent(
            backup,
            { retry: true, delay: 500 },
            { status: 429, type: "provider.rate-limit" },
        );
        assert.deepEqual(cooled.decision, { retry: true, delay: 0 });
        const third = await app.request("s");
        assert.equal(format(third.model), paths.general[2]);

        const beforeStatus = await app.rpc.status({ sessionID: "s" });
        const beforeStorage = JSON.stringify([...data.entries()]);
        app.before.switchModel = async () => {
            throw new Error("explain must not switch models");
        };
        await command.execute({ sessionID: "s", prompt: { text: "explain" } });
        assert.equal(app.messages.length, 1);
        const notice = app.messages[0];
        assert.equal(notice.sessionID, "s");
        assert.equal(notice.resume, false);
        assert.equal(notice.text, "Fallback routing explanation displayed. No action required.");
        const text = notice.description ?? "";
        assert.match(text, /^Fallback · Routing explanation$/m);
        assert.match(text, /^Agent: general$/m);
        assert.match(text, /^Selected: openai\/gpt-6\.2-sol$/m);
        assert.match(text, /^Rule: agent:general$/m);
        const lines = text.split("\n");
        assert(
            lines.some(
                (line) =>
                    line.startsWith(`- ${paths.general[0]} — skipped: billing/account skip`) &&
                    line.includes("excluded from retries"),
            ),
        );
        assert(
            lines.some(
                (line) =>
                    line.startsWith(`- ${paths.general[1]} — skipped: timed cooldown`) &&
                    line.includes("excluded from retries"),
            ),
        );
        assert(
            lines.some((line) => line === `- ${paths.general[2]} — eligible on a new prompt; excluded from retries`),
        );
        assert.match(text, /^Next prompt: openai\/gpt-6\.2-sol \(current selection is eligible\)$/m);
        assert.match(text, /^Rule source: plugin options$/m);
        assert.match(
            text,
            /^Timed cooldowns end on their own; billing\/account skips have no timer\. \/fallback reset clears timed cooldowns, billing\/account skips and the last failure; rule changes only drop skips no longer in the routed chain\.$/m,
        );
        assert.doesNotMatch(text, /raw-secret/);
        assert.doesNotMatch(text, /sent/i);
        assert.equal(JSON.stringify([...data.entries()]), beforeStorage);
        assert.deepEqual(await app.rpc.status({ sessionID: "s" }), beforeStatus);
        assert.equal(app.messages.length, 1);
    } finally {
        await app.close();
    }
});

test("explain rejects a manual pin that lands during the catalog lookup and the next prompt honors it", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const command = need(app.commands.find((entry) => entry.name === "fallback"));
        app.sessions.s = { agent: "general" };
        const beforeStorage = JSON.stringify([...data.entries()]);
        app.before.list = async () => {
            // Let the explanation capture its initial session snapshot first.
            await new Promise((resolve) => setImmediate(resolve));
            await app.pin("s", parseRef("openai/gpt-6.2-sol"));
        };
        await command.execute({ sessionID: "s", prompt: { text: "explain" } });
        assert.equal(app.messages.length, 1);
        const notice = app.messages[0];
        assert.match(notice.description ?? "", /routing is unavailable/);
        assert.doesNotMatch(notice.description ?? "", /Next prompt: opencode-go/);
        assert.doesNotMatch(notice.description ?? "", /raw-secret/);
        assert.equal(JSON.stringify([...data.entries()]), beforeStorage);
        const request = need(await app.prompt("s", "general"));
        assert.equal(format(request.model), "openai/gpt-6.2-sol");
    } finally {
        await app.close();
    }
});

test("explain reads newer server overrides without publishing transforms and sanitizes lookup errors", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const command = need(app.commands.find((entry) => entry.name === "fallback"));
        const explain = async () => {
            await command.execute({ sessionID: "s", prompt: { text: "explain" } });
            return app.messages.at(-1)?.description ?? "";
        };
        const source = need(await app.prompt("s", "general"));
        await app.fail(source);
        let reloads = 0;
        app.before.reload = async () => {
            reloads++;
        };
        data.set("config", { version: 2, agents: { general: { chain: [paths.general[2]], disabled: false } } });
        const notice = await explain();
        assert.match(notice, /Rule source: saved server override/);
        assert.match(notice, /Next prompt: openai\/gpt-6\.2-sol /);
        app.before.agent = () => {
            throw new Error("raw-secret-agent");
        };
        assert.match(await explain(), /routing is unavailable/);
        delete app.before.agent;
        app.before.list = async () => {
            throw new Error("raw-secret-catalog");
        };
        assert.match(await explain(), /routing is unavailable/);
        data.set("config", { version: 3 });
        assert.match(await explain(), /routing is unavailable/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret/);
        assert.equal(reloads, 0);
    } finally {
        await app.close();
    }
});

test("named command keeps a manual session pin ahead of routing on explain", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const command = app.commands.find((entry) => entry.name === "fallback");
        assert(command);
        app.sessions.s = { agent: "general", model: parseRef("openai/gpt-6.2-sol#low") };
        const beforeStorage = JSON.stringify([...data.entries()]);
        app.before.switchModel = async () => {
            throw new Error("explain must not switch models");
        };
        await command.execute({ sessionID: "s", prompt: { text: "explain" } });
        const text = app.messages.at(-1)?.description ?? "";
        assert.match(text, /^Selected: openai\/gpt-6\.2-sol#low$/m);
        assert.match(text, /^Selection: manual session model \(takes precedence on the next prompt\)$/m);
        assert.match(
            text,
            /^Next prompt: openai\/gpt-6\.2-sol#low \(manual selection takes precedence on the next prompt; the rule chain is not used to choose it\)$/m,
        );
        assert.match(text, /^Chain for fallback retries/m);
        assert.match(text, /openai\/gpt-6\.2-sol — eligible on a new prompt; excluded from retries/);
        assert.doesNotMatch(text, /Selection: automatic fallback route/);
        assert.equal(JSON.stringify([...data.entries()]), beforeStorage);
    } finally {
        await app.close();
    }
});
