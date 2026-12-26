// Isolated OpenCode V2, two local providers. No user config, account or model calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "fallback-"));
const config = join(root, "xdg", "opencode");
const password = randomUUID();
const calls = [];
const variants = [];
const tools = new Set();
const fail = new Map();
let failOnce;
let prompt;
let requestTool;
let toolResult;
let failSummary = false;
let retryAfter;
let budget;
let beforeBackup;
const policyEvents = [];
let filtered;
const stub = createServer(async (req, res) => {
    if (req.url === "/policy-event") {
        let data = "";
        for await (const chunk of req) data += chunk;
        policyEvents.push(JSON.parse(data));
        return res.end();
    }
    if (req.url === "/before-backup") {
        const edit = beforeBackup;
        beforeBackup = undefined;
        if (edit) await edit();
        return res.end();
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const model = body.model;
    if (failSummary && model === "first" && JSON.stringify(body.messages).includes(prompt)) {
        failSummary = false;
        res.writeHead(429, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Summary failed", type: "fixture" } }));
    }
    let toolCall;
    // Completing a child can also wake its parent. Count only the requested turn.
    if (body.tools?.length && JSON.stringify(body.messages).includes(prompt)) {
        calls.push(model);
        variants.push(req.headers["x-variant"]);
        for (const tool of body.tools) tools.add(tool.function?.name);
        const code = fail.get(model);
        if (code) {
            if (model === failOnce) {
                fail.delete(model);
                failOnce = undefined;
            }
            res.writeHead(code, {
                "content-type": "application/json",
                ...(retryAfter && { "retry-after": retryAfter }),
            });
            return res.end(
                JSON.stringify(
                    (model !== "second" && budget) || { error: { message: "Fixture provider error", type: "fixture" } },
                ),
            );
        }
        if (requestTool) {
            toolCall = {
                index: 0,
                id: requestTool.id,
                type: "function",
                function: { name: requestTool.name, arguments: JSON.stringify(requestTool.input) },
            };
            requestTool = undefined;
        }
        const reply = body.messages.findLast((m) => m.role === "tool" && m.tool_call_id?.startsWith("call_fallback_"));
        if (reply) toolResult = reply.content;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const filter = model === filtered && body.tools?.length && JSON.stringify(body.messages).includes(prompt);
    const answer = toolCall
        ? { tool_calls: [toolCall] }
        : { content: filter ? "raw-fixture cyber_policy" : `Answer: ${model}` };
    for (const [delta, finish_reason] of [
        [{ role: "assistant", ...answer }, null],
        [{}, filter ? "content_filter" : toolCall ? "tool_calls" : "stop"],
    ]) {
        const data = {
            id: "chatcmpl-demo",
            object: "chat.completion.chunk",
            model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
        };
        res.write("data: " + JSON.stringify(data) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
});

async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server.address().port;
}

let child;
let log = "";
try {
    const stubPort = await listen(stub);
    const probe = createServer();
    const port = await listen(probe);
    probe.close();
    await mkdir(config, { recursive: true });
    const standalone = join(root, "fallback");
    const source = process.env.PLUGIN_DIR || process.env.FALLBACK_PLUGIN_DIR || resolve(import.meta.dirname, "../..");
    await cp(source, standalone, { recursive: true });
    // Let a real RPC save finish after OpenCode resolves the backup but
    // before it builds that model's request. Only the fixture has this hook.
    const pausePlugin = join(root, "pause-backup");
    await mkdir(pausePlugin);
    await writeFile(
        join(pausePlugin, "package.json"),
        JSON.stringify({
            name: "pause-backup",
            type: "module",
            exports: { ".": "./server.ts" },
        }),
    );
    await writeFile(
        join(pausePlugin, "server.ts"),
        `
        import { Plugin } from "@opencode/plugin";
        export default Plugin.define({
            id: "pause-backup",
            async setup(ctx) {
                const observe = (kind,sessionID,error,finish) => fetch("http://127.0.0.1:${stubPort}/policy-event", {
                    method:"POST",body:JSON.stringify({kind,sessionID,type:error?.type,status:error?.status,finish})
                });
                await ctx.session.hook("retry", async event => {
                    if(event.error.type==="provider.content-filter") await observe("retry",event.sessionID,event.error);
                });
                void (async () => {
                    let replayed=false;
                    for await (const event of ctx.event.subscribe({types:["session.execution.failed","session.step.failed","session.inbox.enqueued"]})) {
                        const {sessionID,item,inboxID,error}=event.data;
                        if(error?.type==="provider.content-filter") await observe(event.type,sessionID,error,event.data.finish);
                        if(!replayed && item?.type==="synthetic" && item.payload.description?.includes("provider’s content policy")){
                            replayed=true;
                            await ctx.session.synthetic({sessionID,id:inboxID,...item.payload,resume:false});
                            await observe("replayed",sessionID);
                        }
                    }
                })();
                await ctx.session.hook("experimental.model.resolve", async event => {
                    if (event.kind === "primary" && event.model.id === "second") {
                        await fetch("http://127.0.0.1:${stubPort}/before-backup");
                    }
                });
            },
        });
    `,
    );
    const provider = (ids) => ({
        name: "Fixture",
        env: ["FIXTURE_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${stubPort}/v1` },
        models: Object.fromEntries(
            ids.map((id) => [
                id,
                {
                    name: id,
                    variants: [{ id: "fast", headers: { "x-variant": "fast" } }],
                },
            ]),
        ),
    });
    const options = { agents: { helper: ["fixture-a/manual"] }, reports: { days: 30 } };
    await writeFile(
        join(config, "opencode.json"),
        JSON.stringify({
            plugins: [{ package: standalone, options }, pausePlugin],
            model: "fixture-a/normal",
            agents: {
                helper: { mode: "subagent", description: "Test subagent" },
                reviewer: { mode: "subagent", description: "Test reviewer", model: "fixture-a/normal#fast" },
                analyst: { mode: "subagent", description: "Test analyst", model: "fixture-a/first" },
            },
            providers: {
                "fixture-a": provider(["normal", "first", "manual"]),
                "fixture-b": provider(["second", "third"]),
            },
        }),
    );
    async function api(path, body, method = body ? "POST" : "GET") {
        const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method,
            headers: {
                authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10000),
        });
        const result = JSON.parse((await response.text()) || "null");
        if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(result).slice(0, 400)}`);
        return result;
    }
    async function start() {
        child = spawn(
            process.env.OPENCODE_BIN || "opencode",
            ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
            {
                cwd: root,
                env: {
                    PATH: process.env.PATH,
                    HOME: root,
                    TMPDIR: root,
                    XDG_DATA_HOME: join(root, "data"),
                    XDG_CACHE_HOME: join(root, "cache"),
                    XDG_STATE_HOME: join(root, "state"),
                    XDG_CONFIG_HOME: join(root, "xdg"),
                    OPENCODE_PASSWORD: password,
                    FIXTURE_KEY: "local",
                },
            },
        );
        for (const stream of [child.stderr, child.stdout])
            stream.on("data", (chunk) => {
                log = (log + chunk).slice(-2000);
            });
        for (let i = 0; i < 80; i++) {
            if (child.exitCode !== null) throw new Error("OpenCode exited");
            if (await api("info").catch(() => null)) break;
            await wait(125);
        }
        await api("agent");
        for (let i = 0; i < 30; i++) {
            const plugins = await api("plugin");
            if (plugins.data.some((p) => p.id === "fallback")) return plugins;
            await wait(100);
        }
        throw new Error("No plugins loaded.");
    }
    const rpc = async (method, input = {}) => (await api(`rpc/fallback/${method}`, { input })).output;
    const plugins = await start();
    console.log("Fallback fixture: OpenCode", (await api("info")).version);
    const plugin = plugins.data.find((item) => item.id === "fallback");
    assert.equal(plugin?.state.status, "active", JSON.stringify(plugins).slice(-600));
    assert.equal(plugins.data.find((p) => p.id === "pause-backup")?.state.status, "active");
    for (const part of ["server", "rpc", "gui", "tui"]) assert.equal(plugin.features[part], true, part);
    assert.equal((await api("agent")).data.find((a) => a.id === "helper").model?.id, "manual");
    const read = await rpc("read");
    assert(!read.error, read.error);
    assert.deepEqual(read.config.agents, options.agents);
    assert.equal(read.sources["agents:helper"], "options");
    assert(read.agents.includes("build"));
    assert(read.agents.includes("helper"));
    assert.equal(read.agentModels.reviewer, "fixture-a/normal#fast");
    assert.equal(read.agentModels.plan, "fixture-a/normal");
    assert(read.hiddenAgents.includes("title"));
    assert(read.models.some((m) => m.id === "first"));
    const rules = {
        agents: {
            build: ["fixture-a/first", "fixture-b/second#fast", "fixture-b/third"],
            helper: ["fixture-a/manual#fast", "fixture-b/third"],
        },
        providers: { "fixture-a": ["fixture-a/normal", "fixture-b/third"], "fixture-b": ["fixture-a/manual"] },
        cooldownSeconds: 2,
    };
    const saved = await rpc("save", { revision: read.revision, config: rules });
    assert.deepEqual(saved.config, rules, saved.error);
    assert.equal(saved.sources["agents:helper"], "ui");
    assert.match((await rpc("save", { revision: read.revision, config: rules })).error, /Reload/);
    child.kill();
    await once(child, "exit");
    await start();
    const restored = await rpc("read");
    assert.deepEqual(restored.config, rules);
    assert.equal(restored.revision, saved.revision);
    await assert.rejects(readFile(join(config, "fallback.json")), { code: "ENOENT" });
    assert.equal((await api("agent")).data.find((a) => a.id === "build").model.id, "first");
    const stream = await fetch(`http://127.0.0.1:${port}/api/event`, {
        headers: { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") },
        signal: AbortSignal.timeout(30000),
    });
    assert.equal(stream.status, 200);
    const events = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    const notices = [];
    const blocked = [];
    async function recordNotices() {
        let buffer = "";
        while (true) {
            const chunk = await events.read();
            if (chunk.done) return;
            const lines = (buffer + chunk.value).split("\n");
            buffer = lines.pop();
            for (const line of lines) {
                if (!line.startsWith("data:") || !line.includes("rpc.fallback.")) continue;
                const event = JSON.parse(line.slice(5));
                if (event.type === "rpc.fallback.switched") notices.push(event.data);
                if (event.type === "rpc.fallback.blocked") blocked.push(event.data);
            }
        }
    }
    const recording = recordNotices();
    // On an earlier assertion failure the server closes this stream during cleanup.
    // Keep the original assertion visible; the normal path awaits recording below.
    void recording.catch(() => {});
    const create = async (agent, id, parentID) =>
        (
            await api("session", {
                title: "Test",
                agent,
                parentID,
                ...(id ? { model: { providerID: "fixture-a", id } } : {}),
            })
        ).data.id;
    const fallbackCommands = (await api("command")).data.filter((entry) => entry.name === "fallback");
    assert.equal(fallbackCommands.length, 1);
    assert.match(fallbackCommands[0].description ?? "", /explain/);
    const mobile = await create("plan");
    const command = (text) => api(`session/${mobile}/command`, { name: "fallback", text });
    const forms = `session/${mobile}/form`;
    async function reply(choice, title) {
        for (let i = 0; i < 50; i++) {
            const [form] = (await api(forms)).data;
            if (!form) {
                await wait(20);
                continue;
            }
            assert.match(form.title, title);
            const field = form.fields[0];
            if (choice == null) await api(`${forms}/${form.id}`, undefined, "DELETE");
            else {
                if (field.options)
                    for (const value of [choice].flat()) {
                        assert(
                            field.options.some((option) => option.value === value),
                            `${form.title}: ${value}`,
                        );
                    }
                await api(`${forms}/${form.id}/reply`, { answer: { choice } });
            }
            return field;
        }
        throw new Error(`Missing session form: ${title}`);
    }
    async function afterSave(name) {
        for (let i = 0; i < 50; i++) {
            const { config } = await rpc("read");
            if (config.agents[name]) return config;
            await wait(20);
        }
        throw new Error(`Missing saved rule: ${name}`);
    }
    await command("");
    const overview = await reply("init", /Fallback/);
    assert.match(overview.description, /provider:fixture-a/);
    await reply("agents:plan", /Customize/);
    await reply("fixture-b/third", /Add backup/);
    await reply("default", /Variant/);
    const review = await reply("save", /Save/);
    assert.match(review.description, /normal → fixture-b\/third/);
    assert.match(review.description, /overrides fixture-a/);
    assert.deepEqual((await afterSave("plan")).agents.plan, ["fixture-a/normal", "fixture-b/third"]);
    await command("edit plan");
    await reply("toggle", /Chain/);
    await reply("done", /disabled/);
    await reply(null, /Save/);
    assert.equal((await rpc("read")).config.disabled, undefined);
    const reportId = await create("plan");
    const reportSession = `session/${reportId}`;
    await api(`${reportSession}/command`, { name: "fallback", text: "show" });
    assert.deepEqual((await api(`${reportSession}/form`)).data, []);
    const [notice] = (await api(`${reportSession}/inbox`)).data;
    assert.equal(notice.type, "synthetic");
    assert.match(notice.payload.description, /plan: fixture-a\/normal → fixture-b\/third/);
    assert.match(notice.payload.description, /helper: fixture-a\/manual#fast → fixture-b\/third/);
    assert.match(notice.payload.description, /Provider defaults\nfixture-a: fixture-a\/normal/);
    assert.match(notice.payload.description, /Minimum cooldown: 2s/);
    assert.doesNotMatch(notice.payload.text, /fixture-/);
    // The host can refresh its unrelated public catalog between reads.
    const fixtureSettings = async () => {
        const { models, ...settings } = await rpc("read");
        return { ...settings, models: models.filter((model) => model.providerID.startsWith("fixture-")) };
    };
    const beforeExplainConfig = await fixtureSettings();
    const beforeExplainStatus = await rpc("status", { sessionID: reportId });
    await api(`${reportSession}/command`, { name: "fallback", text: "explain" });
    assert.deepEqual((await api(`${reportSession}/form`)).data, []);
    const explainNotice = (await api(`${reportSession}/inbox`)).data.find(
        (item) => item.type === "synthetic" && item.payload.description?.startsWith("Fallback · Routing explanation"),
    );
    assert(explainNotice, "Expected a routing explanation notice");
    assert.equal(explainNotice.payload.text, "Fallback routing explanation displayed. No action required.");
    assert.match(explainNotice.payload.description, /Rule: agent:plan\nRule source: saved server override/);
    assert.match(
        explainNotice.payload.description,
        /Chain \(in order\):\n- fixture-a\/normal — eligible on a new prompt; excluded from retries\n- fixture-b\/third — eligible/,
    );
    assert.match(explainNotice.payload.description, /Next prompt: fixture-a\/normal \(current selection is eligible\)/);
    assert.doesNotMatch(explainNotice.payload.description, /raw-fixture|Insufficient credits/);
    assert.deepEqual(await fixtureSettings(), beforeExplainConfig);
    assert.deepEqual(await rpc("status", { sessionID: reportId }), beforeExplainStatus);
    assert.deepEqual((await api(`${reportSession}/message`)).data, []);
    await command("reset");
    assert.match((await reply("done", /Fallback/)).description, /Restored/);
    await command("");
    await reply("reset", /Fallback/);
    assert.match((await reply("done", /Fallback/)).description, /Restored/);
    const baseConfig = { ...rules, providers: {} };
    async function restoreBase() {
        assert.deepEqual(
            (await rpc("save", { revision: (await rpc("read")).revision, config: baseConfig })).config,
            baseConfig,
        );
    }
    await restoreBase();
    await command("init");
    const selected = ["agents:plan", "agents:reviewer"];
    const choices = await reply(selected, /agents configured/);
    assert.equal(choices.type, "multiselect");
    assert.match(choices.description, /Agent rules: build, helper/);
    assert.equal(choices.options[0].value, "agents:plan");
    assert(!choices.options.some((o) => ["agents:build", "agents:helper", "agents:title"].includes(o.value)));
    const batch = await reply("save", /Save/);
    assert.match(batch.description, /Agent: plan\nfixture-a\/normal → fixture-b\/second#fast/);
    assert.match(batch.description, /Agent: reviewer\nfixture-a\/normal#fast → fixture-b\/second#fast/);
    assert.deepEqual(await afterSave("reviewer"), {
        ...baseConfig,
        agents: {
            ...baseConfig.agents,
            plan: ["fixture-a/normal", "fixture-b/second#fast"],
            reviewer: ["fixture-a/normal#fast", "fixture-b/second#fast"],
        },
    });
    await command("edit analyst");
    const picker = await reply("copy:build", /Add backup/);
    assert(!picker.options.some((item) => item.value === "fixture-a/first"));
    await reply("save", /Save/);
    assert.deepEqual((await afterSave("analyst")).agents.analyst, rules.agents.build);
    await restoreBase();
    await command("edit");
    await reply("apply", /Edit Fallback/);
    await reply("helper", /Copy backups/);
    await reply(selected, /Apply backups/);
    await reply("save", /Save/);
    assert.deepEqual((await afterSave("reviewer")).agents.reviewer, ["fixture-a/normal#fast", "fixture-b/third"]);
    await restoreBase();
    await command("init");
    await reply(selected, /agents configured/);
    await reply("cancel", /Save/);
    assert.deepEqual((await rpc("read")).config, baseConfig);
    await command("init");
    await reply(["agents:plan", "custom"], /agents configured/);
    await reply(["custom"], /agents configured/);
    await reply("agents:reviewer", /Customize/);
    await reply(null, /Add backup/);
    await command("edit nonexistent");
    assert.match((await reply("done", /Fallback/)).description, /Unknown agent/);
    assert.deepEqual((await api(forms)).data, []);
    assert.deepEqual((await api(`session/${mobile}/message`)).data, []);
    assert.deepEqual((await api(`${reportSession}/message`)).data, []);
    assert.deepEqual((await rpc("save", { revision: (await rpc("read")).revision, config: rules })).config, rules);
    async function ask(id, expected, success = true) {
        calls.length = 0;
        variants.length = 0;
        const before = (await api(`session/${id}/message?limit=1&order=desc`)).data[0]?.id;
        prompt = randomUUID();
        await api(`session/${id}/prompt`, { text: `Which model? ${prompt}` });
        for (let i = 0; i < 220; i++) {
            const latest = (await api(`session/${id}/message?limit=1&order=desc`)).data[0];
            if (latest?.type === "idle" && latest.id !== before) {
                assert.deepEqual(calls, expected);
                assert.equal(latest.outcome === "succeeded", success, latest.outcome);
                return;
            }
            await wait(100);
        }
        throw new Error("No successful idle marker. Calls: " + calls.join(", "));
    }
    async function syntheticItems(id) {
        const inbox = (await api(`session/${id}/inbox`)).data;
        const delivered = (await api(`session/${id}/message`)).data;
        return [
            ...new Map(
                [...inbox, ...delivered]
                    .filter((item) => item.type === "synthetic")
                    .map((item) => [item.id, { id: item.id, payload: item.payload ?? item }]),
            ).values(),
        ];
    }
    async function waitSynthetic(id, predicate, count = 1) {
        for (let i = 0; i < 80; i++) {
            const matching = (await syntheticItems(id)).filter(({ payload }) => predicate(payload));
            if (matching.length >= count) {
                assert.equal(matching.length, count);
                return matching.map(({ id, payload }) => ({ id, ...payload }));
            }
            await wait(25);
        }
        throw new Error(`Missing synthetic notice on ${id}`);
    }
    fail.set("first", 429);
    fail.set("second", 503);
    const id = await create();
    assert.equal((await rpc("status", { sessionID: id })).agent, "build");
    await ask(id, ["first", "second", "third"]);
    assert.equal(variants[1], "fast");
    const [successNotice] = await waitSynthetic(id, ({ description }) =>
        description?.startsWith("Automatic fallback succeeded for build:"),
    );
    assert.match(successNotice.description, /fixture-b\/second#fast → fixture-b\/third · HTTP 503/);
    assert.equal(successNotice.text, "Automatic fallback succeeded. No action required.");
    assert(!JSON.stringify(successNotice).includes("Fixture provider error"));
    assert(tools.has("fallback_status"), `Server status tool missing: ${[...tools].join(", ")}`);
    assert(tools.has("fallback_settings"));
    assert(tools.has("fallback_configure"));
    const status = await rpc("status", { sessionID: id });
    assert.equal(status.selected, "fixture-b/third");
    assert.equal(status.preferred, "fixture-a/first");
    assert.equal(status.lastFailure.model, "fixture-b/second#fast");
    assert.equal(status.lastFailure.reason, "HTTP 503");
    assert(status.lastFailure.at > 0);
    assert(!JSON.stringify(status).includes("Fixture provider error"));
    assert.equal(Object.keys(status.cooldowns).length, 2);
    fail.clear();
    await ask(id, ["third"]);
    await api(`session/${id}/agent`, { agent: "plan" });
    assert.equal((await rpc("status", { sessionID: id })).lastFailure, undefined);
    await ask(id, ["normal"]);
    await api(`session/${id}/agent`, { agent: "build" });
    await ask(id, ["third"]);
    await wait(2100);
    await ask(id, ["first"]);
    assert.deepEqual((await rpc("status", { sessionID: id })).lastFailure, status.lastFailure);
    assert.deepEqual(
        notices.map(({ sessionID, from, to, reason }) => [sessionID, from, to, reason]),
        [
            [id, "fixture-a/first", "fixture-b/second#fast", "HTTP 429"],
            [id, "fixture-b/second#fast", "fixture-b/third", "HTTP 503"],
            [id, "fixture-b/third", "fixture-a/first", "Cooldown ended"],
        ],
    );
    const before = (await api(`session/${id}/message?limit=1&order=desc`)).data[0].id;
    failSummary = true;
    await api(`session/${id}/compact`, {});
    for (let i = 0; i < 50; i++) {
        const latest = (await api(`session/${id}/message?limit=1&order=desc`)).data[0];
        if (latest?.type === "idle" && latest.id !== before) break;
        await wait(100);
    }
    assert.equal(failSummary, false);
    assert.equal((await rpc("status", { sessionID: id })).selected, "fixture-a/first");
    fail.set("first", 429);
    await ask(id, ["first", "second"]);
    fail.clear();
    await api(`session/${id}/model`, { model: { providerID: "fixture-a", id: "manual" } });
    fail.set("manual", 429);
    await ask(id, ["manual", "first"]);
    assert.equal((await rpc("reset", { sessionID: id })).selected, "fixture-a/manual");
    await ask(await create("plan", "manual"), ["manual", "normal"]);
    const childID = await create("helper", undefined, id);
    assert.equal((await rpc("status", { sessionID: childID })).selected, "fixture-a/manual#fast");
    await ask(childID, ["manual", "third"]);
    assert.equal(variants[0], "fast");
    fail.set("manual", 401);
    await ask(await create("build", "manual"), ["manual"], false);
    fail.clear();
    await api(`session/${id}/model`, { model: { providerID: "fixture-a", id: "normal" } });
    await ask(id, ["normal"]);
    assert.equal((await rpc("status", { sessionID: id })).preferred, null);
    const cross = { ...rules, providers: { ...rules.providers, "fixture-a": ["fixture-b/second", "fixture-b/third"] } };
    assert.deepEqual((await rpc("save", { revision: (await rpc("read")).revision, config: cross })).config, cross);
    fail.set("second", 429);
    await ask(await create("plan"), ["second", "third"]);
    requestTool = { id: "call_fallback_status", name: "fallback_status", input: {} };
    await ask(await create("build"), ["first", "first"]);
    assert.match(toolResult, /agent:build/);
    assert.match(toolResult, /fixture-b\/second#fast/);
    fail.clear();
    const independent = await create("build");
    retryAfter = "90";
    fail.set("first", 429);
    await ask(independent, ["first", "second"]);
    const cooldown = (await rpc("status", { sessionID: independent })).cooldowns["fixture-a/first"];
    assert(cooldown > Date.now() + 85000 && cooldown <= Date.now() + 90000);
    fail.clear();
    retryAfter = undefined;
    await api(`session/${independent}/agent`, { agent: "plan" });
    await api(`session/${independent}/model`, { model: { providerID: "fixture-a", id: "manual" } });
    await ask(independent, ["manual"]);
    await api(`session/${independent}/agent`, { agent: "build" });
    await ask(independent, ["second"]);
    assert.equal((await rpc("status", { sessionID: independent })).cooldowns["fixture-a/first"], cooldown);
    const update = async (build) => {
        const config = { ...rules, agents: { ...rules.agents, build } };
        const result = await rpc("save", { revision: (await rpc("read")).revision, config });
        assert.deepEqual(result.config, config, result.error);
    };
    await update(["fixture-a/first", "fixture-b/third"]);
    await ask(independent, ["third"]);
    await update(["fixture-a/first"]);
    await assert.rejects(ask(independent, []), /prompt: 500.*UnknownError/);
    assert.deepEqual(calls, []);
    const reset = await rpc("reset", { sessionID: independent });
    assert.deepEqual(reset.cooldowns, {});
    assert.equal(reset.lastFailure, undefined);
    assert.equal(reset.selected, "fixture-a/first");
    await ask(independent, ["first"]);
    assert.equal(blocked[0].sessionID, independent);
    assert.match(blocked[0].reason, /cooling down/);
    await events.cancel();
    await recording;
    await api(`session/${independent}/agent`, { agent: "plan" });
    await ask(independent, ["manual"]);
    await update(rules.agents.build);
    const exhausted = await create("build");
    for (const name of ["first", "second", "third"]) fail.set(name, 429);
    await ask(exhausted, ["first", "second", "third"], false);
    assert.equal(Object.keys((await rpc("status", { sessionID: exhausted })).cooldowns).length, 3);
    await update(["fixture-a/first", "fixture-a/normal", "fixture-b/second"]);
    fail.clear();
    fail.set("first", 429);
    budget = {
        type: "error",
        error: { type: "BudgetLimitError", message: "Workspace budget exceeded" },
        metadata: { coverage: "all", resetsAt: new Date(Date.now() + 120000).toISOString() },
    };
    const limited = await create("build");
    await ask(limited, ["first", "second"]);
    const limits = (await rpc("status", { sessionID: limited })).cooldowns;
    assert.equal(limits["fixture-a/normal"], Date.parse(budget.metadata.resetsAt));
    assert.equal(limits["fixture-a/first"], limits["fixture-a/normal"]);
    assert.equal((await rpc("status", { sessionID: limited })).lastFailure.reason, "Workspace usage limit");
    budget = undefined;
    fail.clear();
    const pause = async (agents, providers) => {
        const config = { ...rules, ...(agents.length || providers.length ? { disabled: { agents, providers } } : {}) };
        const result = await rpc("save", { revision: (await rpc("read")).revision, config });
        assert.deepEqual(result.config, config, result.error);
    };
    await pause(["build"], []);
    const paused = await rpc("status", { sessionID: limited });
    assert.equal(paused.disabled, true);
    assert.equal(paused.rule, "agent:build");
    assert.deepEqual(paused.chain, rules.agents.build);
    await ask(limited, ["normal"]);
    fail.set("normal", 402);
    budget = { error: { type: "billing_account_exhausted", message: "No credits" } };
    await ask(limited, ["normal"], false);
    const providerSession = await create("plan");
    await ask(providerSession, ["normal", "third"]);
    await pause([], ["fixture-a"]);
    await assert.rejects(ask(providerSession, [], false), /\/prompt: 500/);
    assert.equal((await rpc("status", { sessionID: providerSession })).disabled, true);
    await ask(limited, ["first"]);
    budget = undefined;
    fail.clear();
    await pause([], []);
    fail.set("manual", 429);
    const pinned = await create("build", "manual");
    await ask(pinned, ["manual", "first"]);
    fail.clear();
    await pause(["build"], []);
    await ask(pinned, ["manual"]);
    for (const edit of [
        () => update(["fixture-a/first", "fixture-b/third"]),
        () => update(["fixture-a/first", "fixture-b/second"]),
        () => pause(["build"], []),
    ]) {
        await update(rules.agents.build);
        fail.set("first", 429);
        beforeBackup = edit;
        await ask(await create("build"), ["first"], false);
        assert.equal(beforeBackup, undefined, "backup was never resolved");
        fail.clear();
    }
    await update(["fixture-a/first#missing", "fixture-b/absent", "fixture-b/third"]);
    const issues = (await rpc("status", { sessionID: limited })).diagnostics;
    assert.deepEqual(issues, ["Unsupported variant: fixture-a/first#missing", "Unavailable model: fixture-b/absent"]);
    await ask(limited, ["third"]);
    await restoreBase();
    let toolIndex = 0;
    async function runTool(name, input, review) {
        requestTool = { id: `call_fallback_${++toolIndex}`, name, input };
        toolResult = undefined;
        await Promise.all([ask(mobile, ["normal", "normal"]), review?.()]);
        return JSON.parse(toolResult);
    }
    const inventory = await runTool("fallback_settings", {});
    assert.deepEqual(inventory.config, baseConfig);
    assert(inventory.suggestions.some(({ name }) => name === "reviewer"));
    assert(inventory.models.some(({ id }) => id === "second"));
    const firstPage = await runTool("fallback_settings", {
        catalog: { kind: "models", query: "FIXTURE-B/", limit: 1 },
        includeSuggestions: false,
    });
    assert.equal(firstPage.catalog.nextOffset, 1);
    assert.equal(firstPage.suggestions, undefined);
    const secondPage = await runTool("fallback_settings", {
        catalog: { query: "fixture-b/", offset: firstPage.catalog.nextOffset, limit: 1 },
        includeSuggestions: false,
    });
    assert.deepEqual(
        [...firstPage.models, ...secondPage.models],
        inventory.models.filter((m) => m.providerID === "fixture-b"),
    );
    assert.equal(secondPage.catalog.hasMore, false);
    const proposals = {
        changes: [
            { scope: "patterns", action: "set", name: "fixture-a/*", models: ["fixture-b/*"] },
            { scope: "agents", action: "disable", name: "helper" },
        ],
        cooldownSeconds: 137,
    };
    const decide = (choice) => async () => {
        const field = await reply(choice, /Save Fallback changes proposed by the agent/);
        for (const ref of ["fixture-b/second", "fixture-b/third", "helper", "fixture-a/*", "137", "charge"]) {
            assert(field.description.includes(ref), field.description);
        }
    };
    const invalid = await runTool("fallback_configure", {
        changes: [{ scope: "agents", action: "set", name: "plan", models: ["fixture-a/unknown"] }],
    });
    assert(invalid.error);
    assert.deepEqual((await api(forms)).data, []);
    for (const choice of ["cancel", null]) {
        const rejected = await runTool("fallback_configure", proposals, decide(choice));
        assert.deepEqual(rejected, { saved: false, cancelled: true });
        assert.deepEqual((await rpc("read")).config, baseConfig);
    }
    const concurrent = { ...baseConfig, cooldownSeconds: 77 };
    const stale = await runTool("fallback_configure", proposals, async () => {
        for (let i = 0; i < 50 && !(await api(forms)).data.length; i++) await wait(20);
        assert.equal((await api(forms)).data.length, 1);
        assert.deepEqual((await rpc("read")).config, baseConfig);
        await rpc("save", { revision: inventory.revision, config: concurrent });
        await decide("save")();
    });
    assert.match(stale.error, /Reload/);
    assert.deepEqual((await rpc("read")).config, concurrent);
    const accepted = await runTool("fallback_configure", proposals, decide("save"));
    assert.equal(accepted.saved, true);
    assert.deepEqual(accepted.config, {
        ...baseConfig,
        cooldownSeconds: 137,
        patterns: { "fixture-a/*": ["fixture-b/second", "fixture-b/third"] },
        disabled: { agents: ["helper"], providers: [] },
    });
    assert.deepEqual((await rpc("read")).config, accepted.config);
    assert.deepEqual((await api(forms)).data, []);
    await restoreBase();
    const compact = await runTool("fallback_configure", { ...proposals, compact: true }, decide("save"));
    const stored = await rpc("read");
    assert.deepEqual(stored.config, accepted.config);
    assert.deepEqual(compact, {
        saved: true,
        revision: stored.revision,
        applied: ["patterns:fixture-a/*", "agents:helper"],
        cooldownSeconds: 137,
    });
    await restoreBase();
    await command("edit");
    await reply("pattern", /Edit Fallback/);
    await reply("fixture-a/*", /Source model/);
    await reply("glob", /Backups for fixture-a/);
    await reply("fixture-b/*", /Match backups/);
    await reply(["fixture-b/second", "fixture-b/third"], /Snapshot/);
    await reply("done", /Backups for/);
    const preview = await reply("save", /Save/);
    assert.match(preview.description, /Dynamic source: fixture-a\/\*/);
    assert.match(preview.description, /fixture-b\/second → fixture-b\/third/);
    const snapshots = { "fixture-a/*": ["fixture-b/second", "fixture-b/third"] };
    for (let i = 0; i < 50 && !(await rpc("read")).config.patterns; i++) await wait(20);
    assert.deepEqual((await rpc("read")).config.patterns, snapshots);
    await command("edit fixture-a/*");
    await reply("toggle", /Backups for/);
    await reply("done", /disabled/);
    await reply("cancel", /Save/);
    const globConfig = {
        ...baseConfig,
        cooldownSeconds: 30,
        patterns: { ...snapshots, "fixture-b/*": ["fixture-a/manual"] },
    };
    assert.deepEqual(
        (await rpc("save", { revision: (await rpc("read")).revision, config: globConfig })).config,
        globConfig,
    );
    const original = await create("reviewer");
    fail.set("normal", 429);
    fail.set("second", 429);
    await ask(original, ["normal", "second", "third"]);
    assert.equal(variants[0], "fast");
    const routed = await rpc("status", { sessionID: original });
    assert.equal(routed.rule, "pattern:fixture-a/*");
    assert.equal(routed.preferred, "fixture-a/normal#fast");
    assert.deepEqual(routed.chain, ["fixture-a/normal#fast", ...snapshots["fixture-a/*"]]);
    fail.clear();
    await ask(original, ["third"]);
    assert.equal((await rpc("reset", { sessionID: original })).selected, "fixture-a/normal#fast");
    await ask(original, ["normal"]);
    const manualPattern = await create("plan", "manual");
    fail.set("manual", 429);
    await ask(manualPattern, ["manual", "second"]);
    assert.equal((await rpc("status", { sessionID: manualPattern })).preferred, "fixture-a/manual");
    const disabledPattern = { ...globConfig, disabled: { agents: [], providers: [], patterns: ["fixture-a/*"] } };
    assert.deepEqual(
        (await rpc("save", { revision: (await rpc("read")).revision, config: disabledPattern })).config,
        disabledPattern,
    );
    // Disabling the pattern restores the manual pin and leaves native 429
    // retries intact. Let the second request succeed on that same pin.
    failOnce = "manual";
    await ask(manualPattern, ["manual", "manual"]);
    assert.equal((await rpc("status", { sessionID: manualPattern })).disabled, true);
    fail.clear();
    assert.deepEqual(
        (await rpc("save", { revision: (await rpc("read")).revision, config: globConfig })).config,
        globConfig,
    );
    // Both catalogs gain a model. Only the source should join automatically.
    child.kill();
    await once(child, "exit");
    const file = join(config, "opencode.json");
    const refreshed = JSON.parse(await readFile(file, "utf8"));
    refreshed.providers["fixture-a"] = provider(["normal", "first", "manual", "new-source"]);
    refreshed.providers["fixture-b"] = provider(["second", "third", "new-backup"]);
    await writeFile(file, JSON.stringify(refreshed));
    await start();
    const fresh = await create("plan", "new-source");
    const catalog = await rpc("read");
    assert(catalog.models.some((m) => m.id === "new-backup"));
    assert.deepEqual(catalog.config.patterns, globConfig.patterns);
    assert.deepEqual((await rpc("status", { sessionID: fresh })).chain, [
        "fixture-a/new-source",
        "fixture-b/second",
        "fixture-b/third",
    ]);
    for (const name of ["new-source", "second", "third"]) fail.set(name, 429);
    await ask(fresh, ["new-source", "second", "third"], false);
    // Usage reporting: default-on history, real multi-hop recovery, child sessions,
    // RPC, tool and local command form. Clear the isolated history at the end.
    await restoreBase();
    fail.clear();
    async function report(query, check) {
        let latest;
        for (let i = 0; i < 80; i++) {
            latest = await rpc("report", query);
            if (check(latest)) return latest;
            await wait(25);
        }
        throw new Error("Unexpected report: " + JSON.stringify(latest));
    }
    // No Reports UI, report RPC or report settings were used before this turn.
    const automatic = await report({ sessionID: fresh }, (value) => value.failed === 1);
    assert.equal(automatic.enabled, true);
    assert.equal(automatic.scope, "session");
    assert.equal(automatic.days, 30);
    assert.equal(automatic.executions, 1);
    assert.equal(automatic.steps, 3);
    const tracked = await create("build");
    const tracking = await rpc("reportChange", { sessionID: tracked, clear: true });
    const beforeTracking = await rpc("report", { sessionID: tracked, scope: "session", range: "7d" });
    assert.equal(beforeTracking.scope, "session");
    assert.equal(beforeTracking.enabled, true);
    assert.equal(beforeTracking.since, tracking.since);
    assert.equal(beforeTracking.steps, 0);
    assert.equal(beforeTracking.executions, 0);
    assert.equal(beforeTracking.gaps, 0);
    assert.deepEqual(beforeTracking.models, []);
    assert.deepEqual(beforeTracking.agents, []);
    assert.deepEqual(beforeTracking.fallbacks, []);
    assert(beforeTracking.to > Date.now() - 2000 && beforeTracking.to <= Date.now() + 2000);
    assert(beforeTracking.from < beforeTracking.to);
    assert.equal(tracking.scope, "session");
    assert.equal(tracking.enabled, true);
    assert.equal(tracking.days, 30);
    assert.equal(typeof tracking.since, "number");
    assert(tracking.since > 0 && tracking.since <= Date.now());
    assert.equal(tracking.executions, 0);
    fail.set("first", 429);
    fail.set("second", 503);
    await ask(tracked, ["first", "second", "third"]);
    fail.clear();
    const multi = await report(
        { sessionID: tracked, scope: "session", range: "7d" },
        (value) => value.executions === 1 && value.recovered === 1 && value.steps === 3,
    );
    assert.equal(multi.enabled, true);
    assert.equal(multi.days, 30);
    assert.equal(multi.executions, 1);
    assert.equal(multi.affected, 1);
    assert.equal(multi.hops, 2);
    assert.equal(multi.recovered, 1);
    assert.equal(multi.failed, 0);
    assert.equal(multi.interrupted, 0);
    assert.equal(multi.unknown, 0);
    assert.equal(multi.nativeRetries, 0);
    assert.equal(multi.manual, 0);
    assert.equal(multi.cooldown, 0);
    assert.equal(multi.exhausted, 0);
    assert.equal(multi.gaps, 0);
    assert.equal(multi.steps, 3);
    assert.equal(multi.tokenSamples, 0);
    assert.equal(multi.costSamples, 0);
    assert.equal(multi.tokens, null);
    assert.equal(multi.cost, null);
    assert(
        Number.isFinite(multi.recoveryMs) && multi.recoveryMs >= 0 && multi.recoveryMs < 10000,
        String(multi.recoveryMs),
    );
    assert.deepEqual(
        multi.models.map(({ model, selected, steps }) => ({ model, selected, steps })),
        [
            { model: "fixture-a/first", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/second#fast", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-a/first", steps: 1 },
        ],
    );
    assert.deepEqual(
        multi.agents.map(({ agent, child, steps }) => ({ agent, child, steps })),
        [{ agent: "build", child: false, steps: 3 }],
    );
    assert.deepEqual(multi.fallbacks, [
        { agent: "build", from: "fixture-a/first", to: "fixture-b/second#fast", reason: "HTTP 429", count: 1 },
        { agent: "build", from: "fixture-b/second#fast", to: "fixture-b/third", reason: "HTTP 503", count: 1 },
    ]);
    // Like /fallback show, report needs no answer and sends no totals to the model.
    const inbox = (await api(`session/${tracked}/inbox`)).data.length;
    const messages = (await api(`session/${tracked}/message`)).data.length;
    await api(`session/${tracked}/command`, { name: "fallback", text: "report 7d" });
    const noticesAfter = (await api(`session/${tracked}/inbox`)).data;
    assert.equal(noticesAfter.length, inbox + 1);
    const summary = noticesAfter.at(-1);
    assert.equal(summary.type, "synthetic");
    assert.equal(summary.payload.text, "Fallback report displayed. No action required.");
    const reportDescription = summary.payload.description;
    for (const line of [
        "Fallback report · session",
        "Steps: 3",
        "Executions: 1",
        "Affected executions: 1",
        "Fallback hops: 2",
        "Recovered: 1",
        "Tracking: enabled",
    ]) {
        assert(reportDescription.includes(line), `Missing "${line}" in report:\n${reportDescription}`);
    }
    assert.doesNotMatch(reportDescription, /fixture-[ab]\//);
    assert.deepEqual((await api(`session/${tracked}/form`)).data, []);
    assert.equal((await api(`session/${tracked}/message`)).data.length, messages);
    // A child subagent session is attributed separately and feeds project totals.
    fail.set("manual", 429);
    const reportChild = await create("helper", undefined, tracked);
    await ask(reportChild, ["manual", "third"]);
    fail.clear();
    const childReport = await report(
        { sessionID: reportChild, scope: "session", range: "7d" },
        (value) => value.executions === 1 && value.recovered === 1 && value.steps === 2,
    );
    assert.equal(childReport.affected, 1);
    assert.equal(childReport.hops, 1);
    assert.equal(childReport.recovered, 1);
    assert.equal(childReport.failed, 0);
    assert.equal(childReport.exhausted, 0);
    assert.equal(childReport.manual, 0);
    assert.equal(childReport.tokens, null);
    assert.equal(childReport.cost, null);
    assert.equal(childReport.tokenSamples, 0);
    assert.equal(childReport.costSamples, 0);
    assert.deepEqual(
        childReport.agents.map(({ agent, child, steps }) => ({ agent, child, steps })),
        [{ agent: "helper", child: true, steps: 2 }],
    );
    assert.deepEqual(childReport.fallbacks, [
        { agent: "helper", from: "fixture-a/manual#fast", to: "fixture-b/third", reason: "HTTP 429", count: 1 },
    ]);
    // Finishing the child wakes its parent with a background result. Account
    // for that real execution before taking project or cooldown totals.
    const woken = await report(
        { sessionID: tracked, scope: "session", range: "7d" },
        (value) => value.executions === 2 && value.steps === 4,
    );
    assert.equal(woken.affected, 1);
    assert.equal(woken.hops, 2);
    assert.equal(woken.recovered, 1);
    assert.equal(woken.failed, 0);
    assert.equal(woken.unknown, 0);
    assert.equal(woken.cooldown, 0);
    assert.equal(woken.manual, 0);
    assert.equal(woken.tokenSamples, 0);
    assert.equal(woken.costSamples, 0);
    assert.deepEqual(
        woken.models.map(({ model, selected, steps }) => ({ model, selected, steps })),
        [
            { model: "fixture-a/first", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/second#fast", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-b/third", steps: 1 },
        ],
    );
    const project = await report(
        { sessionID: tracked, scope: "project", range: "7d" },
        (value) => value.executions === 3 && value.recovered === 2 && value.steps === 6,
    );
    assert.equal(project.scope, "project");
    assert.equal(project.enabled, true);
    assert.equal(project.executions, 3);
    assert.equal(project.affected, 2);
    assert.equal(project.hops, 3);
    assert.equal(project.recovered, 2);
    assert.equal(project.failed, 0);
    assert.equal(project.steps, 6);
    assert.equal(project.tokens, null);
    assert.equal(project.cost, null);
    assert.equal(project.tokenSamples, 0);
    assert.equal(project.costSamples, 0);
    assert.deepEqual(
        project.agents.map(({ agent, child, steps, tokenSamples, costSamples }) => ({
            agent,
            child,
            steps,
            tokenSamples,
            costSamples,
        })),
        [
            { agent: "build", child: false, steps: 4, tokenSamples: 0, costSamples: 0 },
            { agent: "helper", child: true, steps: 2, tokenSamples: 0, costSamples: 0 },
        ],
    );
    assert.deepEqual(
        project.models.map(({ model, selected, steps }) => ({ model, selected, steps })),
        [
            { model: "fixture-a/first", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/second#fast", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-a/manual#fast", selected: "fixture-a/manual#fast", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-a/manual#fast", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-b/third", steps: 1 },
        ],
    );
    assert.deepEqual(project.fallbacks, [
        { agent: "build", from: "fixture-a/first", to: "fixture-b/second#fast", reason: "HTTP 429", count: 1 },
        { agent: "build", from: "fixture-b/second#fast", to: "fixture-b/third", reason: "HTTP 503", count: 1 },
        { agent: "helper", from: "fixture-a/manual#fast", to: "fixture-b/third", reason: "HTTP 429", count: 1 },
    ]);
    // A verified parent receives one actionable exhaustion notice for its child.
    const noticeParent = await create("build");
    const noticeChild = await create("build", undefined, noticeParent);
    for (const name of ["first", "second", "third"]) fail.set(name, 429);
    await ask(noticeChild, ["first", "second", "third"], false);
    const [childNotice] = await waitSynthetic(noticeChild, ({ description }) =>
        description?.startsWith("Fallback exhausted for build:"),
    );
    assert.match(childNotice.description, /HTTP 429/);
    const [parentAlert] = await waitSynthetic(noticeParent, ({ description }) =>
        description?.startsWith(`Child session ${noticeChild}`),
    );
    assert.match(parentAlert.description, /fallback exhausted/);
    assert.match(parentAlert.description, /Open that session and run \/fallback explain/);
    assert.doesNotMatch(JSON.stringify([childNotice, parentAlert]), /Fixture provider error|raw-fixture/);
    fail.clear();
    // The report tool returns aggregate totals only, scoped to the calling session.
    const toolReport = await runTool("fallback_report", { range: "7d" });
    assert.equal(toolReport.scope, "session");
    assert.equal(toolReport.enabled, true);
    assert.equal(toolReport.enabledByDefault, true);
    assert.equal(toolReport.executions, 1);
    assert(toolReport.steps >= 1 && toolReport.steps <= 2, String(toolReport.steps));
    for (const key of [
        "from",
        "to",
        "tokens",
        "cost",
        "tokenSamples",
        "costSamples",
        "affected",
        "hops",
        "recovered",
        "failed",
        "blocked",
        "interrupted",
        "unknown",
        "recoveryMs",
        "nativeRetries",
        "manual",
        "cooldown",
        "exhausted",
    ]) {
        assert(Object.hasOwn(toolReport, key), `Missing tool total: ${key}`);
    }
    for (const key of ["models", "agents", "fallbacks", "days", "since", "gaps"]) {
        assert(!(key in toolReport), `Unexpected tool detail: ${key}`);
    }
    assert.equal(toolReport.tokens, null);
    assert.equal(toolReport.cost, null);
    assert.equal(toolReport.tokenSamples, 0);
    assert.equal(toolReport.costSamples, 0);
    const mobileReport = await report(
        { sessionID: mobile, scope: "session", range: "7d" },
        (value) => value.executions === 1 && value.steps === 2,
    );
    assert.equal(mobileReport.affected, 0);
    assert.equal(mobileReport.recovered, 0);
    // Cooldown expiry restores the preferred model before the next execution.
    await wait(2100);
    await ask(tracked, ["first"]);
    const recovered = await report(
        { sessionID: tracked, scope: "session", range: "7d" },
        (value) => value.cooldown === 1 && value.executions === 3 && value.steps === 5,
    );
    assert.equal(recovered.affected, 1);
    assert.equal(recovered.hops, 2);
    assert.equal(recovered.recovered, 1);
    assert.equal(recovered.failed, 0);
    assert.equal(recovered.unknown, 0);
    assert.equal(recovered.cooldown, 1);
    assert.equal(recovered.manual, 0);
    assert.equal(recovered.exhausted, 0);
    assert.equal(recovered.recoveryMs, multi.recoveryMs);
    assert.equal(recovered.tokens, null);
    assert.equal(recovered.cost, null);
    assert.equal(recovered.tokenSamples, 0);
    assert.equal(recovered.costSamples, 0);
    assert.deepEqual(
        recovered.models.map(({ model, selected, steps }) => ({ model, selected, steps })),
        [
            { model: "fixture-a/first", selected: "fixture-a/first", steps: 2 },
            { model: "fixture-b/second#fast", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-a/first", steps: 1 },
            { model: "fixture-b/third", selected: "fixture-b/third", steps: 1 },
        ],
    );
    // Exhausting every backup records failed hops, then a direct model change is manual.
    const exhaustedID = await create("build");
    for (const name of ["first", "second", "third"]) fail.set(name, 429);
    await ask(exhaustedID, ["first", "second", "third"], false);
    fail.clear();
    const exhaustedReport = await report(
        { sessionID: exhaustedID, scope: "session", range: "7d" },
        (value) => value.failed === 1 && value.exhausted === 1 && value.steps === 3,
    );
    assert.equal(exhaustedReport.executions, 1);
    assert.equal(exhaustedReport.affected, 1);
    assert.equal(exhaustedReport.hops, 2);
    assert.equal(exhaustedReport.recovered, 0);
    assert.equal(exhaustedReport.failed, 1);
    assert.equal(exhaustedReport.interrupted, 0);
    assert.equal(exhaustedReport.unknown, 0);
    assert.equal(exhaustedReport.exhausted, 1);
    assert.equal(exhaustedReport.recoveryMs, null);
    assert.equal(exhaustedReport.tokens, null);
    assert.equal(exhaustedReport.cost, null);
    assert.equal(exhaustedReport.tokenSamples, 0);
    assert.equal(exhaustedReport.costSamples, 0);
    assert.deepEqual(exhaustedReport.fallbacks, [
        { agent: "build", from: "fixture-a/first", to: "fixture-b/second#fast", reason: "HTTP 429", count: 1 },
        { agent: "build", from: "fixture-b/second#fast", to: "fixture-b/third", reason: "HTTP 429", count: 1 },
        { agent: "build", from: "fixture-b/third", to: null, reason: "HTTP 429", count: 1 },
    ]);
    await api(`session/${exhaustedID}/model`, { model: { providerID: "fixture-a", id: "manual" } });
    const manual = await report(
        { sessionID: exhaustedID, scope: "session", range: "7d" },
        (value) => value.manual === 1,
    );
    assert.equal(manual.steps, 3);
    assert.equal(manual.executions, 1);
    async function explainRouting(id) {
        const before = await rpc("status", { sessionID: id });
        const requests = calls.slice();
        await api(`session/${id}/command`, { name: "fallback", text: "explain" });
        const notice = (await api(`session/${id}/inbox`)).data.find(
            (item) =>
                item.type === "synthetic" && item.payload.description?.startsWith("Fallback · Routing explanation"),
        );
        assert(notice);
        assert.deepEqual(await rpc("status", { sessionID: id }), before);
        assert.deepEqual(calls, requests);
        assert.doesNotMatch(notice.payload.description, /raw-secret/);
        return notice.payload.description;
    }
    /** @type {Array<[number, string, string, Record<string, unknown>?]>} */
    const refusals = [
        [401, "authentication_error", "Invalid credentials"],
        [403, "insufficient_quota", "Content filter"],
        [402, "fixture", "Payment required"],
        [402, "insufficient_quota", "Cancelled"],
        [429, "insufficient_quota", "Blocked by policy"],
        [429, "permission_denied", "Access denied"],
        [429, "fixture", "Request failed", { code: 403 }],
        [429, "invalid_grant", "Request failed"],
        [429, "fixture", "Request failed", { code: "invalid_access_token" }],
        [402, "insufficient_quota", "Request failed", { choices: [{ finish_reason: "content_filter" }] }],
        [402, "insufficient_quota", "Request failed", { status: "PERMISSION_DENIED" }],
        [429, "fixture", "Request failed", { promptFeedback: { blockReason: "SAFETY" } }],
        [402, "insufficient_quota", "Request failed", { metadata: { raw: '{"error":{"code":"content_filter"}}' } }],
    ];
    for (const [status, type, message, fields] of refusals) {
        const refused = await create("build");
        budget = { error: { type, message: `${message} raw-secret`, ...fields } };
        fail.set("first", status);
        await ask(refused, ["first"], false);
        const result = await rpc("status", { sessionID: refused });
        assert.deepEqual(result.cooldowns, {});
        const explanation = await explainRouting(refused);
        assert.match(explanation, /Next prompt: fixture-a\/first/);
        assert.doesNotMatch(explanation, /billing\/account skip/);
        fail.clear();
        budget = undefined;
        await ask(refused, ["first"]);
    }
    const resettable = await create("build");
    budget = { error: { type: "insufficient_quota", message: "Quota exceeded", resets_at: 1900000000 } };
    fail.set("first", 429);
    retryAfter = "90";
    await ask(resettable, ["first", "second"]);
    const timed = await explainRouting(resettable);
    assert.match(timed, /fixture-a\/first — skipped: timed cooldown/);
    assert.doesNotMatch(timed, /billing\/account skip \(/);
    retryAfter = undefined;
    fail.clear();
    // Billing exhaustion skips the provider without consuming a cooldown and
    // stays on the healthy backup across prompts until an explicit reset.
    const billingID = await create("build");
    budget = { error: { message: "Insufficient credits raw-secret-credit", type: "insufficient_quota" } };
    fail.set("first", 402);
    await ask(billingID, ["first", "second"]);
    let billingStatus = await rpc("status", { sessionID: billingID });
    assert.equal(billingStatus.selected, "fixture-b/second#fast");
    assert.equal(billingStatus.preferred, "fixture-a/first");
    assert.deepEqual(billingStatus.cooldowns, {});
    assert.equal(billingStatus.lastFailure.reason, "Insufficient credits");
    const explanation = await explainRouting(billingID);
    assert.match(explanation, /fixture-a\/first — skipped: billing\/account skip/);
    assert.match(explanation, /Next prompt: fixture-b\/second#fast/);
    assert(!JSON.stringify(billingStatus).includes("raw-secret"));
    await ask(billingID, ["second"]);
    billingStatus = await rpc("status", { sessionID: billingID });
    assert.equal(billingStatus.selected, "fixture-b/second#fast");
    const billingReset = await rpc("reset", { sessionID: billingID });
    assert.equal(billingReset.selected, "fixture-a/first");
    assert.deepEqual(billingReset.cooldowns, {});
    budget = undefined;
    fail.clear();
    // The global suffix runs after the base rule. A provider-wide failure
    // skips another model at that provider, including a catch-all duplicate.
    const savedRules = (await rpc("read")).config;
    const suffix = {
        ...savedRules,
        agents: { ...savedRules.agents, build: ["fixture-a/first", "fixture-a/normal"] },
        patterns: { "*/*": ["fixture-a/normal", "fixture-b/second#fast", "fixture-b/third"] },
    };
    assert.deepEqual((await rpc("save", { revision: (await rpc("read")).revision, config: suffix })).config, suffix);
    const suffixID = await create("build");
    budget = { error: { type: "billing_account_exhausted", message: "No credits" } };
    fail.set("first", 402);
    fail.set("second", 429);
    await ask(suffixID, ["first", "second", "third"]);
    budget = undefined;
    const routedSuffix = await rpc("status", { sessionID: suffixID });
    assert.deepEqual(routedSuffix.chain, [
        "fixture-a/first",
        "fixture-a/normal",
        "fixture-b/second#fast",
        "fixture-b/third",
    ]);
    assert.deepEqual(Object.keys(routedSuffix.cooldowns), ["fixture-b/second"]);
    await ask(suffixID, ["third"]);
    fail.clear();
    assert.deepEqual(
        (await rpc("save", { revision: (await rpc("read")).revision, config: savedRules })).config,
        savedRules,
    );
    async function policyNotices(id, count) {
        for (let i = 0; i < 60; i++) {
            const inbox = (await api(`session/${id}/inbox`)).data;
            const delivered = (await api(`session/${id}/message`)).data;
            const items = [
                ...new Map(
                    [...inbox, ...delivered]
                        .filter(
                            (item) =>
                                item.type === "synthetic" &&
                                (item.payload ?? item).description?.includes("provider’s content policy"),
                        )
                        .map((item) => [item.id, item.payload ?? item]),
                ).values(),
            ];
            if (items.length >= count) {
                assert.equal(items.length, count);
                assert.doesNotMatch(JSON.stringify(items), /cyber_policy|raw-fixture/);
                return items;
            }
            await wait(25);
        }
        throw new Error("Missing policy notice");
    }
    async function block(id, model) {
        const before = await rpc("status", { sessionID: id });
        filtered = model;
        await ask(id, [model], false);
        filtered = undefined;
        assert.deepEqual(await rpc("status", { sessionID: id }), before);
        assert.deepEqual(calls, [model]);
    }
    const policyID = await create("build");
    await block(policyID, "first");
    const [noticeBlocked] = await policyNotices(policyID, 1);
    assert.match(noticeBlocked.description, /^Blocked/);
    for (let i = 0; i < 60 && !policyEvents.some((e) => e.kind === "replayed"); i++) await wait(25);
    assert(
        policyEvents.some((e) => e.kind === "replayed" && e.sessionID === policyID),
        "Missing inbox replay",
    );
    const observations = policyEvents.filter((e) => e.sessionID === policyID && e.kind !== "replayed");
    assert.deepEqual(
        observations.map((e) => e.kind).sort((a, b) => a.localeCompare(b)),
        ["retry", "session.execution.failed", "session.step.failed"],
    );
    assert(observations.every((e) => e.type === "provider.content-filter"));
    const policyReport = await report({ sessionID: policyID }, (value) => value.blocked === 1);
    assert.doesNotMatch(JSON.stringify(policyReport), /cyber_policy|raw-fixture/);
    assert.deepEqual(
        [
            policyReport.executions,
            policyReport.steps,
            policyReport.hops,
            policyReport.failed,
            policyReport.nativeRetries,
            policyReport.cooldown,
        ],
        [1, 1, 0, 0, 0, 0],
    );
    const parent = await create("build");
    const policyChild = await create("helper", undefined, parent);
    await block(policyChild, "manual");
    await policyNotices(policyChild, 1);
    const [parentNotice] = await policyNotices(parent, 1);
    assert.match(parentNotice.description, /^A subagent/);
    await policyNotices(policyID, 1);
    assert.equal((await rpc("report", { sessionID: policyID })).executions, 1);
    await block(policyID, "first");
    await policyNotices(policyID, 2);
    await report({ sessionID: policyID }, (value) => value.blocked === 2 && value.executions === 2);
    // Always disable and clear the isolated report history at the end.
    await rpc("reportChange", { sessionID: tracked, enabled: false, days: 12 });
    const cleared = await rpc("reportChange", { sessionID: tracked, clear: true });
    assert.equal(cleared.enabled, false);
    assert.equal(cleared.since, null);
    assert.equal(cleared.gaps, 0);
    assert.equal(cleared.steps, 0);
    assert.equal(cleared.executions, 0);
    assert.equal(cleared.affected, 0);
    assert.deepEqual(cleared.fallbacks, []);
    const privateID = await create("build");
    await block(privateID, "first");
    await policyNotices(privateID, 1);
    assert.equal((await rpc("report", { sessionID: privateID })).executions, 0);
    console.log(
        "HTTP 200 content filter: retry hook, failed step and failed execution observed; one notice per block and verified parent, inbox replay deduplicated, opt-out preserved.",
    );
    child.kill();
    await once(child, "exit");
    await start();
    await ask(await create("build"), ["first"]);
    const empty = await rpc("report", { sessionID: tracked, scope: "project", range: "7d" });
    assert.equal(empty.days, 12);
    assert.equal(empty.enabled, false);
    assert.equal(empty.steps, 0);
    assert.equal(empty.executions, 0);
    assert.deepEqual(empty.agents, []);
    assert.equal(empty.enabledSource, "override");
    const retention = await rpc("reportChange", { sessionID: tracked, resetOverrides: ["days"] });
    assert.equal(retention.enabled, false);
    assert.equal(retention.days, 30);
    assert.equal(retention.daysSource, "options");
    const currentSettings = await rpc("read");
    const inherited = await rpc("save", {
        revision: currentSettings.revision,
        config: currentSettings.config,
        resetOverrides: ["agents:helper"],
    });
    assert.deepEqual(inherited.config.agents.helper, options.agents.helper);
    assert.equal(inherited.sources["agents:helper"], "options");
    const defaults = await rpc("save", {
        revision: inherited.revision,
        config: inherited.config,
        resetOverrides: true,
    });
    assert.deepEqual(defaults.config.agents, options.agents);
    assert.equal(defaults.config.cooldownSeconds, 600);
    console.log(
        "Fallback: per-rule and all routing resets restored inherited values; resetting retention kept the Reports opt-out.",
    );
    console.log(
        "Reports: collected before first read; opt-out and 12-day retention survived clear and isolated reload.",
    );
    console.log(
        "Fallback: native tools, approval, cancellation, stale edits, forms, routing, recovery, compaction, patterns and reports passed.",
    );
} catch (error) {
    if (log) console.error(log.replaceAll(password, "[redacted]"));
    const trace = await readFile(join(root, "data/opencode/log/opencode.log"), "utf8").catch(() => "");
    console.error(
        trace
            .split("\n")
            .filter((line) => /error|level=WARN/i.test(line))
            .slice(-5)
            .join("\n")
            .replaceAll(password, "[redacted]")
            .slice(-1600),
    );
    throw error;
} finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
        child.kill();
        await once(child, "exit");
    }
    stub.closeAllConnections();
    stub.close();
    await rm(root, { force: true, recursive: true });
}
