// Isolated OpenCode V2 fixture for Inbox. One local synthetic provider only.
// No user config, account, global storage, network provider or real session.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "inbox-"));
const config = join(root, "xdg", "opencode");
const password = randomUUID();
const requests = [];
let gate;
let handoff;
let stubError;
const tag = () => randomUUID().slice(0, 8);
const HISTORY = `HISTORY_${tag()}`;
const UNRELATED_HISTORY = `OTHER_HISTORY_${tag()}`;
const REPLY_A = `REPLY_A_${tag()}`;
const UNRELATED_NEW = `OTHER_NEW_${tag()}`;

function lastUserText(body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.role !== "user") continue;
        if (typeof message.content === "string") return message.content;
        if (Array.isArray(message.content)) {
            return message.content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("");
        }
    }
    return "";
}

const stub = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
        body = JSON.parse(raw || "{}");
    } catch {
        body = {};
    }
    requests.push({ model: body.model, tools: body.tools?.length ?? 0 });
    const send = (delta, finish_reason) => {
        const data = {
            id: "chatcmpl-inbox-fixture",
            object: "chat.completion.chunk",
            model: body.model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
        };
        res.write("data: " + JSON.stringify(data) + "\n\n");
    };
    try {
        const current = gate;
        const gated = current && JSON.stringify(body.messages ?? []).includes(current.promptMarker);
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (
            handoff &&
            body.tools?.some((tool) => tool.function?.name === handoff.name) &&
            lastUserText(body).includes(handoff.marker)
        ) {
            const call = {
                index: 0,
                id: `call_inbox_${tag()}`,
                type: "function",
                function: { name: handoff.name, arguments: JSON.stringify(handoff.input) },
            };
            handoff = undefined;
            send({ role: "assistant", tool_calls: [call] }, null);
            send({}, "tool_calls");
            res.end("data: [DONE]\n\n");
            return;
        }
        if (gated) {
            send({ role: "assistant", content: `Visible reply ${current.marker}` }, null);
            current.opened();
            await current.promise;
            if (!res.destroyed && !res.writableEnded) {
                send({ content: "." }, null);
                send({}, "stop");
                res.end("data: [DONE]\n\n");
            }
            return;
        }
        send({ role: "assistant", content: `Reply: ${lastUserText(body)}` }, null);
        send({}, "stop");
        res.end("data: [DONE]\n\n");
    } catch (error) {
        stubError = error;
        if (!res.destroyed && !res.writableEnded) res.end();
    }
});

async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server.address().port;
}

function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        wait(ms).then(() => {
            throw new Error(`Timed out waiting for ${label}`);
        }),
    ]);
}

async function until(probe, check, label, timeout = 10000, interval = 50) {
    let last;
    const deadline = Date.now() + timeout;
    for (;;) {
        last = await probe();
        if (check(last)) return last;
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)?.slice(0, 600)}`);
        }
        await wait(interval);
    }
}

let child;
let log = "";
async function stop() {
    const current = child;
    child = undefined;
    if (!current || current.exitCode !== null || current.signalCode !== null) return;
    const exited = once(current, "exit");
    current.kill();
    await exited;
}
try {
    const stubPort = await listen(stub);
    const probe = createServer();
    const port = await listen(probe);
    probe.close();
    await mkdir(config, { recursive: true });
    const standalone = join(root, "inbox");
    const source = process.env.PLUGIN_DIR || process.env.INBOX_PLUGIN_DIR || resolve(import.meta.dirname, "../..");
    await cp(source, standalone, { recursive: true });
    const localBinary = resolve(import.meta.dirname, "../../../../node_modules/.bin/opencode");
    const opencode = process.env.OPENCODE_BIN || (existsSync(localBinary) ? localBinary : "opencode");
    const provider = {
        name: "Fixture",
        env: ["FIXTURE_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${stubPort}/v1` },
        models: { normal: { name: "normal" } },
    };

    async function writeConfig(pluginEnabled, options = {}) {
        const value = {
            model: "fixture/normal",
            providers: { fixture: provider },
        };
        if (pluginEnabled) value.plugins = [{ package: standalone, options }];
        await writeFile(join(config, "opencode.json"), JSON.stringify(value));
    }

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
        const text = await response.text();
        let result;
        try {
            result = JSON.parse(text || "null");
        } catch {
            result = text;
        }
        if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(result).slice(0, 400)}`);
        if (path.endsWith("/command")) assert.equal(response.status, 204);
        return result;
    }

    let policySessions = [];
    async function start(expectInbox, sessions = policySessions, grants = [], coordinator, personal, enrollment) {
        policySessions = sessions;
        child = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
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
                OPENCODE_INBOX_POLICY:
                    personal === "private-file"
                        ? undefined
                        : JSON.stringify({
                              review: "session-references",
                              sessions,
                              grants,
                              coordinator,
                              personal,
                              enrollment,
                          }),
                FIXTURE_KEY: "local",
            },
        });
        for (const stream of [child.stderr, child.stdout]) {
            stream.on("data", (chunk) => {
                log = (log + chunk).slice(-4000);
            });
        }
        let info;
        for (let i = 0; i < 100; i++) {
            if (child.exitCode !== null) throw new Error("OpenCode exited during startup");
            info = await api("info").catch(() => null);
            if (info) break;
            await wait(125);
        }
        assert(info, "OpenCode did not start");
        assert.equal(info.version, process.env.INBOX_TEST_VERSION ?? "2.6.4");
        await api("agent");
        if (!expectInbox) return;
        for (let i = 0; i < 80; i++) {
            if (child.exitCode !== null) throw new Error("OpenCode exited while loading Inbox");
            const plugins = await api("plugin");
            const plugin = plugins.data.find((item) => item.id === "inbox");
            if (plugin?.state?.status === "active") return plugin;
            if (plugin?.state?.status === "error") {
                throw new Error("Inbox plugin failed: " + JSON.stringify(plugin).slice(0, 800));
            }
            await wait(100);
        }
        throw new Error("Inbox plugin did not become active");
    }

    const rpc = async (method, input = {}) => (await api(`rpc/inbox/${method}`, { input })).output;
    const listView = (sessionID, extra = {}) => rpc("list", { sessionID, ...extra });
    const getMessages = async (sessionID) => (await api(`session/${sessionID}/message`)).data;
    const latestMessageID = async (sessionID) =>
        (await api(`session/${sessionID}/message?limit=1&order=desc`)).data[0]?.id;
    const listForms = async (sessionID) => (await api(`session/${sessionID}/form`)).data;
    const cancelForm = (sessionID, formID) => api(`session/${sessionID}/form/${formID}`, undefined, "DELETE");

    async function createSession(title) {
        return (await api("session", { title })).data.id;
    }

    function visibleText(message) {
        if (message?.type !== "assistant") return "";
        return (message.content ?? [])
            .filter((part) => part?.type === "text")
            .map((part) => part.text ?? "")
            .join("");
    }

    async function waitSettled(sessionID, before, marker, label) {
        const idle = await until(
            async () => (await api(`session/${sessionID}/message?limit=1&order=desc`)).data[0],
            (latest) => latest?.type === "idle" && latest.id !== before,
            `${label} idle`,
        );
        assert.equal(idle.outcome, "succeeded", `${label} did not succeed: ${idle.outcome}`);
        const messages = await getMessages(sessionID);
        const assistant = messages.find(
            (message) => message.type === "assistant" && visibleText(message).includes(marker),
        );
        assert(assistant, `Missing settled visible assistant reply containing ${marker}`);
        assert(Number.isFinite(assistant.time?.completed), "Assistant reply is not settled");
        return assistant;
    }

    async function promptAndWait(sessionID, text, marker, label) {
        const before = await latestMessageID(sessionID);
        const requestCount = requests.length;
        await api(`session/${sessionID}/prompt`, { text });
        const assistant = await waitSettled(sessionID, before, marker, label);
        assert(requests.length > requestCount, `${label} did not reach the local synthetic provider`);
        return assistant;
    }

    function assertNoLeak(value, secrets, label) {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        for (const secret of secrets) {
            assert(!text.includes(secret), `${label} leaked unrelated content: ${secret}`);
        }
    }

    const transcriptSecrets = [REPLY_A, HISTORY, UNRELATED_HISTORY, UNRELATED_NEW];

    function assertInboxForm(form, title, secrets) {
        assert(form && typeof form === "object", "Missing Inbox form");
        assert.equal(typeof form.id, "string");
        assert(form.id.length > 0, "Inbox form has no ID");
        assert.match(String(form.title ?? ""), title, `Unexpected Inbox form title: ${form.title}`);
        assert(Array.isArray(form.fields) && form.fields.length > 0, "Inbox form has no real fields");
        for (const field of form.fields) {
            assert(typeof field.key === "string" && field.key.length > 0, "Inbox form field has no key");
            assert(typeof field.type === "string" && field.type.length > 0, "Inbox form field has no type");
        }
        // Inbox review surfaces carry references only, never transcript text.
        assertNoLeak(form, secrets, "Inbox form");
    }

    function assertReadOnlyForm(form) {
        const writeAction =
            /^(read|mark[ _-]?read|resolve(?: follow-up)?|save|unsave|archive|restore|snooze|unsnooze|delete|remove|revoke)$/i;
        for (const field of form.fields ?? []) {
            for (const option of field.options ?? []) {
                const value = String(option.value ?? "").trim();
                const label = String(option.label ?? "").trim();
                assert(!writeAction.test(value), `Read-only Inbox form exposes write action: ${value}`);
                assert(!writeAction.test(label), `Read-only Inbox form exposes write action: ${label}`);
            }
        }
    }

    async function waitRequestsQuiet(quietMs = 250, timeout = 3000) {
        const start = Date.now();
        let last = requests.length;
        let stableSince = start;
        while (Date.now() - start < timeout) {
            await wait(50);
            if (requests.length !== last) {
                last = requests.length;
                stableSince = Date.now();
            } else if (Date.now() - stableSince >= quietMs) return last;
        }
        return last;
    }

    async function startInbox(sessionID, timeout = 5000, text = "") {
        let settled;
        let settledAt = 0;
        const completion = api(`session/${sessionID}/command`, { name: "inbox", text, delivery: "steer" }).then(
            (value) => {
                settled = { ok: true, value };
                settledAt = Date.now();
                return settled;
            },
            (error) => {
                settled = { ok: false, error };
                settledAt = Date.now();
                return settled;
            },
        );
        let form;
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const forms = await listForms(sessionID);
            if (forms.length) {
                form = forms[0];
                break;
            }
            if (settled && Date.now() - settledAt > 150) break;
            await wait(40);
        }
        return { form, completion, settled: () => settled };
    }

    // Phase 1: existing sessions and history exist before Inbox is ever enabled.
    await writeConfig(false);
    await start(false, []);
    const subscribed = await createSession("Inbox fixture subscribed");
    const unrelated = await createSession("Inbox fixture unrelated");
    const historical = await promptAndWait(
        subscribed,
        `Historical prompt ${HISTORY}`,
        HISTORY,
        "historical subscribed reply",
    );
    await promptAndWait(
        unrelated,
        `Unrelated historical prompt ${UNRELATED_HISTORY}`,
        UNRELATED_HISTORY,
        "unrelated history",
    );
    assert(historical.id);

    // Phase 2: enable Inbox for only the existing subscribed session, then restart.
    await stop();
    await writeConfig(true);
    const plugin = await start(true, [subscribed]);
    for (const feature of ["server", "rpc", "gui"]) assert.equal(plugin.features[feature], true, feature);
    await assert.rejects(rpc("change", { sessionID: subscribed, op: "read", id: "item_1", revision: 1 }));

    const location = `location[directory]=${encodeURIComponent(root)}`;
    const commands = (await api(`command?${location}`)).data.filter((entry) => entry.name === "inbox");
    assert.equal(commands.length, 1, "Expected exactly one native /inbox command");
    assert(commands[0].description, "Inbox command has no description");

    const initial = await listView(subscribed);
    assert.equal(initial.enabled, true, "Subscribed session is not enabled");
    assert.equal(initial.gap, false, "Opt-in reported a capture gap");
    assert.deepEqual(initial.rows, [], "Historical replies were imported at opt-in");
    assertNoLeak(initial, [HISTORY, UNRELATED_HISTORY], "Initial subscribed view");

    const initialUnrelated = await listView(unrelated);
    assert.equal(initialUnrelated.enabled, false, "Unrelated session was captured");
    assert.deepEqual(initialUnrelated.rows, []);
    assertNoLeak(initialUnrelated, [HISTORY, UNRELATED_HISTORY], "Initial unrelated view");

    // A client sending literal text without a command chip takes the ordinary
    // prompt path. Run this negative control only against the local stub.
    await promptAndWait(unrelated, "/inbox", "Reply: /inbox", "literal slash text");
    assert.deepEqual(await listForms(unrelated), []);
    assert.deepEqual(await listView(subscribed), initial);
    console.log("Inbox: bare /inbox on the prompt route reached the synthetic provider and opened no form.");

    // Phase 3: a real reply is captured only after it is settled and visible.
    let releaseGate;
    let openGate;
    const gatePromise = new Promise((resolve) => {
        releaseGate = resolve;
    });
    const openedPromise = new Promise((resolve) => {
        openGate = resolve;
    });
    const gatedPrompt = `Gated prompt ${REPLY_A}`;
    gate = { marker: REPLY_A, promptMarker: gatedPrompt, promise: gatePromise, opened: openGate };
    const beforeGated = await latestMessageID(subscribed);
    const requestsBeforeGated = requests.length;
    const gatedRequest = api(`session/${subscribed}/prompt`, { text: gatedPrompt });
    await withTimeout(openedPromise, 5000, "local provider to receive the gated prompt");
    assert(requests.length > requestsBeforeGated, "Gated prompt did not reach the local provider");
    for (let i = 0; i < 5; i++) {
        await wait(100);
        const streaming = await listView(subscribed);
        assert.equal(streaming.enabled, true);
        assert.deepEqual(streaming.rows, [], "Streaming fragment or user message was captured before settlement");
    }
    releaseGate();
    await gatedRequest;
    const reply = await waitSettled(subscribed, beforeGated, REPLY_A, "subscribed reply A");
    gate = undefined;

    const captured = await until(
        () => listView(subscribed),
        (view) => view.rows.length >= 1,
        "captured settled reply",
    );
    assert.equal(captured.enabled, true);
    assert.equal(captured.rows.length, 1, "One settled reply produced duplicate Inbox items");
    const row = captured.rows[0];
    const mutate = (target, op, extra = {}) =>
        rpc("change", {
            sessionID: subscribed,
            id: target.id,
            revision: target.revision,
            edit: target.edit ?? 0,
            op,
            ...extra,
        });
    assert.deepEqual(
        await mutate(row, "read"),
        { applied: false },
        "read-only policy accepted an authenticated change",
    );
    assert.equal(row.kind, "reply");
    assert.equal(row.source, subscribed, "Row does not reference its source session");
    assert.equal(row.message, reply.id, "Row does not preserve the source message ID");
    assert.equal(Object.hasOwn(row, "preview"), false, "Read-only metadata policy captured content");
    assert.equal(row.unread, true);
    assert.equal(row.saved, false);
    assert.equal(row.archived, false);
    assert(!row.snooze);
    assert.equal(row.action, undefined);
    assert(Number.isInteger(row.revision) && row.revision >= 1, `Unexpected revision: ${row.revision}`);
    assert(
        Number.isFinite(row.at) && row.at > Date.now() - 60000 && row.at <= Date.now() + 1000,
        `Unexpected at: ${row.at}`,
    );
    assertNoLeak(captured, transcriptSecrets, "Captured subscribed view");

    const repeated = await listView(subscribed);
    assert.deepEqual(repeated, captured, "Repeated list calls changed or duplicated the item");
    const unread = await listView(subscribed, { filter: "unread" });
    assert.equal(unread.rows.length, 1);
    assert.equal(unread.rows[0].id, row.id);

    // Phase 4: real /inbox forms are read-only, standalone and need no model turn.
    const requestsBeforeForm = await waitRequestsQuiet();
    const messagesBeforeForm = (await getMessages(subscribed)).length;
    const viewBeforeForm = await listView(subscribed);
    assert.deepEqual(viewBeforeForm, captured);

    const selectionCommand = await startInbox(subscribed);
    if (!selectionCommand.form) {
        const settled = await selectionCommand.completion;
        if (!settled.ok) throw settled.error;
        throw new Error("/inbox did not open a form");
    }
    const selectionForm = selectionCommand.form;
    assert((await selectionCommand.completion).ok);
    const dock = (await api(`form?${location}`)).data.filter((f) => f.sessionID === subscribed);
    assert.deepEqual(
        dock.map((f) => f.id),
        [selectionForm.id],
    );
    console.log("Inbox: location catalog → named command 204 → one matching pending form in the location feed.");
    assertInboxForm(selectionForm, /inbox/i, transcriptSecrets);
    assertReadOnlyForm(selectionForm);
    assert.equal(selectionForm.fields[0].key, "item");
    const selectionOption = (selectionForm.fields[0].options ?? []).find((option) => option.value === row.id);
    assert(selectionOption, "Inbox selection form does not reference the captured item");
    assert(!String(selectionOption.label).includes(subscribed), "Selection label leaked a raw session ID");
    assert(!String(selectionOption.label).includes(reply.id), "Selection label leaked a raw message ID");
    assert(!/\d{4}-\d{2}-\d{2}T/.test(String(selectionOption.label)), "Selection label used raw ISO time");
    assert.match(
        String(selectionOption.label),
        /Inbox fixture subscribed/,
        "Selection label did not resolve the session title",
    );
    assert(!/session [a-z0-9_-]+/i.test(String(selectionOption.label)), "Selection label used raw session jargon");
    await waitRequestsQuiet();
    assert.equal(requests.length, requestsBeforeForm, "/inbox triggered a model request while the form was open");
    assert.equal((await getMessages(subscribed)).length, messagesBeforeForm, "/inbox changed the transcript");

    await api(`session/${subscribed}/form/${selectionForm.id}/reply`, {
        answer: { item: row.id },
    });
    const actionForms = await until(
        () => listForms(subscribed),
        (forms) => forms.length === 1 && forms[0].id !== selectionForm.id,
        "Inbox action form after selecting an item",
    );
    const actionForm = actionForms[0];
    assertInboxForm(actionForm, /inbox.*reply/i, transcriptSecrets);
    assertReadOnlyForm(actionForm);
    assert.equal(actionForm.fields[0].key, "action");
    assert.doesNotMatch(actionForm.fields[0].description ?? "", /\d{4}-\d{2}-\d{2}T|ses_/);
    const actionValues = (actionForm.fields[0].options ?? []).map((option) => option.value);
    assert(actionValues.includes("done"), "Inbox action form has no Done choice");
    for (const write of ["read", "resolve", "save", "archive", "snooze", "delete", "revoke"]) {
        assert(!actionValues.includes(write), `Read-only Inbox action form exposes write action: ${write}`);
    }

    await api(`session/${subscribed}/form/${actionForm.id}/reply`, {
        answer: { action: "done" },
    });
    await until(
        () => listForms(subscribed),
        (forms) => forms.length === 0,
        "Inbox action form settlement",
    );
    const selectionSettled = await selectionCommand.completion;
    if (!selectionSettled.ok) throw selectionSettled.error;
    await waitRequestsQuiet();
    assert.equal(requests.length, requestsBeforeForm, "/inbox form review triggered a model request");
    assert.equal(
        (await getMessages(subscribed)).length,
        messagesBeforeForm,
        "/inbox form review wrote to the transcript",
    );
    assert.deepEqual(await listView(subscribed), viewBeforeForm, "Reviewing the read-only Inbox form changed state");

    const cancelCommand = await startInbox(subscribed);
    assert(cancelCommand.form, "/inbox did not reopen after dismissal");
    assert.notEqual(cancelCommand.form.id, selectionForm.id, "Dismissed Inbox form was reused");
    assertInboxForm(cancelCommand.form, /inbox/i, transcriptSecrets);
    assertReadOnlyForm(cancelCommand.form);
    await cancelForm(subscribed, cancelCommand.form.id);
    await until(
        () => listForms(subscribed),
        (forms) => forms.length === 0,
        "Inbox form cancellation",
    );
    const cancelSettled = await cancelCommand.completion;
    if (!cancelSettled.ok) throw cancelSettled.error;
    await waitRequestsQuiet();
    assert.equal(requests.length, requestsBeforeForm, "/inbox cancellation triggered a model request");
    assert.equal(
        (await getMessages(subscribed)).length,
        messagesBeforeForm,
        "/inbox cancellation wrote to the transcript",
    );
    assert.deepEqual(await listView(subscribed), viewBeforeForm, "Cancelling /inbox changed Inbox state");

    // A genuine source request must survive /inbox and its own settlement
    // must clear only its action. Never disclose its text in review.
    const formPath = `session/${subscribed}/form`;
    await api(formPath, {
        title: HISTORY,
        fields: [{ type: "boolean", key: "confirm", title: "Confirm fixture", required: true }],
    });
    const [real] = await listForms(subscribed);
    assert.equal(real.title, HISTORY);
    const withRequest = await until(
        () => listView(subscribed),
        (v) => v.rows.some((r) => r.action === "form"),
        "real source request",
    );
    assertNoLeak(withRequest, transcriptSecrets, "Source request");
    await api(`session/${subscribed}/command`, { name: "inbox", text: "" });
    assert.deepEqual(
        (await listForms(subscribed)).map((f) => f.id),
        [real.id],
        "Inbox displaced a real form",
    );
    await cancelForm(subscribed, real.id);
    await until(
        () => listView(subscribed),
        (v) => v.rows.length === 1,
        "real form settlement",
    );
    assert.deepEqual(await listView(subscribed), viewBeforeForm);
    assert.equal(requests.length, requestsBeforeForm);
    console.log("Inbox: real pending source form retained priority and cleared only after source cancellation.");

    // Phase 5: unrelated traffic is not captured and its /inbox cannot reveal the subscribed inbox.
    await promptAndWait(unrelated, `Unrelated new prompt ${UNRELATED_NEW}`, UNRELATED_NEW, "new unrelated reply");
    const subscribedAfterUnrelated = await listView(subscribed);
    assert.deepEqual(
        subscribedAfterUnrelated.rows,
        viewBeforeForm.rows,
        "Unrelated reply changed the subscribed Inbox",
    );
    assertNoLeak(subscribedAfterUnrelated, transcriptSecrets, "Subscribed view after unrelated traffic");
    const unrelatedView = await listView(unrelated);
    assert.equal(unrelatedView.enabled, false);
    assert.deepEqual(unrelatedView.rows, []);
    assertNoLeak(unrelatedView, transcriptSecrets, "Unrelated view");

    const requestsBeforeUnrelatedCommand = await waitRequestsQuiet();
    const messagesBeforeUnrelatedCommand = (await getMessages(unrelated)).length;
    const unrelatedCommand = await startInbox(unrelated, 1500);
    if (unrelatedCommand.form) {
        assertNoLeak(unrelatedCommand.form, transcriptSecrets, "Unrelated Inbox form");
        await cancelForm(unrelated, unrelatedCommand.form.id);
        await until(
            () => listForms(unrelated),
            (forms) => forms.length === 0,
            "unrelated Inbox form cancellation",
        );
    }
    const unrelatedSettled = await unrelatedCommand.completion;
    if (!unrelatedSettled.ok) {
        assertNoLeak(
            String(unrelatedSettled.error?.message ?? unrelatedSettled.error),
            transcriptSecrets,
            "Unrelated /inbox error",
        );
    }
    assert.equal(requests.length, requestsBeforeUnrelatedCommand, "Unrelated /inbox triggered a model request");
    assert.equal(
        (await getMessages(unrelated)).length,
        messagesBeforeUnrelatedCommand,
        "Unrelated /inbox changed its transcript",
    );
    assert.equal((await listView(unrelated)).enabled, false);
    assert.deepEqual((await listView(unrelated)).rows, []);

    // Phase 6: leave a form open across a real server restart. State persists, stale form does not.
    const rowsBeforeRestart = await listView(subscribed);
    const messagesBeforeRestart = (await getMessages(subscribed)).length;
    const requestsBeforeRestart = (await waitRequestsQuiet(), requests.length);
    const stale = await startInbox(subscribed);
    assert(stale.form, "/inbox did not open before restart");
    await stop();
    await stale.completion;
    await start(true);
    const formsAfterRestart = await listForms(subscribed);
    assert(!formsAfterRestart.some((form) => form.id === stale.form.id), "Stale Inbox form survived a restart");
    for (const form of formsAfterRestart) await cancelForm(subscribed, form.id);
    const restarted = await listView(subscribed);
    assert.equal(restarted.enabled, true);
    assert.deepEqual(restarted.rows, rowsBeforeRestart.rows, "Inbox state changed or duplicated across restart");
    assertNoLeak(restarted, transcriptSecrets, "Restarted subscribed view");
    assert.equal((await getMessages(subscribed)).length, messagesBeforeRestart, "Restart changed the transcript");
    await waitRequestsQuiet();
    assert.equal(requests.length, requestsBeforeRestart, "Restart triggered a model request");

    const reopened = await startInbox(subscribed);
    assert(reopened.form, "/inbox did not open after restart");
    assertInboxForm(reopened.form, /inbox/i, transcriptSecrets);
    assertReadOnlyForm(reopened.form);
    await cancelForm(subscribed, reopened.form.id);
    await until(
        () => listForms(subscribed),
        (forms) => forms.length === 0,
        "post-restart Inbox form cancellation",
    );
    const reopenedSettled = await reopened.completion;
    if (!reopenedSettled.ok) throw reopenedSettled.error;
    assert.equal(requests.length, requestsBeforeRestart, "Post-restart /inbox triggered a model request");
    assert.equal(
        (await getMessages(subscribed)).length,
        messagesBeforeRestart,
        "Post-restart /inbox changed the transcript",
    );
    assert.deepEqual(await listView(subscribed), restarted, "Post-restart /inbox changed Inbox state");

    // Two independent client paths: the RPC used by Rune and HTTP session
    // command/form requests like the mobile client sends.
    const trusted = "trusted-single-owner";
    await stop();
    await start(true, [subscribed], [], undefined, trusted);
    const secondMarker = `SECOND_${tag()}`;
    const secondReply = await promptAndWait(subscribed, secondMarker, secondMarker, "second visible reply");
    const all = () => listView(subscribed, { filter: "all" });
    const pair = await until(all, (v) => v.rows.length === 2, "two subscribed replies");
    assert.equal(pair.writable, true);
    const secondRow = pair.rows.find((r) => r.message === secondReply.id);
    assert(secondRow);
    assert(secondRow);
    const expectedPreview = `Reply: ${secondMarker}`;
    assert.equal(secondRow.preview, expectedPreview, "Trusted capture did not store bounded final reply preview");
    const beforeOptOut = await startInbox(subscribed, 5000, "all");
    assert((await beforeOptOut.completion).ok);
    assert(JSON.stringify(beforeOptOut.form).includes(expectedPreview));
    const optOut = await rpc("preferences", {
        sessionID: subscribed,
        revision: pair.preferences.revision,
        key: "previewReplies",
        value: false,
    });
    assert.deepEqual(optOut, { applied: true });
    await until(
        () => listForms(subscribed),
        (forms) => forms.length === 0,
        "withdraw pending preview after opt-out",
    );
    const hidden = await all();
    assert(
        hidden.rows.every((r) => !Object.hasOwn(r, "preview")),
        "Opt-out still exposed stored previews",
    );
    assert(!JSON.stringify(hidden).includes(expectedPreview), "Opt-out left stored preview visible");
    const fallback = await startInbox(subscribed, 5000, "all");
    assert(fallback.form, "Expected fallback selection form after opt-out");
    const fallbackOption = (fallback.form.fields[0].options ?? []).find((o) => o.value === secondRow.id);
    assert(fallbackOption, "Opt-out native selection lost the item");
    assert(!String(fallbackOption.label).includes(expectedPreview), "Native form kept deleted preview");
    await cancelForm(subscribed, fallback.form.id);
    await until(
        () => listForms(subscribed),
        (forms) => forms.length === 0,
        "preview opt-out form cancelled",
    );
    assert((await fallback.completion).ok);
    const reenablePreview = await rpc("preferences", {
        sessionID: subscribed,
        revision: hidden.preferences.revision,
        key: "previewReplies",
        value: true,
    });
    assert.deepEqual(reenablePreview, { applied: true });
    assert(
        (await all()).rows.every((r) => !Object.hasOwn(r, "preview")),
        "Deleted preview was not resurrected",
    );
    console.log(
        "Inbox trusted: untrusted metadata-only view, bounded local reply preview, opt-out deletion and native fallback passed.",
    );
    const noTurns = await waitRequestsQuiet();
    const noTranscript = await getMessages(subscribed);
    async function actionFor(id) {
        const selection = await startInbox(subscribed, 5000, "all");
        assert(selection.form);
        assert((await selection.completion).ok);
        const item = selection.form.fields[0];
        assert(item.options.some((o) => o.value === id));
        await api(`${formPath}/${selection.form.id}/reply`, { answer: { item: id } });
        const [action] = await until(
            () => listForms(subscribed),
            (fs) => fs.length === 1 && fs[0].fields[0].key === "action",
            "item actions",
        );
        return action;
    }
    async function confirmationFor(actionForm, op) {
        await api(`${formPath}/${actionForm.id}/reply`, { answer: { action: op } });
        const [confirm] = await until(
            () => listForms(subscribed),
            (fs) => fs.length === 1 && fs[0].fields[0].key === "confirm",
            "item confirmation",
        );
        return confirm;
    }
    async function mobile(target, op) {
        const form = await actionFor(target.id);
        assert(
            form.fields[0].options.some((o) => o.value === op),
            `Missing ${op} on mobile`,
        );
        const confirm = await confirmationFor(form, op);
        assertInboxForm(confirm, /inbox/i, transcriptSecrets);
        assertReadOnlyForm(confirm);
        assert.equal(confirm.fields[0].key, "confirm");
        assert.match(confirm.fields[0].description ?? "", /Only this item changes/);
        assert.doesNotMatch(confirm.fields[0].description ?? "", /\d{4}-\d{2}-\d{2}T|ses_/);
        const beforeConfirm = await listView(subscribed, { filter: "all" });
        assert.equal(
            beforeConfirm.rows.find((r) => r.id === target.id)?.edit,
            target.edit,
            "selecting an action changed the item before confirmation",
        );
        assert.deepEqual(
            (await listForms(subscribed)).map((f) => f.id),
            [confirm.id],
            "confirmation reply created an unexpected form",
        );
        await api(`${formPath}/${confirm.id}/reply`, { answer: { confirm: "confirm" } });
        const [resultForm] = await until(
            () => listForms(subscribed),
            (fs) => fs.length === 1 && fs[0].fields[0].key === "status",
            "item result form",
        );
        assertInboxForm(resultForm, /inbox/i, transcriptSecrets);
        assertReadOnlyForm(resultForm);
        assert.equal(resultForm.title, "Inbox · Updated");
        const resultText = resultForm.fields[0].description ?? "";
        assert(resultText.trim().length > 0, "result form has no result text");
        assert.doesNotMatch(resultText, /\d{4}-\d{2}-\d{2}T|ses_/);
        assert.match(
            resultText,
            /\b(items?|No items left) in (Review|Unread|Open actions|Saved|Archived|Snoozed|All)\b/,
        );
        await api(`${formPath}/${resultForm.id}/reply`, { answer: { status: "done" } });
        await until(
            () => listForms(subscribed),
            (fs) => fs.length === 0,
            "result dismissal",
        );
        const result = await until(
            all,
            (v) => v.rows.some((r) => r.id === target.id && r.edit === target.edit + 1),
            `mobile ${op} reflected in RPC`,
        );
        return result.rows.find((r) => r.id === target.id);
    }
    async function desktop(target, op, extra) {
        assert.deepEqual(await mutate(target, op, extra), { applied: true }, op);
        const next = (await all()).rows.find((r) => r.id === target.id);
        assert.equal(next.edit, target.edit + 1);
        return next;
    }
    assert.deepEqual(await mutate(secondRow, "read", { sessionID: unrelated }), { applied: false });
    assert.deepEqual(await mutate(secondRow, "snooze", { until: 1 }), { applied: false });
    assert.deepEqual(await mutate(secondRow, "resolve"), { applied: false });
    let b = await mobile(secondRow, "read");
    assert.equal(b.unread, false);
    assert.deepEqual(
        (await listView(subscribed, { filter: "unread" })).rows.map((r) => r.id),
        [row.id],
    );
    const cancelledAction = await actionFor(b.id);
    const cancelledConfirm = await confirmationFor(cancelledAction, "archive");
    assert.equal(cancelledConfirm.fields[0].key, "confirm");
    await api(`${formPath}/${cancelledConfirm.id}/reply`, { answer: { confirm: "cancel" } });
    await until(
        () => listForms(subscribed),
        (fs) => fs.length === 0,
        "confirmation cancel",
    );
    assert.deepEqual(
        (await all()).rows.find((r) => r.id === b.id),
        b,
        "cancelling a confirmation changed the item",
    );
    b = await desktop(b, "unread");
    assert.equal(b.unread, true);
    assert.deepEqual(await mutate(secondRow, "read"), { applied: false }, "old read replayed after undo");
    const obsolete = await actionFor(b.id);
    b = await desktop(b, "save");
    assert.equal(b.saved, true);
    await api(`${formPath}/${obsolete.id}/reply`, { answer: { action: "read" } }).catch(() => {});
    await waitRequestsQuiet();
    assert.deepEqual(
        (await all()).rows.find((r) => r.id === b.id),
        b,
    );
    b = await mobile(b, "unsave");
    assert.equal(b.saved, false);
    b = await mobile(b, "snooze");
    assert(b.snooze > Date.now());
    b = await desktop(b, "unsnooze");
    assert.equal(b.snooze, 0);
    b = await desktop(b, "archive");
    assert.equal(b.archived, true);
    b = await mobile(b, "restore");
    assert.equal(b.archived, false);
    const race = await Promise.all([mutate(b, "save"), mutate(b, "read")]);
    assert.equal(race.filter((r) => r.applied).length, 1, "concurrent edits of one snapshot both committed");
    await api(formPath, {
        title: "Real approval",
        fields: [{ type: "boolean", key: "confirm", title: "Confirm fixture", required: true }],
    });
    const [approval] = await listForms(subscribed);
    const pending = await until(all, (v) => v.rows.some((r) => r.action === "form"), "real pending request");
    const decision = pending.rows.find((r) => r.action === "form");
    const batch = (rows, op) => ({
        sessionID: subscribed,
        filter: "all",
        op,
        items: rows
            .filter((item) => item.unread === (op === "read"))
            .map(({ id, revision, edit }) => ({ id, revision, edit })),
    });
    const markRead = batch(pending.rows, "read");
    assert.deepEqual(await rpc("bulk", markRead), { applied: true });
    const read = await all();
    assert(read.rows.every((item) => !item.unread));
    assert.equal(read.rows.find((item) => item.id === decision.id).action, "form");
    const post = (input) => ({ ...input, items: input.items.map((item) => ({ ...item, edit: item.edit + 1 })) });
    const markUnread = batch(read.rows, "unread");
    assert.deepEqual(await rpc("bulk", markUnread), { applied: true });
    assert.deepEqual(await rpc("bulk", markRead), { applied: false });
    assert((await all()).rows.every((item) => item.unread));
    assert.deepEqual(await rpc("undoBulk", post(markRead)), { applied: false });
    assert.deepEqual(await rpc("undoBulk", post(markUnread)), { applied: true });
    assert.deepEqual(await rpc("undoBulk", post(markUnread)), { applied: false });
    const restored = await all();
    assert(restored.rows.every((item) => !item.unread));
    const currentDecision = restored.rows.find((item) => item.id === decision.id);
    assert.equal(currentDecision.action, "form");
    console.log(
        "Inbox: bulk read/unread and exact Undo retained the real pending form and rejected stale changes and replay.",
    );
    for (const op of ["resolve", "reopen"]) assert.deepEqual(await mutate(currentDecision, op), { applied: false });
    assert.deepEqual(
        (await listForms(subscribed)).map((f) => f.id),
        [approval.id],
    );
    await cancelForm(subscribed, approval.id);
    await until(all, (v) => v.rows.length === 2, "source cancellation");
    assert.equal(await waitRequestsQuiet(), noTurns);
    assert.deepEqual(await getMessages(subscribed), noTranscript);
    console.log(
        "Inbox trusted: command/forms ↔ RPC sync, B before A, undo, stale form and replay rejection, concurrent edits and genuine request isolation passed; zero extra provider calls or transcript changes.",
    );
    // Populate a second page through ordinary settled replies from the loopback stub.
    for (let i = 0; i < 19; i++) {
        const marker = `Page_${tag()}`;
        await promptAndWait(subscribed, marker, marker, "paging fixture");
    }
    const populated = await until(all, (v) => v.rows.length === 21, "21 captured replies");
    for (const item of populated.rows) if (!item.saved) await desktop(item, "save");
    const saved = () => listView(subscribed, { filter: "saved" });
    const beforePage = (await saved()).rows;
    assert.equal(beforePage.length, 21);
    const pageRequests = await waitRequestsQuiet();
    const pageTranscript = await getMessages(subscribed);
    const selection = await startInbox(subscribed, 5000, "saved");
    assert((await selection.completion).ok);
    async function choose(form, value, key) {
        const field = form.fields[0];
        assert(field.options.some((option) => option.value === value));
        assert.equal(field.default, undefined);
        await api(`${formPath}/${form.id}/reply`, { answer: { [field.key]: value } });
        const [next] = await until(
            () => listForms(subscribed),
            (fs) => fs.length === 1 && fs[0].id !== form.id && fs[0].fields[0].key === key,
            `page transition to ${key}`,
        );
        return next;
    }
    const later = await choose(selection.form, "page:next", "item");
    assert.match(later.fields[0].description, /19–21 of 21/);
    const earlier = await choose(later, "page:previous", "item");
    assert.deepEqual(
        earlier.fields[0].options.map((o) => o.value),
        selection.form.fields[0].options.map((o) => o.value),
    );
    const target = beforePage.at(-1);
    const itemForm = await choose(earlier, "page:next", "item");
    const action = await choose(itemForm, target.id, "action");
    const confirmPage = await choose(action, "unsave", "confirm");
    assert.deepEqual((await saved()).rows, beforePage);
    const resultPage = await choose(confirmPage, "confirm", "status");
    const resumed = await choose(resultPage, "back", "item");
    assert.equal(resumed.title, "Inbox · Saved");
    assert.deepEqual(
        resumed.fields[0].options.map((o) => o.value),
        beforePage.slice(0, -1).map((r) => r.id),
    );
    await cancelForm(subscribed, resumed.id);
    const afterPage = (await all()).rows.find((item) => item.id === target.id);
    assert.deepEqual(afterPage, { ...target, saved: false, edit: target.edit + 1 });
    assert.equal(await waitRequestsQuiet(), pageRequests);
    assert.deepEqual(await getMessages(subscribed), pageTranscript);
    console.log(
        "Inbox: 21 saved replies, forward/back, confirmed removal of the last item and return to Saved; no extra inference or transcript changes.",
    );

    // Phase 7: revoke by updating the isolated server's Inbox policy. Previews disappear and stay gone.
    await stop();
    await writeConfig(true);
    await start(true, [], [], undefined, trusted);
    assert.deepEqual(await mutate(b, "read"), { applied: false });
    const revoked = await listView(subscribed);
    assert.equal(revoked.enabled, false, "Revoked session is still enabled");
    assert.deepEqual(revoked.rows, [], "Revoked Inbox still lists items");
    assertNoLeak(revoked, [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A], "Revoked view");
    const revokedUnrelated = await listView(unrelated);
    assert.equal(revokedUnrelated.enabled, false);
    assert.deepEqual(revokedUnrelated.rows, []);
    assertNoLeak(revokedUnrelated, [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A], "Revoked unrelated view");

    const requestsBeforeRevokedCommand = await waitRequestsQuiet();
    const messagesBeforeRevokedCommand = (await getMessages(subscribed)).length;
    const revokedCommand = await startInbox(subscribed, 1500);
    if (revokedCommand.form) {
        assertNoLeak(revokedCommand.form, [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A], "Revoked Inbox form");
        await cancelForm(subscribed, revokedCommand.form.id);
        await until(
            () => listForms(subscribed),
            (forms) => forms.length === 0,
            "revoked Inbox form cancellation",
        );
    }
    const revokedSettled = await revokedCommand.completion;
    if (!revokedSettled.ok) {
        assertNoLeak(
            String(revokedSettled.error?.message ?? revokedSettled.error),
            [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A],
            "Revoked /inbox error",
        );
    }
    assert.equal(requests.length, requestsBeforeRevokedCommand, "Revoked /inbox triggered a model request");
    assert.equal(
        (await getMessages(subscribed)).length,
        messagesBeforeRevokedCommand,
        "Revoked /inbox changed the transcript",
    );

    // Re-enabling is a new opt-in: the revoked item must not resurrect from retained storage or history.
    await stop();
    await writeConfig(true);
    await start(true, [subscribed], [{ source: unrelated, event: "delivery" }]);
    const reenabled = await listView(subscribed);
    assert.equal(reenabled.enabled, true, "Re-enabled session is not subscribed");
    assert.deepEqual(reenabled.rows, [], "Revoked item resurrected after re-enabling");
    assertNoLeak(reenabled, [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A], "Re-enabled view");
    const afterReenable = await startInbox(subscribed, 2500);
    if (afterReenable.form) {
        assertNoLeak(
            afterReenable.form,
            [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A],
            "Re-enabled /inbox form",
        );
        await cancelForm(subscribed, afterReenable.form.id);
        await until(
            () => listForms(subscribed),
            (forms) => forms.length === 0,
            "re-enabled Inbox form cancellation",
        );
    }
    const afterReenableSettled = await afterReenable.completion;
    if (!afterReenableSettled.ok) {
        assertNoLeak(
            String(afterReenableSettled.error?.message ?? afterReenableSettled.error),
            [HISTORY, UNRELATED_HISTORY, UNRELATED_NEW, REPLY_A],
            "Re-enabled /inbox error",
        );
    }
    console.log(
        "Inbox: OpenCode captured one settled reply, excluded history and unrelated traffic; /inbox selection and cancellation made no model requests or transcript changes. Restart, revocation and re-enable passed.",
    );
    const secret = `HANDOFF_${tag()}`;
    async function submit(input, actor = unrelated, name = "inbox_handoff") {
        const marker = `Submit_${tag()}`;
        handoff = { marker, input, name };
        await promptAndWait(actor, marker, marker, "native handoff");
        assert.equal(handoff, undefined, "Host did not expose the native handoff tool");
        return listView(subscribed);
    }
    const update = { action: "submit", event: "delivery", version: 1, text: secret, manual: true };
    assert.deepEqual((await submit({ ...update, event: "not-granted" })).rows, []);
    const published = await submit(update);
    assert.equal(published.rows.length, 1);
    assert.equal(published.rows[0].action, "manual");
    assert.equal(published.rows[0].source, unrelated);
    assertNoLeak(published, [secret], "Native handoff");
    assert.deepEqual(await submit(update), published);
    const corrected = await submit({ ...update, version: 2, text: "Correction" });
    assert.equal(corrected.rows[0].revision, published.rows[0].revision + 1);
    assert.deepEqual((await submit({ action: "retract", event: "delivery", version: 3 })).rows, []);
    assert.equal(stubError, undefined, String(stubError));
    console.log(
        "Inbox: native source tool rejected an unauthorized event; grant, deduplication, correction and retraction passed.",
    );
    await stop();
    await start(true, [], [{ source: unrelated }], subscribed, trusted);
    assert.deepEqual((await submit({ ...update, version: 4 })).rows, []);
    const publish = { action: "publish", source: unrelated, event: update.event, version: 4 };
    assert.deepEqual((await submit(publish, unrelated, "inbox_curate")).rows, []);
    const curated = await submit(publish, subscribed, "inbox_curate");
    assert.equal(curated.rows.length, 1);
    assert.equal(curated.rows[0].kind, "highlight");
    assertNoLeak(curated, [secret], "Published handoff");
    const baseline = await waitRequestsQuiet();
    const history = await getMessages(subscribed);
    const closed = await mobile(curated.rows[0], "resolve");
    assert.equal(closed.resolved, true);
    assert.equal(closed.unread, true);
    const reopenedManual = await desktop(closed, "reopen");
    assert.equal(reopenedManual.action, "manual");
    assert.equal(await waitRequestsQuiet(), baseline);
    assert.deepEqual(await getMessages(subscribed), history);
    console.log(
        "Inbox trusted: mobile manual resolution and RPC reopen kept the item unread and made no inference or transcript changes.",
    );
    const open = await startInbox(subscribed);
    assert(open.form, "Coordinator should be able to review the highlight");
    await api(`session/${unrelated}`, undefined, "DELETE");
    await until(
        () => listView(subscribed),
        (view) => view.enabled && view.rows.length === 0,
        "source deletion",
    );
    await until(
        () => listForms(subscribed),
        (forms) => forms.length === 0,
        "withdraw stale coordinator form",
    );
    console.log(
        "Inbox: only the configured coordinator published the pending handoff; deleting the source removed the item.",
    );
    await stop();
    const options = {
        defaultFilter: "all",
        snoozeMinutes: 15,
        autoSubscribe: true,
        sessions: [subscribed],
        personal: trusted,
        enrollment: "current-location",
    };
    await writeConfig(true, options);
    await start(true, [], [], undefined, trusted);
    assert.equal((await all()).subscriptions, undefined);
    assert.deepEqual(await rpc("subscription", { sessionID: subscribed, op: "enable", revision: "fake" }), {
        applied: false,
    });
    assert.equal((await all()).enabled, false);
    await stop();
    const managed = () => start(true, [], [], undefined, trusted, "current-location");
    await managed();
    const beforeEnable = await all();
    assert.equal(beforeEnable.enabled, false);
    assert.equal(beforeEnable.subscriptions.autoSubscribe, false);
    assert.equal(beforeEnable.preferences.snoozeMinutes, 15);
    const oldSession = await createSession("Pre-existing");
    const subscription = async (op, target) => {
        const { revision } = (await all()).subscriptions;
        const input = { sessionID: subscribed, op, target, revision };
        assert.deepEqual(await rpc("subscription", input), { applied: true });
        assert.deepEqual(await rpc("subscription", input), { applied: false });
    };
    async function confirm(op, answer) {
        const { form, completion } = await startInbox(subscribed, 5000, op);
        assert(form, `Expected ${op} confirmation`);
        assert((await completion).ok);
        assert.equal(form.fields[0].key, "confirm");
        assert(form.fields[0].options.some((o) => o.value === answer));
        await api(`${formPath}/${form.id}/reply`, { answer: { confirm: answer } });
        if (answer === "cancel") {
            await until(
                () => listForms(subscribed),
                (fs) => fs.length === 0,
                "confirmation dismissed",
            );
            return;
        }
        const [result] = await until(
            () => listForms(subscribed),
            (fs) => fs.length === 1 && fs[0].fields[0].key === "status",
            "subscription result",
        );
        assert.match(result.title, /Subscription updated/);
        await api(`${formPath}/${result.id}/reply`, { answer: { status: "done" } });
        await until(
            () => listForms(subscribed),
            (fs) => fs.length === 0,
            "subscription result dismissed",
        );
    }
    const countBeforeEnrollment = await waitRequestsQuiet();
    const existingMessages = await getMessages(subscribed);
    await confirm("enable", "cancel");
    assert.equal((await all()).enabled, false);
    await confirm("enable", "enable");
    const enabled = await until(all, (v) => v.enabled, "mobile opt-in");
    assert.deepEqual(enabled.rows, [], "Backfilled historical items");
    await subscription("autoOn");
    assert.equal((await listView(oldSession)).enabled, false);
    const future = await createSession("After auto opt-in");
    await until(
        () => listView(future),
        (v) => v.enabled,
        "future-only auto enrollment",
    );
    await subscription("disable", future);
    await confirm("disable", "disable");
    await until(all, (v) => !v.enabled, "mobile opt-out");
    assert.equal(await waitRequestsQuiet(), countBeforeEnrollment);
    assert.deepEqual(await getMessages(subscribed), existingMessages);
    const pref = async (key, value) => {
        const view = await all();
        const input = { sessionID: subscribed, revision: view.preferences.revision, key, value };
        assert.deepEqual(await rpc("preferences", input), { applied: true });
        assert.deepEqual(await rpc("preferences", input), { applied: false });
        return (await all()).preferences;
    };
    assert.equal((await pref("snoozeMinutes", 240)).sources.snoozeMinutes, "ui");
    await stop();
    await writeConfig(true, { defaultFilter: "saved", snoozeMinutes: 60 });
    await managed();
    const afterReload = await all();
    assert.equal(afterReload.enabled, false);
    assert.equal(afterReload.subscriptions.autoSubscribe, true);
    assert(afterReload.subscriptions.excluded.includes(future));
    assert.equal(afterReload.preferences.defaultFilter, "saved");
    assert.equal(afterReload.preferences.snoozeMinutes, 240);
    assert.equal((await pref("snoozeMinutes")).snoozeMinutes, 60);
    await pref("defaultFilter", "all");
    assert.equal((await pref("all")).defaultFilter, "saved");
    await subscription("autoOff");
    await subscription("enable", subscribed);
    assert.deepEqual((await all()).rows, []);
    console.log(
        "Inbox: mobile enrollment, cancellation, exclusion, central controls, future-only autoSubscribe, project option isolation, changed defaults and individual/all resets passed.",
    );
    await stop();
    await writeConfig(false);
    await start(false, [], [], undefined, "private-file");
    const privateDir = join(root, ".config", "opencode", "inbox");
    await mkdir(privateDir, { recursive: true, mode: 0o700 });
    const fresh = await createSession("Only authorized session");
    const directory = (await api(`session/${fresh}`)).data.location.directory;
    await writeFile(
        join(privateDir, "policy.json"),
        JSON.stringify({ directory, review: "session-references", personal: trusted, sessions: [fresh] }),
        { mode: 0o600 },
    );
    await writeFile(join(root, "opencode.jsonc"), JSON.stringify({ plugins: [standalone] }));
    await until(
        () => api("command"),
        (res) => res.data.some((c) => c.name === "inbox"),
        "hot-loaded command",
    );
    const active = await listView(fresh);
    assert.equal(active.enabled, true);
    assert.equal(active.writable, true);
    assert.equal(active.subscriptions, undefined);
    assert.deepEqual(active.rows, []);
    assert.equal((await all()).enabled, false);
    const callsBeforeStatus = await waitRequestsQuiet();
    const statusCases = [
        [fresh, "enable", /already enabled/i],
        [fresh, "enable", /already enabled/i],
        [fresh, "", /no items/i],
        [fresh, "all", /no items/i],
        [fresh, "disable", /managed|unavailable/i],
        [oldSession, "enable", /managed|unavailable/i],
        [oldSession, "", /not enabled/i],
        [oldSession, "all", /not enabled/i],
    ];
    const statuses = [];
    for (const [id, text, expected] of statusCases) {
        const { form, completion } = await startInbox(id, 1500, text);
        const result = await completion;
        if (!result.ok) {
            statuses.push(String(result.error).match(/:\s+(\d{3})/)?.[1] ?? "failed");
            continue;
        }
        assert.match(form.title, expected);
        assert.equal(form.fields[0].key, "status");
        await api(`session/${id}/form/${form.id}/reply`, { answer: { status: "done" } });
        statuses.push("OK");
    }
    console.log(
        "Inbox: enable twice, empty default/all, locked disable, unauthorized enable/default/all:",
        statuses.join(", "),
    );
    assert(statuses.every((s) => s === "OK"));
    assert.equal(await waitRequestsQuiet(), callsBeforeStatus);
    assert.deepEqual(await listView(fresh), active);
    assert.equal((await listView(oldSession)).enabled, false);
    assert.deepEqual(await getMessages(fresh), []);
    console.log("Inbox: private operator file, project hot load, single-session trusted opt-in passed.");
} catch (error) {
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
    if (gate) {
        gate.release?.();
        gate.opened?.();
        gate = undefined;
    }
    await stop();
    stub.closeAllConnections();
    stub.close();
    await rm(root, { force: true, recursive: true });
}
