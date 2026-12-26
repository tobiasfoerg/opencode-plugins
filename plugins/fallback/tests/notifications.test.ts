import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { format, parseRef } from "../src/lib/chains.ts";
import { notifications } from "../src/lib/notify.ts";
import { openServer, paths } from "./plugin-host.ts";
import { pending } from "./pending-retry.ts";

type Synthetic = { id?: string; sessionID: string; resume?: boolean; text: string; description?: string };
type Event = { id?: string; type: string; created?: number; location?: unknown; data: Record<string, unknown> };

async function flush() {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
}

function notificationHarness(sessions: Record<string, Record<string, unknown>>) {
    const location = { directory: "/scope", project: { id: "project" } };
    const controller = new AbortController();
    const stream = new TransformStream<Event, Event>();
    const writer = stream.writable.getWriter();
    const sent: Synthetic[] = [];
    const ids = new Map<string, Synthetic>();
    const ctx = {
        location,
        session: {
            async get({ sessionID }: { sessionID: string }) {
                const info = sessions[sessionID];
                if (!info) throw new Error("No session");
                return { id: sessionID, agent: "build", location, projectID: "project", ...info };
            },
            async synthetic(input: Synthetic) {
                if (input.id && ids.has(input.id)) return structuredClone(ids.get(input.id));
                if (input.id) ids.set(input.id, structuredClone(input));
                sent.push(structuredClone(input));
                return structuredClone(input);
            },
        },
        event: {
            subscribe({ signal }: { signal: AbortSignal }) {
                signal.addEventListener("abort", () => void writer.close().catch(() => {}), { once: true });
                return stream.readable;
            },
        },
    };
    const api = notifications(ctx as unknown as Parameters<typeof notifications>[0], controller.signal);
    const watching = api.watch().catch(() => {});
    async function push(event: Event) {
        await writer.write(event);
        await flush();
    }
    return { api, sent, push, controller, watching, location };
}

test("a verified fallback success posts one sanitized in-session message and no parent notice", async () => {
    const h = notificationHarness({
        s: { parentID: "parent" },
        parent: {},
    });
    try {
        h.api.turn("s", "prompt-1");
        h.api.switched({
            sessionID: "s",
            agent: "build",
            from: "openai/gpt-6.2-sol",
            to: "opencode-go/deepseek-v4.1-flash#high",
            reason: "ChatGPT usage limit reached",
        });
        await h.push({
            id: "step-a",
            type: "session.step.started",
            data: { sessionID: "s", agent: "other", model: parseRef("openai/gpt-6.2-sol"), assistantMessageID: "m1" },
        });
        await h.push({
            id: "step-b",
            type: "session.step.started",
            data: {
                sessionID: "s",
                agent: "build",
                model: parseRef("opencode-go/deepseek-v4.1-flash#high"),
                assistantMessageID: "m1",
            },
        });
        await h.push({
            id: "end-1",
            type: "session.step.ended",
            data: { sessionID: "s", assistantMessageID: "m1", finish: "stop" },
        });
        assert.equal(h.sent.length, 0);
        await h.push({ id: "exec-1", type: "session.execution.succeeded", data: { sessionID: "s" } });
        assert.equal(h.sent.length, 1);
        const [notice] = h.sent;
        assert.equal(notice.sessionID, "s");
        assert.equal(notice.resume, false);
        assert.equal(notice.text, "Automatic fallback succeeded. No action required.");
        assert.match(notice.description ?? "", /openai\/gpt-6\.2-sol → opencode-go\/deepseek-v4\.1-flash#high/);
        assert.match(notice.description ?? "", /ChatGPT usage limit reached/);
        assert.doesNotMatch(JSON.stringify(notice), /raw-fixture|secret|private/);
        // Replaying the terminal event after settlement cannot duplicate the notice.
        await h.push({ id: "exec-1", type: "session.execution.succeeded", data: { sessionID: "s" } });
        assert.equal(h.sent.length, 1);
    } finally {
        h.controller.abort();
        await h.watching;
    }
});

test("normal success, failed backup and rejected scope never post a success notice", async () => {
    const h = notificationHarness({ s: {}, cross: { location: { directory: "/other" } } });
    try {
        // No automatic switch was registered.
        await h.push({
            id: "s1",
            type: "session.step.started",
            data: { sessionID: "s", agent: "build", model: parseRef("a/one"), assistantMessageID: "m1" },
        });
        await h.push({
            id: "e1",
            type: "session.step.ended",
            data: { sessionID: "s", assistantMessageID: "m1", finish: "stop" },
        });
        await h.push({ id: "x1", type: "session.execution.succeeded", data: { sessionID: "s" } });
        assert.equal(h.sent.length, 0);

        h.api.switched({ sessionID: "s", agent: "build", from: "a/one", to: "b/two", reason: "Quota exceeded" });
        await h.push({
            id: "s2",
            type: "session.step.started",
            data: { sessionID: "s", agent: "build", model: parseRef("b/two"), assistantMessageID: "m2" },
        });
        await h.push({ id: "f2", type: "session.step.failed", data: { sessionID: "s", assistantMessageID: "m2" } });
        await h.push({ id: "x2", type: "session.execution.failed", data: { sessionID: "s" } });
        assert.equal(h.sent.length, 0);

        h.api.switched({ sessionID: "cross", agent: "build", from: "a/one", to: "b/two", reason: "Quota exceeded" });
        await h.push({
            id: "s3",
            type: "session.step.started",
            location: { directory: "/other" },
            data: { sessionID: "cross", agent: "build", model: parseRef("b/two"), assistantMessageID: "m3" },
        });
        await h.push({
            id: "e3",
            type: "session.step.ended",
            location: { directory: "/other" },
            data: { sessionID: "cross", assistantMessageID: "m3", finish: "stop" },
        });
        await h.push({
            id: "x3",
            type: "session.execution.succeeded",
            location: { directory: "/other" },
            data: { sessionID: "cross" },
        });
        assert.equal(h.sent.length, 0);
    } finally {
        h.controller.abort();
        await h.watching;
    }
});

test("exhaustion posts once per turn and notifies only verified same-scope non-fork parents", async () => {
    const h = notificationHarness({
        child: { agent: "helper", parentID: "parent" },
        parent: { agent: "build" },
        nested: { agent: "simple", parentID: "child" },
        missing: { parentID: "absent" },
        fork: { parentID: "parent", fork: { reason: "fork" } },
        cross: { parentID: "foreign" },
        foreign: { location: { directory: "/elsewhere" } },
        outside: { projectID: "other", parentID: "other-parent" },
        "other-parent": { projectID: "other" },
    });
    try {
        h.api.turn("child", "prompt-child");
        const input = {
            sessionID: "child",
            reason: "ChatGPT usage limit reached",
            kind: "exhausted" as const,
            model: "openai/gpt-6.2-sol",
        };
        await h.api.blocked(input);
        await h.api.blocked(input);
        let childMessages = h.sent.filter((message) => message.sessionID === "child");
        let parentMessages = h.sent.filter((message) => message.sessionID === "parent");
        assert.equal(childMessages.length, 1);
        assert.equal(parentMessages.length, 1);
        assert.equal(childMessages[0].resume, false);
        assert.match(childMessages[0].description ?? "", /Fallback exhausted for helper/);
        assert.match(childMessages[0].description ?? "", /ChatGPT usage limit reached/);
        assert.match(parentMessages[0].description ?? "", /Child session child/);
        assert.match(parentMessages[0].description ?? "", /Open that session/);
        assert.doesNotMatch(JSON.stringify(h.sent), /raw-fixture|secret|private/);

        // A new genuine prompt starts a new turn key and can notify again.
        h.api.turn("child", "prompt-child-2");
        await h.api.blocked(input);
        childMessages = h.sent.filter((message) => message.sessionID === "child");
        parentMessages = h.sent.filter((message) => message.sessionID === "parent");
        assert.equal(childMessages.length, 2);
        assert.equal(parentMessages.length, 2);

        // Nested child routes notify only its direct verified non-fork parent.
        await h.api.blocked({ sessionID: "nested", reason: "Quota exceeded", kind: "exhausted" });
        assert.equal(h.sent.filter((message) => message.sessionID === "nested").length, 1);
        assert.equal(h.sent.filter((message) => message.sessionID === "child").length, 3);
        assert.equal(h.sent.filter((message) => message.sessionID === "parent").length, 2);

        // Missing, fork, cross-scope and foreign-project parents receive nothing.
        for (const id of ["missing", "fork", "cross"]) {
            await h.api.blocked({ sessionID: id, reason: "Provider unavailable", kind: "no-chain", eventID: id });
            assert.equal(h.sent.filter((message) => message.sessionID === id).length, 1);
        }
        await h.api.blocked({
            sessionID: "outside",
            reason: "Provider unavailable",
            kind: "no-chain",
            eventID: "outside",
        });
        assert.equal(h.sent.filter((message) => message.sessionID === "outside").length, 0);
        for (const id of ["absent", "foreign", "other-parent"]) {
            assert.equal(h.sent.filter((message) => message.sessionID === id).length, 0);
        }

        const before = h.sent.length;
        h.controller.abort();
        await h.watching;
        await h.api.blocked({ sessionID: "child", reason: "Quota exceeded", eventID: "after-abort" });
        assert.equal(h.sent.length, before);
    } finally {
        h.controller.abort();
        await h.watching;
    }
});

test("notifications wait for idle terminals instead of entering an active turn", async () => {
    const h = notificationHarness({
        child: { agent: "helper", parentID: "parent" },
        parent: { agent: "build" },
    });
    try {
        h.api.turn("child", "prompt-active");
        await h.push({ id: "start-child", type: "session.execution.started", data: { sessionID: "child" } });
        await h.api.blocked({ sessionID: "child", reason: "Quota exceeded", kind: "exhausted" });
        assert.equal(h.sent.length, 0);
        await h.push({ id: "end-child", type: "session.execution.failed", data: { sessionID: "child" } });
        assert.equal(h.sent.length, 2);

        await h.push({ id: "start-parent", type: "session.execution.started", data: { sessionID: "parent" } });
        h.api.turn("child", "prompt-next");
        await h.api.blocked({ sessionID: "child", reason: "ChatGPT usage limit reached", kind: "exhausted" });
        assert.equal(h.sent.filter((message) => message.sessionID === "child").length, 2);
        assert.equal(h.sent.filter((message) => message.sessionID === "parent").length, 1);
        await h.push({ id: "end-parent", type: "session.execution.succeeded", data: { sessionID: "parent" } });
        assert.equal(h.sent.filter((message) => message.sessionID === "parent").length, 2);
    } finally {
        h.controller.abort();
        await h.watching;
    }
});

test("routing notifications integrate with success, multi-hop exhaustion, manual changes and parent alerts", async () => {
    const app = await openServer();
    try {
        app.sessions.parent = { agent: "general" };
        app.sessions.s = { agent: "general", parentID: "parent" };
        const first = await app.prompt("s", "general");
        assert(first);
        const retry = await app.failEvent(
            first,
            { retry: true, delay: 500 },
            {
                status: 200,
                type: "provider.chatgpt-limit",
                message: "Subscription Sharing usage limit raw-secret-body",
            },
        );
        assert.deepEqual(retry.decision, { retry: true, delay: 0 });
        assert.equal(app.messages.length, 0, "switch itself is not a verified success");
        const backup = await app.request("s");
        assert.equal(format(backup.model), paths.general[1]);
        await app.emit("session.step.started", {
            sessionID: "s",
            agent: "general",
            model: backup.model,
            assistantMessageID: "m1",
        });
        await app.emit("session.step.ended", {
            sessionID: "s",
            assistantMessageID: "m1",
            finish: "stop",
        });
        await app.emit("session.execution.succeeded", { sessionID: "s", id: "exec-success" });
        assert.equal(app.messages.length, 1);
        const success = app.messages[0];
        assert.equal(success.sessionID, "s");
        assert.equal(success.resume, false);
        assert.match(
            success.description ?? "",
            /opencode-go\/deepseek-v4\.1-flash#high → opencode\/deepseek-v4\.1-flash-free#high/,
        );
        assert.match(success.description ?? "", /ChatGPT usage limit reached/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret-body|Subscription Sharing/);

        // Replaying the same execution terminal does not duplicate the notice.
        await app.emit("session.execution.succeeded", { sessionID: "s", id: "exec-success" });
        assert.equal(app.messages.length, 1);
        // Successful intermediate fallback never notifies the parent.
        assert.equal(app.messages.filter((message) => message.sessionID === "parent").length, 0);

        // A normal successful request and manual model changes stay quiet.
        const normal = await app.prompt("n", "otherFree");
        assert(normal);
        await app.emit("session.step.started", {
            sessionID: "n",
            agent: "otherFree",
            model: normal.model,
            assistantMessageID: "mn",
        });
        await app.emit("session.step.ended", { sessionID: "n", assistantMessageID: "mn", finish: "stop" });
        await app.emit("session.execution.succeeded", { sessionID: "n", id: "exec-normal" });
        await app.pin("n", parseRef(paths.otherFree[1]));
        assert.equal(app.messages.length, 1);
    } finally {
        await app.close();
    }
});

test("multi-hop exhaustion posts once to session and parent without raw payloads", async () => {
    const app = await openServer();
    try {
        app.sessions.parent = { agent: "general" };
        app.sessions.s = { agent: "general", parentID: "parent" };
        const a = await app.prompt("s", "general");
        assert(a);
        assert.equal(await app.fail(a, undefined, { status: 429 }), true);
        const b = await app.request("s");
        assert.equal(format(b.model), paths.general[1]);
        assert.equal(await app.fail(b, undefined, { status: 503, type: "provider.internal" }), true);
        const c = await app.request("s");
        assert.equal(format(c.model), paths.general[2]);
        const failure = {
            status: 200,
            type: "provider.chatgpt-limit",
            message: "Subscription Sharing usage limit raw-secret-body",
        };
        const exhausted = await app.failEvent(c, { retry: true, delay: 500 }, failure);
        assert.deepEqual(exhausted.decision, { retry: false });
        // Terminal delivery is deferred and the retry hook is idempotent before it arrives.
        assert.equal(app.messages.length, 0);
        await app.failEvent(c, { retry: true, delay: 500 }, failure);
        await app.emit("session.execution.failed", {
            sessionID: "s",
            error: { type: "provider.chatgpt-limit", message: "raw-secret-body" },
        });
        const sessionMessages = () => app.messages.filter((message) => message.sessionID === "s");
        const parentMessages = () => app.messages.filter((message) => message.sessionID === "parent");
        assert.equal(sessionMessages().length, 1);
        assert.equal(parentMessages().length, 1);
        assert.match(sessionMessages()[0].description ?? "", /Fallback exhausted for general/);
        assert.match(sessionMessages()[0].description ?? "", /ChatGPT usage limit reached/);
        assert.match(parentMessages()[0].description ?? "", /Child session s/);
        assert.match(sessionMessages()[0].description ?? "", /Check \/fallback explain/);
        assert.match(parentMessages()[0].description ?? "", /Open that session and run \/fallback explain/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret-body|Subscription Sharing/);
        assert(app.messages.every((message) => message.resume === false));

        // Replaying the terminal event cannot duplicate the notice.
        await app.emit("session.execution.failed", { sessionID: "s", error: { type: "provider.chatgpt-limit" } });
        assert.equal(sessionMessages().length, 1);
        assert.equal(parentMessages().length, 1);
    } finally {
        await app.close();
    }
});

test("blocked prompt, revoked backup and no-chain retry post durable notices", async () => {
    const app = await openServer();
    try {
        app.sessions.parent = { agent: "general" };
        app.sessions.s = { agent: "general", parentID: "parent" };
        const a = await app.prompt("s", "general");
        assert(a);
        assert.equal(await app.fail(a), true);
        const b = await app.request("s");
        assert.equal(await app.fail(b), true);
        const c = await app.request("s");
        assert.equal(await app.fail(c), false);
        await app.emit("session.execution.failed", { sessionID: "s", error: { type: "fixture" } });
        assert.equal(await app.prompt("s", "general"), null);
        const sessionMessages = app.messages.filter((message) => message.sessionID === "s");
        assert.equal(sessionMessages.length, 2);
        assert.match(sessionMessages[0].description ?? "", /Fallback exhausted for general/);
        assert.match(
            sessionMessages[1].description ?? "",
            /Fallback blocked this request for general: All eligible models are cooling down/,
        );
        assert.equal(app.messages.filter((message) => message.sessionID === "parent").length, 2);
    } finally {
        await app.close();
    }

    const { app: revoked, backup, revoke } = await pending();
    try {
        await revoke(true);
        assert.equal(await revoked.fail(backup, { retry: true, delay: 500 }), false);
        await revoked.emit("session.execution.failed", { sessionID: "s", error: { type: "fixture" } });
        const notice = revoked.messages.find((message) => message.sessionID === "s");
        assert(notice);
        assert.match(notice.description ?? "", /Fallback stopped for general/);
        assert.match(notice.description ?? "", /No usable fallback chain/);
        assert.match(notice.description ?? "", /Check \/fallback show/);
        assert.doesNotMatch(JSON.stringify(revoked.messages), /raw-fixture/);
    } finally {
        await revoked.close();
    }
});

test("revoked backup selection posts one blocked notice without looping", async () => {
    const { app, revoke } = await pending();
    try {
        await revoke(true);
        await assert.rejects(app.request("s"), /Fallback selection changed/);
        await assert.rejects(app.request("s"), /Fallback selection changed/);
        await app.emit("session.execution.failed", {
            sessionID: "s",
            error: { type: "provider.no-route" },
        });
        const messages = app.messages.filter((message) => message.sessionID === "s");
        assert.equal(messages.length, 1);
        assert.match(messages[0].description ?? "", /Fallback blocked this request for general/);
        assert.match(messages[0].description ?? "", /Retry with the updated settings/);
    } finally {
        await app.close();
    }
});

test("notifications stay synthetic and non-waking so Inbox excludes their turns", async () => {
    const app = await openServer();
    try {
        app.sessions.s = { agent: "general" };
        const a = await app.prompt("s", "general");
        assert(a);
        assert.equal(await app.fail(a), true);
        const b = await app.request("s");
        assert(b);
        assert.equal(await app.fail(b), true);
        const c = await app.request("s");
        assert(c);
        assert.equal(await app.fail(c), false);
        await app.emit("session.execution.failed", { sessionID: "s", error: { type: "fixture" } });
        const notice = app.messages.find((message) => message.sessionID === "s");
        assert(notice);
        // Inbox reply capture excludes synthetic-origin turns. Every notice is
        // admitted through session.synthetic with resume:false, never as user input.
        assert.equal(notice.type, "synthetic");
        assert.equal(notice.resume, false);
        assert.equal(
            notice.text,
            "Fallback could not route this request. Check the session notice or Fallback settings.",
        );
        assert(app.messages.every((message) => message.type === "synthetic" && message.resume === false));
        // Notification delivery does not mutate the selected route or trigger requests.
        assert.equal(format((await app.request("s")).model), paths.general[2]);
        assert.equal(app.messages.length, 1);
    } finally {
        await app.close();
    }
});

test("OpenAI insufficient credits -> verified OpenCode Go fallback posts one sanitized notice without a cooldown", async () => {
    const app = await openServer();
    try {
        const before = await app.rpc.read();
        assert(!("error" in before));
        const config = structuredClone(before.config);
        config.agents.otherFree = ["openai/gpt-6.2-sol", "opencode-go/deepseek-v4.1-flash#high"];
        assert(!("error" in (await app.rpc.save({ revision: before.revision, config }))));
        app.sessions.s = { agent: "otherFree", model: parseRef("openai/gpt-6.2-sol") };
        const sol = await app.prompt("s", "otherFree");
        assert(sol);
        const retry = await app.failEvent(
            sol,
            { retry: true, delay: 500 },
            { status: 402, type: "provider.unknown", code: "insufficient_quota", message: "raw-secret-account" },
        );
        assert.deepEqual(retry.decision, { retry: true, delay: 0 });
        assert.equal(app.messages.length, 0);
        const go = await app.request("s");
        assert.equal(format(go.model), "opencode-go/deepseek-v4.1-flash#high");
        const status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, "opencode-go/deepseek-v4.1-flash#high");
        assert.equal(status.preferred, "openai/gpt-6.2-sol");
        assert.deepEqual(status.cooldowns, {});
        await app.emit("session.step.started", {
            sessionID: "s",
            agent: "otherFree",
            model: go.model,
            assistantMessageID: "m-go",
        });
        await app.emit("session.step.ended", { sessionID: "s", assistantMessageID: "m-go", finish: "stop" });
        await app.emit("session.execution.succeeded", { sessionID: "s", id: "exec-billing-go" });
        assert.equal(app.messages.length, 1);
        const notice = app.messages[0];
        assert.equal(notice.sessionID, "s");
        assert.equal(notice.resume, false);
        assert.match(notice.description ?? "", /openai\/gpt-6\.2-sol → opencode-go\/deepseek-v4\.1-flash#high/);
        assert.match(notice.description ?? "", /Insufficient credits/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret-account|private-account/);
    } finally {
        await app.close();
    }
});

test("OpenAI → Go (no credits) → catch-all free success posts one sanitized notice", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const before = await app.rpc.read();
        assert(!("error" in before));
        const config = structuredClone(before.config);
        config.patterns = {
            ...config.patterns,
            "openai/*": [paths.general[0]],
            "*/*": [paths.general[1]],
        };
        const saved = await app.rpc.save({ revision: before.revision, config });
        assert(!("error" in saved));
        app.sessions.parent = { agent: "general" };
        app.sessions.s = { agent: "otherFree", model: parseRef("openai/gpt-6.2-sol"), parentID: "parent" };
        const sol = await app.prompt("s", "otherFree");
        assert(sol);
        const first = await app.failEvent(
            sol,
            { retry: true, delay: 500 },
            {
                status: 200,
                type: "provider.chatgpt-limit",
                message: "Subscription Sharing usage limit raw-secret-body",
            },
        );
        assert.deepEqual(first.decision, { retry: true, delay: 0 });
        const go = await app.request("s");
        assert.equal(format(go.model), paths.general[0]);
        const second = await app.failEvent(
            go,
            { retry: true, delay: 500 },
            { status: 402, type: "provider.unknown", code: "insufficient_quota", message: "raw-secret-credit" },
        );
        assert.deepEqual(second.decision, { retry: true, delay: 0 });
        const free = await app.request("s");
        assert.equal(format(free.model), paths.general[1]);
        const status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.rule, "pattern:openai/*");
        assert.deepEqual(status.chain, ["openai/gpt-6.2-sol", ...paths.general.slice(0, 2)]);
        assert.equal(status.selected, paths.general[1]);
        assert.equal(status.preferred, "openai/gpt-6.2-sol");
        assert.equal(status.lastFailure?.model, paths.general[0]);
        assert.equal(status.lastFailure?.reason, "Insufficient credits");
        assert.deepEqual(status.attempted, [
            "openai/gpt-6.2-sol",
            "opencode-go/deepseek-v4.1-flash",
            "opencode/deepseek-v4.1-flash-free",
        ]);
        const stored = structuredClone(data.get("route/s")) as {
            routes: { provider: string; source?: string; preferred: string }[];
        };
        const route = stored.routes.find((item) => item.source === "openai/gpt-6.2-sol");
        assert(route);
        assert.equal(route.provider, "openai");
        assert.equal(route.preferred, "openai/gpt-6.2-sol");

        assert.equal(app.messages.length, 0);
        await app.emit("session.step.started", {
            sessionID: "s",
            agent: "otherFree",
            model: free.model,
            assistantMessageID: "m1",
        });
        await app.emit("session.step.ended", { sessionID: "s", assistantMessageID: "m1", finish: "stop" });
        await app.emit("session.execution.succeeded", { sessionID: "s", id: "exec-catchall" });
        assert.equal(app.messages.length, 1);
        const notice = app.messages[0];
        assert.equal(notice.sessionID, "s");
        assert.match(
            notice.description ?? "",
            /opencode-go\/deepseek-v4\.1-flash#high → opencode\/deepseek-v4\.1-flash-free#high/,
        );
        assert.match(notice.description ?? "", /Insufficient credits/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret|Subscription Sharing/);
        assert.equal(app.messages.filter((message) => message.sessionID === "parent").length, 0);
    } finally {
        await app.close();
    }
});

test("OpenAI → Go (no credits) → catch-all free failure exhausts without revisits and notifies", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const before = await app.rpc.read();
        assert(!("error" in before));
        const config = structuredClone(before.config);
        config.patterns = {
            ...config.patterns,
            "openai/*": [paths.general[0]],
            "*/*": [paths.general[1]],
        };
        assert(!("error" in (await app.rpc.save({ revision: before.revision, config }))));
        app.sessions.parent = { agent: "general" };
        app.sessions.s = { agent: "otherFree", model: parseRef("openai/gpt-6.2-sol"), parentID: "parent" };
        const sol = await app.prompt("s", "otherFree");
        assert(sol);
        assert.equal(
            await app.fail(sol, undefined, {
                status: 200,
                type: "provider.chatgpt-limit",
                message: "usage limit raw-secret-body",
            }),
            true,
        );
        const go = await app.request("s");
        assert.equal(format(go.model), paths.general[0]);
        assert.equal(
            await app.fail(go, undefined, {
                status: 402,
                type: "provider.unknown",
                code: "insufficient_quota",
                message: "raw-secret-credit",
            }),
            true,
        );
        const free = await app.request("s");
        assert.equal(format(free.model), paths.general[1]);
        // Expire every cooldown mid-turn; attempted history must still prevent revisits.
        const stored = structuredClone(data.get("route/s")) as {
            routes: { failed: Record<string, number> }[];
        };
        for (const route of stored.routes) {
            route.failed = Object.fromEntries(Object.entries(route.failed).map(([ref]) => [ref, Date.now() - 1000]));
        }
        data.set("route/s", stored);
        const failure = { status: 429, type: "provider.free-limit", message: "Free usage limit raw-secret-free" };
        assert.equal(await app.fail(free, undefined, failure), false);
        assert.equal(await app.fail(free, undefined, failure), false);
        assert.equal(app.messages.length, 0);
        await app.emit("session.execution.failed", { sessionID: "s", error: failure });
        const sessionMessages = app.messages.filter((message) => message.sessionID === "s");
        const parentMessages = app.messages.filter((message) => message.sessionID === "parent");
        assert.equal(sessionMessages.length, 1);
        assert.equal(parentMessages.length, 1);
        assert.match(
            sessionMessages[0].description ?? "",
            /Fallback exhausted for otherFree: Free usage limit reached/,
        );
        assert.match(parentMessages[0].description ?? "", /Child session s .*fallback exhausted/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret|Subscription Sharing/);
        const status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, paths.general[1]);
        assert.equal(status.rule, "pattern:openai/*");
        assert.deepEqual(status.attempted, [
            "openai/gpt-6.2-sol",
            "opencode-go/deepseek-v4.1-flash",
            "opencode/deepseek-v4.1-flash-free",
        ]);
        assert(format((await app.request("s")).model) === paths.general[1]);
        // Terminal replay cannot duplicate the notification.
        await app.emit("session.execution.failed", { sessionID: "s", error: failure });
        assert.equal(app.messages.filter((message) => message.sessionID === "s").length, 1);
        assert.equal(app.messages.filter((message) => message.sessionID === "parent").length, 1);
    } finally {
        await app.close();
    }
});
