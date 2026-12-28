import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { Plugin } from "@opencode/plugin";
import { capture, type Sink } from "../src/lib/capture.ts";
import { applyRevert, type RevertProof } from "../src/lib/revert.ts";
import { emptyState } from "../src/lib/store.ts";
import { put } from "../src/lib/attention.ts";
import type { Entry } from "../src/lib/types.ts";

type RawEvent = {
    type: string;
    created: number;
    data: Record<string, unknown>;
    durable?: { aggregateID?: string; seq?: unknown; version?: number };
};
type PendingPermission = { id: string; sessionID?: string };

function event(type: string, created: number, data: Record<string, unknown>, durable?: RawEvent["durable"]): RawEvent {
    return { type, created, data, ...(durable === undefined ? {} : { durable }) };
}

function seqEvent(
    type: string,
    created: number,
    data: Record<string, unknown>,
    seq: number,
    aggregateID = String(data.sessionID),
): RawEvent {
    return event(type, created, data, { aggregateID, seq, version: 1 });
}

function fakeStream() {
    const queue: Array<{ event: RawEvent; call: number; yielded: boolean }> = [];
    const listeners = new Set<() => void>();
    let wake: (() => void) | undefined;
    let ended = false;
    let failure: unknown;
    let calls = 0;

    const notify = () => {
        for (const listener of Array.from(listeners)) listener();
        listeners.clear();
    };
    const changed = () =>
        new Promise<void>((resolve) => {
            listeners.add(resolve);
        });

    const iterable: AsyncIterable<RawEvent> = {
        [Symbol.asyncIterator]() {
            return {
                async next() {
                    const call = ++calls;
                    notify();
                    while (!queue.length && !ended && failure === undefined) {
                        await new Promise<void>((resolve) => {
                            wake = resolve;
                        });
                        wake = undefined;
                    }
                    if (!queue.length && failure !== undefined) {
                        const error = failure;
                        failure = undefined;
                        ended = true;
                        notify();
                        throw error;
                    }
                    if (!queue.length) return { done: true as const, value: undefined };
                    const item = queue.shift()!;
                    item.call = call;
                    item.yielded = true;
                    notify();
                    return { done: false as const, value: item.event };
                },
                async return() {
                    ended = true;
                    wake?.();
                    wake = undefined;
                    notify();
                    return { done: true as const, value: undefined };
                },
            };
        },
    };

    return {
        iterable,
        async push(next: RawEvent) {
            const item = { event: next, call: -1, yielded: false };
            queue.push(item);
            wake?.();
            wake = undefined;
            notify();
            while (!(item.yielded && calls > item.call)) await changed();
        },
        end() {
            ended = true;
            wake?.();
            wake = undefined;
            notify();
        },
        fail(error: unknown) {
            failure = error;
            wake?.();
            wake = undefined;
            notify();
        },
    };
}

function harness(
    options: {
        location?: Record<string, unknown>;
        subscribed?: (source: string, at: number) => boolean | number;
        knownReply?: Sink["knownReply"];
        permissionList?: (sessionID: string) => Promise<PendingPermission[]>;
        output?: () => Promise<{ previewReplies: boolean; maxPreviewLength: number }>;
    } = {},
) {
    const controller = new AbortController();
    const stream = fakeStream();
    const puts: Entry[] = [];
    const settles: Array<{ source: string; kind: "permission" | "form"; id: string }> = [];
    const deleted: string[] = [];
    const reverted: Array<{ source: string; message: string; proof?: RevertProof }> = [];
    const subscribed: Array<{ source: string; at: number }> = [];
    let gaps = 0;
    let permissionLists = 0;
    let requestedTypes: readonly string[] | undefined;
    const location = options.location ?? {
        directory: "/work",
        project: { id: "project", directory: "/work", canonical: "/work" },
    };
    const ctx = {
        location,
        event: {
            subscribe(input: { types?: readonly string[]; signal?: AbortSignal }) {
                requestedTypes = input.types;
                input.signal?.addEventListener("abort", () => stream.end(), { once: true });
                if (input.signal?.aborted) stream.end();
                return stream.iterable as never;
            },
        },
        permission: {
            async list({ sessionID }: { sessionID: string }) {
                permissionLists++;
                return options.permissionList ? options.permissionList(sessionID) : [];
            },
        },
    } as unknown as Plugin.Context;
    const anchors = new Map<string, string>();
    const sink: Sink = {
        knownReply: options.knownReply,
        async subscribed(source, at) {
            subscribed.push({ source, at });
            return options.subscribed ? options.subscribed(source, at) : true;
        },
        async put(entry, turnAnchor) {
            if (turnAnchor) anchors.set(entry.event, turnAnchor);
            puts.push(entry);
        },
        async settle(source, kind, id) {
            settles.push({ source, kind, id });
        },
        async deleted(source) {
            deleted.push(source);
        },
        async reverted(source, message, proof) {
            reverted.push({ source, message, ...(proof === undefined ? {} : { proof }) });
        },
        async gap() {
            gaps++;
        },
    };
    const done = capture(ctx, controller.signal, sink, options.output);
    return {
        controller,
        push: (next: RawEvent) => stream.push(next),
        end: () => stream.end(),
        fail: (error: unknown) => stream.fail(error),
        done,
        puts,
        anchors,
        settles,
        deleted,
        reverted,
        subscribed,
        types: () => requestedTypes,
        get gaps() {
            return gaps;
        },
        get permissionLists() {
            return permissionLists;
        },
        async close() {
            controller.abort();
            await done;
        },
    };
}

function userTurn(sessionID: string, inboxID: string, at = 1) {
    return [
        event("session.inbox.enqueued", at, {
            sessionID,
            inboxID,
            item: { type: "user", payload: { text: "private prompt" }, delivery: "steer" },
        }),
        event("session.inbox.delivered", at + 1, { sessionID, inboxID }),
    ] as const;
}

function syntheticTurn(sessionID: string, inboxID: string, at = 1) {
    return [
        event("session.inbox.enqueued", at, {
            sessionID,
            inboxID,
            item: { type: "synthetic", payload: { text: "background work" }, delivery: "steer" },
        }),
        event("session.inbox.delivered", at + 1, { sessionID, inboxID }),
    ] as const;
}

function text(sessionID: string, messageID: string, value: string, at: number, ordinal = 0) {
    return event("session.text.ended", at, {
        sessionID,
        assistantMessageID: messageID,
        ordinal,
        text: value,
    });
}

function stepStarted(sessionID: string, messageID: string, at: number, seq?: number) {
    const data = {
        sessionID,
        assistantMessageID: messageID,
        agent: "build",
        model: { id: "model", providerID: "provider" },
        started: at,
    };
    return seq === undefined
        ? event("session.step.started", at, data)
        : seqEvent("session.step.started", at, data, seq);
}

function stepEnded(sessionID: string, messageID: string, at: number, finish = "stop") {
    return event("session.step.ended", at, { sessionID, assistantMessageID: messageID, finish });
}

function stepFailed(sessionID: string, messageID: string, at: number) {
    return event("session.step.failed", at, {
        sessionID,
        assistantMessageID: messageID,
        error: { type: "aborted", message: "secret failure text" },
    });
}

function execution(
    sessionID: string,
    at: number,
    outcome: "started" | "succeeded" | "failed" | "interrupted" = "succeeded",
) {
    return event(`session.execution.${outcome}`, at, {
        sessionID,
        ...(outcome === "interrupted" ? { reason: "user" } : {}),
    });
}

test("re-enabling before settlement discards buffered replies from the previous subscription", async () => {
    let since = 1;
    const h = harness({ subscribed: () => since });
    for (const next of userTurn("ses_a", "in_1")) await h.push(next);
    await h.push(text("ses_a", "msg_1", "old", 10));
    await h.push(stepEnded("ses_a", "msg_1", 11));
    since = 12;
    await h.push(execution("ses_a", 13));
    assert.deepEqual(h.puts, []);
    await h.close();
});

test("disabled previews keep only a visibility marker and publish generic replies", async () => {
    const h = harness({ output: async () => ({ previewReplies: false, maxPreviewLength: 90 }) });
    for (const next of userTurn("ses_a", "in_1", 1)) await h.push(next);
    await h.push(text("ses_a", "msg_private", "Private visible answer", 10));
    await h.push(stepEnded("ses_a", "msg_private", 11));
    await h.push(execution("ses_a", 12));
    assert.equal(h.puts.length, 1);
    assert.equal(Object.hasOwn(h.puts[0], "preview"), false);
    assert(!JSON.stringify(h.puts).includes("Private visible answer"));
    await h.close();
});

test("buffers visible replies until execution succeeds, excluding failed, tool-call and compaction steps", async () => {
    const h = harness();
    assert.deepEqual([...(h.types() ?? [])].sort(), [
        "form.cancelled",
        "form.created",
        "form.replied",
        "permission.asked",
        "permission.replied",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.compaction.started",
        "session.created",
        "session.deleted",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.execution.started",
        "session.execution.succeeded",
        "session.inbox.cancelled",
        "session.inbox.delivered",
        "session.inbox.enqueued",
        "session.moved",
        "session.revert.committed",
        "session.step.ended",
        "session.step.failed",
        "session.step.started",
        "session.text.ended",
    ]);

    for (const next of userTurn("ses_a", "in_1", 1)) await h.push(next);
    await h.push(text("ses_a", "msg_1", "Private reply body", 10));
    await h.push(text("ses_a", "msg_1", "More of the same reply", 11, 1));
    await h.push(stepEnded("ses_a", "msg_1", 20));
    assert.equal(h.puts.length, 0, "reply waits for execution settlement");

    await h.push(execution("ses_a", 22));
    assert.deepEqual(h.puts, [
        {
            source: "ses_a",
            event: "reply:msg_1",
            version: 1,
            at: 22,
            kind: "reply",
            message: "msg_1",
            preview: "Private reply body More of the same reply",
        },
    ]);

    // Retried terminal/text events do not capture the same message again.
    await h.push(text("ses_a", "msg_1", "Late duplicate", 25, 2));
    await h.push(stepEnded("ses_a", "msg_1", 26));
    await h.push(execution("ses_a", 27));
    await h.push(execution("ses_a", 28));
    assert.equal(h.puts.length, 1);

    // Empty/whitespace text and reasoning-only events are not visible replies.
    await h.push(text("ses_a", "msg_blank", " \n\t", 40));
    await h.push(stepEnded("ses_a", "msg_blank", 41));
    await h.push(text("ses_a", "msg_empty", "", 42));
    await h.push(stepEnded("ses_a", "msg_empty", 43));
    await h.push(
        event("session.reasoning.ended", 44, {
            sessionID: "ses_a",
            assistantMessageID: "msg_reason",
            ordinal: 0,
            text: "hidden reasoning",
        }),
    );
    await h.push(stepEnded("ses_a", "msg_reason", 45));
    await h.push(execution("ses_a", 46));
    assert.equal(h.puts.length, 1);

    // A failed step never enters as a reply, even when its execution later succeeds.
    for (const next of userTurn("ses_a", "in_failed", 47)) await h.push(next);
    await h.push(text("ses_a", "msg_failed_step", "Visible before failure", 50));
    await h.push(stepFailed("ses_a", "msg_failed_step", 51));
    await h.push(execution("ses_a", 52));
    assert.equal(h.puts.length, 1);

    // A failed execution (including its retry) discards buffered candidates.
    for (const next of userTurn("ses_a", "in_retry", 57)) await h.push(next);
    await h.push(text("ses_a", "msg_retry_old", "first attempt", 60));
    await h.push(stepEnded("ses_a", "msg_retry_old", 61));
    await h.push(execution("ses_a", 62, "failed"));
    await h.push(execution("ses_a", 63));
    assert.equal(h.puts.length, 1);
    for (const next of userTurn("ses_a", "in_retry_2", 64)) await h.push(next);
    await h.push(text("ses_a", "msg_retry_new", "retry attempt", 67));
    await h.push(stepEnded("ses_a", "msg_retry_new", 68));
    await h.push(execution("ses_a", 69));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_1", "msg_retry_new"],
    );
    assert.equal(h.puts.at(-1)?.at, 69);

    // Tool-call steps never enter; only the final normal step is buffered.
    for (const next of userTurn("ses_a", "in_tool", 70)) await h.push(next);
    await h.push(text("ses_a", "msg_tool", "working on it", 72));
    await h.push(stepEnded("ses_a", "msg_tool", 73, "tool-calls"));
    await h.push(text("ses_a", "msg_tool_2", "more tool work", 74));
    await h.push(stepEnded("ses_a", "msg_tool_2", 75, "tool-calls"));
    await h.push(text("ses_a", "msg_final", "final answer", 76));
    await h.push(stepEnded("ses_a", "msg_final", 77));
    await h.push(execution("ses_a", 78));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_1", "msg_retry_new", "msg_final"],
    );

    // Compaction text and a candidate interrupted by compaction never enter as replies.
    for (const next of userTurn("ses_a", "in_comp", 79)) await h.push(next);
    await h.push(text("ses_a", "msg_before_compaction", "pre-compaction text", 82));
    await h.push(stepEnded("ses_a", "msg_before_compaction", 83));
    await h.push(event("session.compaction.started", 84, { sessionID: "ses_a", reason: "auto" }));
    await h.push(
        event("session.compaction.ended", 85, {
            sessionID: "ses_a",
            reason: "auto",
            text: "succinct compaction secret",
        }),
    );
    await h.push(execution("ses_a", 86));
    assert.equal(h.puts.length, 3);
    assert.doesNotMatch(JSON.stringify(h.puts), /compaction secret|pre-compaction/);
    assert.equal(h.gaps, 0);

    await h.close();
});

test("fails closed with a gap on unknown origin and resets origin after each execution", async () => {
    const h = harness();

    // No inbox delivery observed (for example after restart): do not guess an ordinary turn.
    await h.push(text("ses_a", "msg_plain", "ordinary", 5));
    await h.push(stepEnded("ses_a", "msg_plain", 6));
    assert.equal(h.gaps, 1, "unknown origin discloses a gap");
    await h.push(execution("ses_a", 7));
    assert.equal(h.puts.length, 0);

    for (const next of userTurn("ses_a", "in_user", 10)) await h.push(next);
    await h.push(text("ses_a", "msg_user", "user reply", 12));
    await h.push(stepEnded("ses_a", "msg_user", 13));
    await h.push(execution("ses_a", 14));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_user"],
    );
    assert.equal(h.gaps, 1);

    // Origin was reset after execution: a reply without fresh user delivery fails closed.
    await h.push(text("ses_a", "msg_after_reset", "background reply", 15));
    await h.push(stepEnded("ses_a", "msg_after_reset", 16));
    assert.equal(h.gaps, 2);
    await h.push(execution("ses_a", 17));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_user"],
    );

    for (const next of syntheticTurn("ses_a", "in_syn", 20)) await h.push(next);
    await h.push(text("ses_a", "msg_syn", "background reply", 22));
    await h.push(stepEnded("ses_a", "msg_syn", 23));
    // Compaction delivery does not change the current synthetic turn origin.
    await h.push(
        event("session.inbox.enqueued", 24, {
            sessionID: "ses_a",
            inboxID: "in_compact",
            item: { type: "compaction", payload: {}, delivery: "steer" },
        }),
    );
    await h.push(event("session.inbox.delivered", 25, { sessionID: "ses_a", inboxID: "in_compact" }));
    await h.push(text("ses_a", "msg_syn2", "still background", 26));
    await h.push(stepEnded("ses_a", "msg_syn2", 27));
    await h.push(execution("ses_a", 28));
    assert.equal(h.gaps, 2, "explicit synthetic origin is excluded without a gap");
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_user"],
    );

    // Reset again after execution: the next unseen turn fails closed.
    await h.push(text("ses_a", "msg_unknown_again", "unknown again", 30));
    await h.push(stepEnded("ses_a", "msg_unknown_again", 31));
    assert.equal(h.gaps, 3);
    await h.push(execution("ses_a", 32));
    assert.equal(h.puts.length, 1);

    // A later real user prompt makes the next reply eligible again.
    for (const next of userTurn("ses_a", "in_user2", 33)) await h.push(next);
    await h.push(text("ses_a", "msg_user2", "real again", 36));
    await h.push(stepEnded("ses_a", "msg_user2", 37));
    await h.push(execution("ses_a", 38));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_user", "msg_user2"],
    );

    // Synthetic session events themselves never become replies.
    await h.push(
        event("session.synthetic", 40, {
            sessionID: "ses_a",
            text: "synthetic message text",
            metadata: { kind: "inbox" },
        }),
    );
    assert.equal(h.puts.length, 2);
    assert.equal(h.gaps, 3);

    await h.close();
});

test("records only real permission and form requests, without private form fields", async () => {
    const h = harness();
    await h.push(
        event("permission.asked", 10, {
            sessionID: "ses_a",
            id: "per_1",
            action: "bash",
            resources: ["/secret/path"],
            message: "private permission explanation",
            source: { type: "tool", messageID: "msg_tool", id: "call_1" },
        }),
    );
    assert.deepEqual(h.puts.at(-1), {
        source: "ses_a",
        event: "permission:per_1",
        version: 1,
        at: 10,
        kind: "request",
        message: "msg_tool",
        action: { kind: "permission", id: "per_1" },
    });

    await h.push(
        event("form.created", 20, {
            form: {
                id: "frm_question",
                sessionID: "ses_a",
                title: "Private question title",
                metadata: { kind: "question", tool: { messageID: "msg_q", id: "call_q" } },
                fields: [{ key: "answer", type: "string", title: "Private field" }],
            },
        }),
    );
    assert.deepEqual(h.puts.at(-1), {
        source: "ses_a",
        event: "form:frm_question",
        version: 1,
        at: 20,
        kind: "request",
        message: "msg_q",
        action: { kind: "form", id: "frm_question" },
    });
    assert.doesNotMatch(JSON.stringify(h.puts), /Private question title|Private field|secret\/path/);

    // Inbox-owned forms and global-owner elicitations are not source requests.
    await h.push(
        event("form.created", 30, {
            form: {
                id: "frm_inbox",
                sessionID: "ses_a",
                title: "Inbox review",
                metadata: { kind: "inbox" },
                fields: [{ key: "item", type: "string" }],
            },
        }),
    );
    await h.push(
        event("form.created", 31, {
            form: {
                id: "frm_global",
                sessionID: "global",
                title: "MCP elicitation",
                metadata: { kind: "mcp-elicitation" },
                fields: [{ key: "value", type: "string" }],
            },
        }),
    );
    assert.equal(h.puts.length, 2);

    // Settlement of the Inbox form is ignored; real settlement reaches the sink.
    await h.push(event("form.replied", 32, { id: "frm_inbox", sessionID: "ses_a", answer: { item: "a" } }));
    await h.push(event("permission.replied", 33, { sessionID: "ses_a", requestID: "per_1", reply: "once" }));
    await h.push(event("form.replied", 34, { id: "frm_question", sessionID: "ses_a", answer: { answer: "yes" } }));
    await h.push(event("form.cancelled", 35, { id: "frm_other", sessionID: "ses_a" }));
    assert.deepEqual(h.settles, [
        { source: "ses_a", kind: "permission", id: "per_1" },
        { source: "ses_a", kind: "form", id: "frm_question" },
        { source: "ses_a", kind: "form", id: "frm_other" },
    ]);

    // The permission was reported settled, so verified absence at execution end adds nothing.
    await h.push(execution("ses_a", 40));
    assert.equal(h.settles.length, 3);
    assert.equal(h.permissionLists, 0);

    await h.close();
});

test("subscription gate checks event time and suppresses request and reply puts", async () => {
    const h = harness({ subscribed: (source, at) => source === "ses_a" && at >= 100 });
    await h.push(
        event("permission.asked", 10, {
            sessionID: "ses_a",
            id: "per_old",
            action: "bash",
            resources: ["x"],
        }),
    );
    await h.push(
        event("form.created", 20, {
            form: { id: "frm_old", sessionID: "ses_a", title: "Old", fields: [{ key: "a", type: "string" }] },
        }),
    );
    await h.push(text("ses_a", "msg_old", "old reply", 30));
    await h.push(stepEnded("ses_a", "msg_old", 31));
    await h.push(execution("ses_a", 32));
    for (const next of userTurn("ses_a", "in_new", 100)) await h.push(next);
    await h.push(text("ses_a", "msg_new", "new reply", 102));
    await h.push(stepEnded("ses_a", "msg_new", 103));
    await h.push(execution("ses_a", 104));
    await h.push(
        event("permission.asked", 110, {
            sessionID: "ses_b",
            id: "per_other",
            action: "bash",
            resources: ["x"],
        }),
    );
    assert.deepEqual(h.puts, [
        {
            source: "ses_a",
            event: "reply:msg_new",
            version: 1,
            at: 104,
            kind: "reply",
            message: "msg_new",
            preview: "new reply",
        },
    ]);
    assert.deepEqual(h.subscribed, [
        { source: "ses_a", at: 10 },
        { source: "ses_a", at: 20 },
        { source: "ses_a", at: 30 },
        { source: "ses_a", at: 100 },
        { source: "ses_a", at: 101 },
        { source: "ses_a", at: 102 },
        { source: "ses_a", at: 104 },
        { source: "ses_b", at: 110 },
    ]);

    // A real form created before capture observed it can still settle from its live reply event.
    await h.push(event("form.replied", 120, { id: "frm_preexisting", sessionID: "ses_a", answer: {} }));
    assert.deepEqual(h.settles, [{ source: "ses_a", kind: "form", id: "frm_preexisting" }]);

    await h.close();
});

test("never settles permissions from execution end alone; only reply or verified host absence", async () => {
    let pending: PendingPermission[] = [];
    let fail = false;
    const h = harness({
        permissionList: async () => {
            if (fail) throw new Error("host list unavailable");
            return pending;
        },
    });

    await h.push(event("permission.asked", 10, { sessionID: "ses_a", id: "per_a", action: "bash", resources: ["a"] }));
    await h.push(event("permission.asked", 11, { sessionID: "ses_a", id: "per_b", action: "bash", resources: ["b"] }));
    assert.equal(h.puts.length, 2);

    // Still present on the host: an interrupted/succeeded execution must not settle them.
    pending = [
        { id: "per_a", sessionID: "ses_a" },
        { id: "per_b", sessionID: "ses_a" },
    ];
    await h.push(execution("ses_a", 20, "interrupted"));
    await h.push(execution("ses_a", 21, "succeeded"));
    assert.equal(h.settles.length, 0);
    assert.equal(h.permissionLists, 2);

    // Verified absent from the host pending list: settle each once.
    pending = [];
    await h.push(execution("ses_a", 22, "failed"));
    assert.deepEqual(h.settles, [
        { source: "ses_a", kind: "permission", id: "per_a" },
        { source: "ses_a", kind: "permission", id: "per_b" },
    ]);
    assert.equal(h.permissionLists, 3);

    // A failed/unavailable list is not evidence of absence.
    await h.push(event("permission.asked", 30, { sessionID: "ses_a", id: "per_c", action: "bash", resources: ["c"] }));
    fail = true;
    await h.push(execution("ses_a", 31, "failed"));
    assert.equal(h.settles.length, 2);
    assert.equal(h.permissionLists, 4);

    // The explicit source report settles it regardless of host verification.
    await h.push(event("permission.replied", 32, { sessionID: "ses_a", requestID: "per_c", reply: "reject" }));
    assert.deepEqual(h.settles.at(-1), { source: "ses_a", kind: "permission", id: "per_c" });
    assert.equal(h.settles.length, 3);
    fail = false;
    pending = [];
    await h.push(execution("ses_a", 33));
    assert.equal(h.permissionLists, 4);

    // Foreign-session, malformed, and non-list responses never count as absence.
    await h.push(event("permission.asked", 40, { sessionID: "ses_a", id: "per_d", action: "bash", resources: ["d"] }));
    pending = [{ id: "foreign", sessionID: "ses_b" }];
    await h.push(execution("ses_a", 41, "failed"));
    assert.equal(h.settles.length, 3);
    assert.equal(h.permissionLists, 5);

    await h.push(event("permission.asked", 50, { sessionID: "ses_a", id: "per_e", action: "bash", resources: ["e"] }));
    pending = [{ id: "per_e" }];
    await h.push(execution("ses_a", 51, "failed"));
    assert.equal(h.settles.length, 3);
    assert.equal(h.permissionLists, 6);

    await h.push(event("permission.asked", 60, { sessionID: "ses_a", id: "per_f", action: "bash", resources: ["f"] }));
    pending = "not-a-list" as unknown as PendingPermission[];
    await h.push(execution("ses_a", 61, "failed"));
    assert.equal(h.settles.length, 3);
    assert.equal(h.permissionLists, 7);

    await h.push(event("permission.replied", 62, { sessionID: "ses_a", requestID: "per_d", reply: "reject" }));
    assert.deepEqual(h.settles.at(-1), { source: "ses_a", kind: "permission", id: "per_d" });
    assert.equal(h.settles.length, 4);

    await h.close();
});

test("clears a source on deletion or moving away, but keeps same-location moves", async () => {
    const h = harness({
        permissionList: async () => [{ id: "per_here", sessionID: "ses_here" }],
    });
    await h.push(
        event("permission.asked", 5, { sessionID: "ses_away", id: "per_away", action: "bash", resources: ["x"] }),
    );
    await h.push(
        event("session.moved", 10, {
            sessionID: "ses_away",
            location: { directory: "/elsewhere" },
            projectID: "other",
            subpath: "",
        }),
    );
    assert.deepEqual(h.deleted, ["ses_away"]);
    // Moved-away state is forgotten; its execution end neither lists nor settles anything.
    await h.push(execution("ses_away", 11, "interrupted"));
    assert.equal(h.settles.length, 0);
    assert.equal(h.permissionLists, 0);

    await h.push(
        event("session.moved", 12, {
            sessionID: "ses_here",
            location: { directory: "/work" },
            projectID: "project",
            subpath: "",
        }),
    );
    assert.deepEqual(h.deleted, ["ses_away"]);

    for (const next of userTurn("ses_here", "in_here", 13)) await h.push(next);
    await h.push(
        event("permission.asked", 15, { sessionID: "ses_here", id: "per_here", action: "bash", resources: ["y"] }),
    );
    await h.push(text("ses_here", "msg_here", "still here", 16));
    await h.push(stepEnded("ses_here", "msg_here", 17));
    await h.push(execution("ses_here", 18));
    assert.deepEqual(
        h.puts.map((entry) => entry.event),
        ["permission:per_away", "permission:per_here", "reply:msg_here"],
    );
    assert.equal(h.settles.length, 0);

    await h.push(event("session.deleted", 20, { sessionID: "ses_here" }));
    assert.deepEqual(h.deleted, ["ses_away", "ses_here"]);
    await h.push(execution("ses_here", 21, "interrupted"));
    assert.equal(h.settles.length, 0);
    assert.equal(h.permissionLists, 1);

    await h.close();
});

test("treats a workspace change as leaving the location", async () => {
    const h = harness({
        location: {
            directory: "/work",
            workspaceID: "ws_one",
            project: { id: "project", directory: "/work", canonical: "/work" },
        },
    });
    await h.push(
        event("session.moved", 10, {
            sessionID: "ses_a",
            location: { directory: "/work", workspaceID: "ws_two" },
            projectID: "project",
            subpath: "",
        }),
    );
    assert.deepEqual(h.deleted, ["ses_a"]);
    await h.push(
        event("session.moved", 11, {
            sessionID: "ses_b",
            location: { directory: "/work", workspaceID: "ws_one" },
            projectID: "project",
            subpath: "",
        }),
    );
    assert.deepEqual(h.deleted, ["ses_a"]);
    await h.close();
});

test("treats a project change at the same location as leaving and purges tracked state", async () => {
    const h = harness({
        location: {
            directory: "/work",
            workspaceID: "ws_one",
            project: { id: "project", directory: "/work", canonical: "/work" },
        },
    });
    for (const next of userTurn("ses_a", "in_project", 1)) await h.push(next);
    await h.push(text("ses_a", "msg_project", "buffered reply", 3));
    await h.push(
        event("session.moved", 4, {
            sessionID: "ses_a",
            location: { directory: "/work", workspaceID: "ws_one" },
            projectID: "other-project",
            subpath: "",
        }),
    );
    assert.deepEqual(h.deleted, ["ses_a"]);
    await h.push(execution("ses_a", 5));
    assert.deepEqual(h.puts, []);
    await h.close();
});

test("cancelled inbox deliveries cannot authorize a later reply", async () => {
    const h = harness();
    assert(h.types()?.includes("session.inbox.cancelled"));
    await h.push(
        event("session.inbox.enqueued", 1, {
            sessionID: "ses_a",
            inboxID: "in_cancelled",
            item: { type: "user", payload: { text: "withdrawn" }, delivery: "queue" },
        }),
    );
    await h.push(event("session.inbox.cancelled", 2, { sessionID: "ses_a", inboxID: "in_cancelled" }));
    // A replay/late delivery of the cancelled item must not mark the turn as user-origin.
    await h.push(event("session.inbox.delivered", 3, { sessionID: "ses_a", inboxID: "in_cancelled" }));
    await h.push(text("ses_a", "msg_cancelled", "background reply", 4));
    await h.push(stepEnded("ses_a", "msg_cancelled", 5));
    assert.equal(h.gaps, 1, "unknown origin is disclosed instead of treating it as a user turn");
    await h.push(execution("ses_a", 6));
    assert.deepEqual(h.puts, []);
    await h.close();
});

test("does not retain state for unrelated sessions or revoked subscriptions", async () => {
    let enabled = false;
    const h = harness({ subscribed: (source, at) => source === "ses_other" && enabled && at >= 50 });
    for (const next of userTurn("ses_other", "in_other", 10)) await h.push(next);
    await h.push(text("ses_other", "msg_unrelated", "unrelated", 12));
    await h.push(stepEnded("ses_other", "msg_unrelated", 13));
    await h.push(
        event("permission.asked", 14, {
            sessionID: "ses_other",
            id: "per_unrelated",
            action: "bash",
            resources: ["x"],
        }),
    );
    enabled = true;
    await h.push(execution("ses_other", 60));
    assert.equal(h.puts.length, 0);
    assert.equal(h.permissionLists, 0);

    // Revocation drops buffered state and later execution cannot revive it.
    let current = true;
    const r = harness({ subscribed: () => current });
    for (const next of userTurn("ses_a", "in_revoked", 1)) await r.push(next);
    await r.push(text("ses_a", "msg_revoked", "buffered", 10));
    await r.push(stepEnded("ses_a", "msg_revoked", 11));
    current = false;
    await r.push(execution("ses_a", 12));
    assert.equal(r.puts.length, 0);
    assert.equal(r.gaps, 0);
    current = true;
    await r.push(execution("ses_a", 13));
    assert.equal(r.puts.length, 0);

    await h.close();
    await r.close();
});

test("discloses a gap when the live stream ends or fails, and aborts silently", async () => {
    const ended = harness();
    await ended.push(text("ses_a", "msg_lost", "pending", 10));
    ended.end();
    await ended.done;
    assert.equal(ended.gaps, 1);
    assert.equal(ended.puts.length, 0);

    const failed = harness();
    await failed.push(text("ses_a", "msg_dropped", "pending", 10));
    failed.fail(new Error("stream dropped"));
    await failed.done;
    assert.equal(failed.gaps, 1);
    assert.equal(failed.puts.length, 0);

    const aborted = harness();
    await aborted.push(text("ses_a", "msg_pending", "pending", 10));
    aborted.controller.abort();
    await aborted.done;
    assert.equal(aborted.gaps, 0);
    assert.equal(aborted.puts.length, 0);

    const before = new AbortController();
    before.abort();
    let subscribed = false;
    await capture(
        {
            location: { directory: "/work" },
            event: {
                subscribe() {
                    subscribed = true;
                    throw new Error("must not subscribe after abort");
                },
            },
        } as unknown as Plugin.Context,
        before.signal,
        {
            async subscribed() {
                return true;
            },
            async put() {},
            async settle() {},
            async deleted() {},
            async gap() {},
        },
    );
    assert.equal(subscribed, false);
});

test("captures a bounded, sanitized preview only after successful execution settlement", async () => {
    const h = harness();
    for (const next of userTurn("ses_a", "in_preview", 1)) await h.push(next);
    const reply = [
        "## Deployment summary",
        "",
        "- **Released** version 2.0 with [release notes](https://example.test/notes?token=TOPSECRET)",
        "- Verified migrations and health checks",
        "",
        "```sh",
        "password=HIDDEN_IN_CODE",
        "```",
        "",
        "`api_key=sk-live-1234567890abcdef`",
        "",
        "Remaining tail UNSTORED_TAIL",
    ].join("\n");
    const midpoint = reply.indexOf("- Verified");
    assert.ok(midpoint > 0);
    await h.push(text("ses_a", "msg_preview", reply.slice(0, midpoint), 10, 0));
    await h.push(text("ses_a", "msg_preview", reply.slice(midpoint), 11, 1));
    await h.push(stepEnded("ses_a", "msg_preview", 12));
    assert.equal(h.puts.length, 0, "no preview is published before settlement");

    await h.push(execution("ses_a", 13));
    assert.equal(h.puts.length, 1);
    const preview = (h.puts[0] as Entry & { preview?: string }).preview;
    assert.equal(preview, "Deployment summary Released version 2.0 with release notes Verified migrations and…");
    assert.ok(preview !== undefined);
    const length = Array.from(preview).length;
    assert.ok(length >= 60 && length <= 90, `unexpected preview length ${length}`);
    const serialized = JSON.stringify(h.puts[0]);
    assert.equal(serialized.includes("UNSTORED_TAIL"), false);
    assert.equal(serialized.includes("HIDDEN_IN_CODE"), false);
    assert.equal(serialized.includes("TOPSECRET"), false);
    assert.equal(serialized.includes("sk-live"), false);
    assert.equal(serialized.includes("Deployment summary"), true);

    // A visible reply with no extractable prose (only a code block) keeps the
    // reference and gracefully omits the preview field.
    for (const next of userTurn("ses_a", "in_code", 20)) await h.push(next);
    await h.push(text("ses_a", "msg_code", "```ts\nconst secret = 'NEVER_PREVIEWED';\n```", 22));
    await h.push(stepEnded("ses_a", "msg_code", 23));
    await h.push(execution("ses_a", 24));
    const codeEntry = h.puts.at(-1) as Entry & { preview?: string };
    assert.equal(codeEntry.message, "msg_code");
    assert.equal("preview" in codeEntry, false);
    assert.equal(JSON.stringify(h.puts).includes("NEVER_PREVIEWED"), false);

    await h.close();
});

test("failed, interrupted, retried and unknown turns never publish a preview", async () => {
    const h = harness();

    // Failed execution clears the candidate and its preview.
    for (const next of userTurn("ses_a", "in_fail", 1)) await h.push(next);
    await h.push(text("ses_a", "msg_fail", "Visible answer with password=hunter2 before failure", 3));
    await h.push(stepEnded("ses_a", "msg_fail", 4));
    await h.push(execution("ses_a", 5, "failed"));
    await h.push(execution("ses_a", 6));
    assert.equal(h.puts.length, 0);

    // Interrupted execution also clears buffered text and preview.
    for (const next of userTurn("ses_a", "in_interrupt", 7)) await h.push(next);
    await h.push(text("ses_a", "msg_interrupt", "Partial visible text before interruption", 9));
    await h.push(stepEnded("ses_a", "msg_interrupt", 10));
    await h.push(execution("ses_a", 11, "interrupted"));
    await h.push(execution("ses_a", 12));
    assert.equal(h.puts.length, 0);

    // Restart or missed inbox delivery fails closed before any preview is emitted.
    await h.push(text("ses_a", "msg_unknown_preview", "Unproven turn text", 20));
    await h.push(stepEnded("ses_a", "msg_unknown_preview", 21));
    assert.equal(h.gaps, 1);
    await h.push(execution("ses_a", 22));
    assert.equal(h.puts.length, 0);

    // Synthetic turns never publish replies or previews.
    for (const next of syntheticTurn("ses_a", "in_syn", 30)) await h.push(next);
    await h.push(text("ses_a", "msg_syn", "Background text", 32));
    await h.push(stepEnded("ses_a", "msg_syn", 33));
    await h.push(execution("ses_a", 34));
    assert.equal(h.puts.length, 0);

    // Reasoning, error payloads and tool-call steps never become previews.
    for (const next of userTurn("ses_a", "in_safe", 40)) await h.push(next);
    await h.push(
        event("session.reasoning.ended", 42, {
            sessionID: "ses_a",
            assistantMessageID: "msg_reason_only",
            ordinal: 0,
            text: "PRIVATE_REASONING_TEXT",
        }),
    );
    await h.push(stepEnded("ses_a", "msg_reason_only", 43));
    await h.push(text("ses_a", "msg_step_fail", "Visible before error: PRIVATE_ERROR_BODY", 44));
    await h.push(stepFailed("ses_a", "msg_step_fail", 45));
    await h.push(text("ses_a", "msg_tool_preview", "working with PRIVATE_TOOL_TEXT", 46));
    await h.push(stepEnded("ses_a", "msg_tool_preview", 47, "tool-calls"));
    await h.push(execution("ses_a", 48));
    assert.equal(h.puts.length, 0);
    assert.doesNotMatch(JSON.stringify(h.puts), /PRIVATE_REASONING_TEXT|PRIVATE_ERROR_BODY|PRIVATE_TOOL_TEXT/);

    await h.close();
});

test("tracks durable insertion sequences and proves an exact committed revert range", async () => {
    const h = harness();
    await h.push(
        seqEvent(
            "session.inbox.enqueued",
            1,
            {
                sessionID: "ses_a",
                inboxID: "in_1",
                item: { type: "user", payload: { text: "PRIVATE PROMPT ONE" }, delivery: "steer" },
            },
            1,
        ),
    );
    await h.push(seqEvent("session.inbox.delivered", 2, { sessionID: "ses_a", inboxID: "in_1" }, 2));
    await h.push(stepStarted("ses_a", "msg_before", 3, 3));
    await h.push(text("ses_a", "msg_before", "kept before boundary", 4));
    await h.push(stepEnded("ses_a", "msg_before", 5));
    await h.push(execution("ses_a", 6));
    // Replaying the same event preserves its insertion sequence.
    await h.push(stepStarted("ses_a", "msg_before", 7, 3));

    await h.push(
        seqEvent(
            "session.inbox.enqueued",
            10,
            {
                sessionID: "ses_a",
                inboxID: "in_2",
                item: { type: "user", payload: { text: "PRIVATE PROMPT TWO" }, delivery: "steer" },
            },
            10,
        ),
    );
    await h.push(seqEvent("session.inbox.delivered", 11, { sessionID: "ses_a", inboxID: "in_2" }, 11));
    await h.push(stepStarted("ses_a", "msg_after", 12, 12));
    await h.push(text("ses_a", "msg_after", "created after boundary", 13));
    await h.push(stepEnded("ses_a", "msg_after", 14));
    await h.push(execution("ses_a", 15));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_before", "msg_after"],
    );

    // Buffered candidate after the boundary must not publish after the revert.
    await h.push(
        seqEvent(
            "session.inbox.enqueued",
            20,
            {
                sessionID: "ses_a",
                inboxID: "in_3",
                item: { type: "user", payload: { text: "PRIVATE PROMPT THREE" }, delivery: "steer" },
            },
            20,
        ),
    );
    await h.push(seqEvent("session.inbox.delivered", 21, { sessionID: "ses_a", inboxID: "in_3" }, 21));
    await h.push(stepStarted("ses_a", "msg_pending", 22, 22));
    await h.push(text("ses_a", "msg_pending", "deleted pending reply", 23));
    await h.push(stepEnded("ses_a", "msg_pending", 24));

    await h.push(seqEvent("session.revert.committed", 30, { sessionID: "ses_a", to: "in_2" }, 30));
    const revert = h.reverted.at(-1)!;
    assert.equal(revert.source, "ses_a");
    assert.equal(revert.message, "in_2");
    assert.equal(revert.proof?.boundarySeq, 11);
    const seqs = revert.proof?.seqs as Map<string, number>;
    assert.equal(seqs.get("in_1"), 2);
    assert.equal(seqs.get("msg_before"), 3);
    assert.equal(seqs.get("in_2"), 11);
    assert.equal(seqs.get("msg_after"), 12);
    assert.equal(seqs.get("msg_pending"), 22);
    assert.equal(JSON.stringify([...seqs]).includes("PRIVATE PROMPT"), false);
    assert.equal(h.gaps, 0);

    await h.push(execution("ses_a", 31));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["msg_before", "msg_after"],
        "reverted buffered candidate is not published",
    );
    await h.close();
});

test("multi-step replies remember the first assistant anchor only in their own observed turn", async () => {
    const h = harness();
    for (const next of userTurn("ses_a", "in_a", 1)) await h.push(next);
    await h.push(stepStarted("ses_a", "first", 3, 3));
    await h.push(stepEnded("ses_a", "first", 4, "tool-calls"));
    await h.push(stepStarted("ses_a", "last", 5, 5));
    await h.push(text("ses_a", "last", "done", 6));
    await h.push(stepEnded("ses_a", "last", 7));
    await h.push(execution("ses_a", 8));
    for (const next of userTurn("ses_a", "in_b", 10)) await h.push(next);
    await h.push(stepStarted("ses_a", "own", 13, 13));
    await h.push(text("ses_a", "own", "done", 14));
    await h.push(stepEnded("ses_a", "own", 15));
    await h.push(execution("ses_a", 16));
    assert.deepEqual(
        [...h.anchors],
        [
            ["reply:last", "first"],
            ["reply:own", "own"],
        ],
    );
    await h.close();
});

test("uses step.started insertion sequences and falls back when the aggregate or sequence is unproven", async () => {
    const h = harness();
    await h.push(stepStarted("ses_a", "msg_assistant", 5, 7));
    await h.push(stepStarted("ses_a", "msg_assistant", 6, 7));
    await h.push(seqEvent("session.revert.committed", 10, { sessionID: "ses_a", to: "msg_assistant" }, 10));
    const exact = h.reverted.at(-1)!;
    assert.equal(exact.message, "msg_assistant");
    const exactProof = exact.proof;
    assert.ok(exactProof);
    assert.equal(exactProof.boundarySeq, 7);
    assert.equal(exactProof.commitSeq, 10);
    assert.equal((exactProof.seqs as Map<string, number>).get("msg_assistant"), 7);
    assert.equal(h.gaps, 0);

    // A durable sequence from another aggregate proves nothing.
    await h.push(
        seqEvent(
            "session.step.started",
            12,
            {
                sessionID: "ses_a",
                assistantMessageID: "msg_foreign_seq",
                agent: "build",
                model: { id: "model", providerID: "provider" },
                started: 12,
            },
            15,
            "ses_other",
        ),
    );
    await h.push(seqEvent("session.revert.committed", 20, { sessionID: "ses_a", to: "msg_foreign_seq" }, 20));
    assert.equal(h.reverted.at(-1)?.proof, undefined);
    assert.equal(h.gaps, 1);
    await h.close();
});

test("range proof needs a matching v1 commit and never trusts an updated or previously captured assistant", async () => {
    for (const durable of [
        undefined,
        { seq: 9 },
        { aggregateID: "ses_a", seq: 9 },
        { aggregateID: "ses_a", seq: 9, version: 2 },
        { aggregateID: "ses_b", seq: 9, version: 1 },
        { aggregateID: "ses_a", seq: 1, version: 1 },
    ]) {
        const h = harness();
        await h.push(seqEvent("session.inbox.delivered", 2, { sessionID: "ses_a", inboxID: "user" }, 2));
        await h.push(event("session.revert.committed", 9, { sessionID: "ses_a", to: "user" }, durable));
        assert.equal(h.reverted.at(-1)?.proof, undefined);
        assert.equal(h.gaps, 1);
        await h.close();
    }
    for (const mode of ["restart", "eviction", "conflict"]) {
        let persisted = mode === "restart";
        const h = harness({ knownReply: async (_source, id) => id === "old" && persisted });
        if (mode !== "restart") await h.push(stepStarted("ses_a", "old", 2, 2));
        if (mode === "eviction") {
            persisted = true;
            for (let i = 0; i < 257; i++) await h.push(stepStarted("ses_a", `step-${i}`, 3 + i, 3 + i));
        }
        await h.push(stepStarted("ses_a", "old", 301, 301));
        await h.push(seqEvent("session.revert.committed", 310, { sessionID: "ses_a", to: "old" }, 310));
        assert.equal(h.reverted.at(-1)?.proof, undefined);
        assert.equal(h.gaps, 1);
        await h.close();
    }
});

test("a delayed and replayed commit preserves a newer buffered reply and its sequence", async () => {
    const h = harness();
    await h.push(seqEvent("session.inbox.delivered", 2, { sessionID: "ses_a", inboxID: "user" }, 2));
    const commit = seqEvent("session.revert.committed", 10, { sessionID: "ses_a", to: "user" }, 10);
    await h.push(commit);
    for (const next of userTurn("ses_a", "fresh", 11)) await h.push(next);
    await h.push(stepStarted("ses_a", "new", 14, 14));
    await h.push(text("ses_a", "new", "new reply", 15));
    await h.push(stepEnded("ses_a", "new", 16));
    await h.push(seqEvent("session.revert.committed", 10, { sessionID: "ses_a", to: "new" }, 10));
    assert.equal(h.reverted.length, 1);
    assert.equal(h.gaps, 1);
    await h.push(commit);
    await h.push(execution("ses_a", 17));
    assert.deepEqual(
        h.puts.map((entry) => entry.message),
        ["new"],
    );
    assert.equal(h.reverted.at(-1)?.proof?.seqs.get("new"), 14);
    assert.equal(h.reverted.at(-1)?.proof?.commitSeq, 10);
    await h.close();
});

test("a delayed revert with an evicted boundary protects a newer persisted preview", async () => {
    const h = harness();
    await h.push(stepStarted("ses_a", "old", 2, 2));
    for (let i = 0; i < 257; i++) await h.push(stepStarted("ses_a", `step-${i}`, 3 + i, 3 + i));
    for (const next of userTurn("ses_a", "fresh", 310)) await h.push(next);
    await h.push(stepStarted("ses_a", "new", 314, 314));
    await h.push(text("ses_a", "new", "new reply", 315));
    await h.push(stepEnded("ses_a", "new", 316));
    await h.push(execution("ses_a", 317));
    const state = emptyState();
    const reply = h.puts.find((entry) => entry.message === "new")!;
    assert.equal(reply.preview, "new reply");
    put(state, { ...reply, message: "uncertain", event: "reply:uncertain", preview: "uncertain reply" });
    put(state, reply);
    await h.push(seqEvent("session.revert.committed", 300, { sessionID: "ses_a", to: "old" }, 300));
    const revert = h.reverted.at(-1)!;
    assert.equal(applyRevert(state, revert.source, revert.message, revert.proof), "unknown");
    assert.equal(state.gap, true);
    assert.deepEqual(
        state.items.map((item) => item.entries[0].preview),
        [undefined, "new reply"],
    );
    await h.close();
});

test("unknown revert ranges disclose a gap and drop buffered replies without publishing", async () => {
    // Prior restart: the boundary message was never observed by this capture.
    const restarted = harness();
    await restarted.push(seqEvent("session.revert.committed", 10, { sessionID: "ses_a", to: "msg_old" }, 10));
    assert.deepEqual(restarted.reverted.at(-1), { source: "ses_a", message: "msg_old" });
    assert.equal(restarted.gaps, 1);
    await restarted.close();

    // Missing durable envelopes leave the boundary sequence unproven.
    const legacy = harness();
    for (const next of userTurn("ses_a", "in_old", 1)) await legacy.push(next);
    await legacy.push(stepStarted("ses_a", "msg_legacy", 3));
    await legacy.push(event("session.revert.committed", 10, { sessionID: "ses_a", to: "in_old" }));
    assert.equal(legacy.reverted.at(-1)?.proof, undefined);
    assert.equal(legacy.gaps, 1);
    await legacy.close();

    // Unknown boundary also drops every unproven buffered candidate.
    const buffered = harness();
    for (const next of userTurn("ses_a", "in_pending", 1)) await buffered.push(next);
    await buffered.push(stepStarted("ses_a", "msg_pending", 3, 3));
    await buffered.push(text("ses_a", "msg_pending", "possibly reverted", 4));
    await buffered.push(stepEnded("ses_a", "msg_pending", 5));
    await buffered.push(seqEvent("session.revert.committed", 10, { sessionID: "ses_a", to: "msg_unseen" }, 10));
    assert.equal(buffered.reverted.at(-1)?.proof, undefined);
    assert.equal(buffered.gaps, 1);
    await buffered.push(execution("ses_a", 11));
    assert.deepEqual(buffered.puts, []);
    await buffered.close();

    // A published reply without an observed durable insertion sequence makes
    // the range unknown even when the boundary itself has a valid sequence.
    const partial = harness();
    await partial.push(
        seqEvent(
            "session.inbox.enqueued",
            1,
            {
                sessionID: "ses_a",
                inboxID: "in_partial",
                item: { type: "user", payload: { text: "PRIVATE PROMPT" }, delivery: "steer" },
            },
            1,
        ),
    );
    await partial.push(seqEvent("session.inbox.delivered", 2, { sessionID: "ses_a", inboxID: "in_partial" }, 2));
    await partial.push(stepStarted("ses_a", "msg_no_seq", 3));
    await partial.push(text("ses_a", "msg_no_seq", "reply without proof", 4));
    await partial.push(stepEnded("ses_a", "msg_no_seq", 5));
    await partial.push(execution("ses_a", 6));
    assert.equal(partial.puts.length, 1);
    await partial.push(seqEvent("session.revert.committed", 10, { sessionID: "ses_a", to: "in_partial" }, 10));
    assert.equal(partial.reverted.at(-1)?.proof?.boundarySeq, 2);
    assert.equal(partial.reverted.at(-1)?.proof?.seqs.has("msg_no_seq"), false);
    assert.equal(partial.gaps, 1);
    await partial.close();
});
