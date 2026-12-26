import type { Plugin } from "@opencode/plugin";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { change, eventKey, put, rows } from "../src/lib/attention.ts";
import {
    MAX_HIGHLIGHT_TEXT,
    applyHandoff,
    highlightEvent,
    parseCuration,
    parseHandoff,
    pendingHighlights,
    publishHighlight,
    registerHandoffs,
} from "../src/lib/handoff.ts";
import type { Entry, Row, Settings, State, Store } from "../src/lib/types.ts";

const source = "ses_source";
const other = "ses_other";
const coordinator = "ses_coord";
const owner = "ses_owner";

function state(settings: Settings): State {
    return {
        schema: 1,
        settings,
        since: {},
        items: [],
        pending: [],
        versions: {},
        gap: false,
        sequence: 0,
    };
}

function exact(extra: Partial<Settings> = {}): State {
    return state({
        sessions: [owner],
        grants: [{ source, event: "e1" }],
        ...extra,
    });
}

function coordinated(grants: Settings["grants"] = [{ source }]): State {
    return state({ sessions: [owner], grants, coordinator });
}

test("highlight aliases and input validation", () => {
    assert.deepEqual(highlightEvent("e1"), { id: "e1", alias: "highlight:e1" });
    assert.deepEqual(highlightEvent("highlight:e1"), { id: "e1", alias: "highlight:e1" });
    assert.equal(highlightEvent("highlight:"), undefined);
    assert.equal(highlightEvent(""), undefined);
    assert.equal(parseHandoff({ action: "submit", event: "e1", version: 1 }).ok, false);
    assert.equal(parseHandoff({ action: "submit", event: "e1", version: 1, text: "   " }).ok, false);
    assert.equal(
        parseHandoff({ action: "submit", event: "e1", version: 1, text: "x".repeat(MAX_HIGHLIGHT_TEXT + 1) }).ok,
        false,
    );
    assert.equal(parseHandoff({ action: "submit", event: "e1", version: 0, text: "ok" }).ok, false);
    assert.equal(parseHandoff({ action: "retract", event: "e1", version: 1 }).ok, true);
    assert.equal(parseCuration({ action: "publish", source, event: "e1" }).ok, false);
    assert.equal(parseCuration({ action: "publish", source: "owner", event: "e1", version: 1 }).ok, false);
});

test("without a coordinator exact source/event grants publish directly with monotonic versions", () => {
    const s = exact();
    const key = eventKey(source, "highlight:e1");
    const first = applyHandoff(
        s,
        source,
        {
            action: "submit",
            event: "e1",
            version: 1,
            text: "  Milestone reached  ",
            work: "w1",
            message: "msg_1",
            source: other,
        },
        100,
    );
    assert.deepEqual(first, { ok: true, status: "highlight", event: "highlight:e1", version: 1 });
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].entries.length, 1);
    assert.deepEqual(s.items[0].entries[0], {
        source,
        event: "highlight:e1",
        version: 1,
        at: 100,
        kind: "highlight",
        text: "Milestone reached",
        work: "w1",
        message: "msg_1",
    });
    assert.equal(s.versions[key], 1);
    assert.deepEqual(s.pending, []);

    const retry = applyHandoff(s, source, { action: "submit", event: "e1", version: 1, text: "different" }, 150);
    assert.deepEqual(retry, { ok: true, status: "unchanged", event: "highlight:e1", version: 1 });
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].entries[0].text, "Milestone reached");
    assert.equal(s.items[0].entries[0].at, 100);

    const correction = applyHandoff(
        s,
        source,
        { action: "correct", event: "highlight:e1", version: 2, text: "Milestone updated" },
        200,
    );
    assert.deepEqual(correction, { ok: true, status: "highlight", event: "highlight:e1", version: 2 });
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].revision, 2);
    assert.equal(s.items[0].entries[0].version, 2);
    assert.equal(s.items[0].entries[0].text, "Milestone updated");
    assert.equal(s.items[0].entries[0].at, 200);
    assert.equal(s.versions[key], 2);

    const before = structuredClone(s);
    const stale = applyHandoff(s, source, { action: "submit", event: "e1", version: 1, text: "old" }, 300);
    assert.equal(stale.ok, false);
    assert.deepEqual(s, before);
});

test("without a coordinator only exact grants authorize the actor and work", () => {
    const s = exact();
    for (const [actor, event] of [
        [source, "e2"],
        [other, "e1"],
    ]) {
        const result = applyHandoff(s, actor, { action: "submit", event, version: 1, text: "nope" }, 100);
        assert.equal(result.ok, false);
    }
    assert.deepEqual(s.items, []);

    const named = state({ sessions: [owner], grants: [{ source }] });
    assert.equal(
        applyHandoff(named, source, { action: "submit", event: "e1", version: 1, text: "nope" }, 100).ok,
        false,
    );
    assert.deepEqual(named.items, []);

    const scoped = state({ sessions: [owner], grants: [{ source, event: "e1", work: "w1" }] });
    assert.equal(
        applyHandoff(scoped, source, { action: "submit", event: "e1", version: 1, text: "x", work: "w2" }, 100).ok,
        false,
    );
    assert.equal(applyHandoff(scoped, source, { action: "submit", event: "e1", version: 1, text: "x" }, 100).ok, false);
    assert.equal(
        applyHandoff(scoped, source, { action: "submit", event: "e1", version: 1, text: "x", work: "w1" }, 100).ok,
        true,
    );
});

test("retraction removes previews and records a monotonic tombstone", () => {
    const s = exact();
    const key = eventKey(source, "highlight:e1");
    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 1, text: "visible" }, 100).ok, true);
    assert.equal(s.items.length, 1);

    const retracted = applyHandoff(s, source, { action: "retract", event: "e1", version: 2 }, 200);
    assert.deepEqual(retracted, { ok: true, status: "retracted", event: "highlight:e1", version: 2 });
    assert.equal(s.items.length, 0);
    assert.equal(s.versions[key], -2);

    assert.deepEqual(applyHandoff(s, source, { action: "retract", event: "e1", version: 2 }, 201), {
        ok: true,
        status: "unchanged",
        event: "highlight:e1",
        version: 2,
    });
    for (const old of [1, 2]) {
        assert.equal(
            applyHandoff(s, source, { action: "submit", event: "e1", version: old, text: "revived" }, 202).ok,
            false,
        );
    }
    assert.equal(s.items.length, 0);

    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 3, text: "new" }, 300).ok, true);
    assert.equal(s.items.length, 1);
    assert.equal(s.versions[key], 3);

    const stale = applyHandoff(s, source, { action: "retract", event: "e1", version: 2 }, 400);
    assert.equal(stale.ok, false);
    assert.equal(s.items.length, 1);

    const wrongSource = applyHandoff(s, other, { action: "retract", event: "e1", version: 4 }, 400);
    assert.equal(wrongSource.ok, false);
    assert.equal(s.items.length, 1);
});

test("coordinator submissions stay pending until published, with corrections and retractions", () => {
    const s = coordinated();
    const key = eventKey(source, "highlight:e1");
    const submitted = applyHandoff(
        s,
        source,
        { action: "submit", event: "e1", version: 1, text: "blocker", work: "w1" },
        100,
    );
    assert.deepEqual(submitted, { ok: true, status: "pending", event: "highlight:e1", version: 1 });
    assert.equal(s.items.length, 0);
    assert.equal(s.pending.length, 1);
    assert.equal(s.pending[0].version, 1);

    assert.deepEqual(applyHandoff(s, source, { action: "submit", event: "e1", version: 1, text: "changed" }, 101), {
        ok: true,
        status: "unchanged",
        event: "highlight:e1",
        version: 1,
    });
    assert.equal(s.pending[0].text, "blocker");

    const corrected = applyHandoff(s, source, { action: "submit", event: "e1", version: 2, text: "resolved" }, 102);
    assert.deepEqual(corrected, { ok: true, status: "pending", event: "highlight:e1", version: 2 });
    assert.equal(s.pending.length, 1);
    assert.equal(s.pending[0].version, 2);
    assert.equal(s.pending[0].text, "resolved");

    assert.equal(pendingHighlights(s, coordinator).length, 1);
    assert.equal(pendingHighlights(s, source).length, 0);

    const sourcePublish = publishHighlight(s, source, {
        action: "publish",
        source,
        event: "e1",
        version: 2,
    });
    assert.equal(sourcePublish.ok, false);
    assert.equal(s.items.length, 0);

    assert.equal(publishHighlight(s, coordinator, { action: "publish", source, event: "e1", version: 1 }).ok, false);
    const published = publishHighlight(s, coordinator, {
        action: "publish",
        source,
        event: "e1",
        version: 2,
    });
    assert.deepEqual(published, { ok: true, status: "published", event: "highlight:e1", version: 2 });
    assert.equal(s.pending.length, 0);
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].entries[0].version, 2);
    assert.equal(s.items[0].entries[0].text, "resolved");
    assert.equal(s.versions[key], 2);

    assert.deepEqual(publishHighlight(s, coordinator, { action: "publish", source, event: "e1", version: 2 }), {
        ok: true,
        status: "unchanged",
        event: "highlight:e1",
        version: 2,
    });

    const correction = applyHandoff(s, source, { action: "submit", event: "e1", version: 3, text: "v3" }, 200);
    assert.deepEqual(correction, { ok: true, status: "pending", event: "highlight:e1", version: 3 });
    assert.equal(s.items.length, 0);
    assert.equal(s.pending.length, 1);
    assert.equal(s.versions[key], -2);
    assert.equal(publishHighlight(s, coordinator, { action: "publish", source, event: "e1", version: 2 }).ok, false);

    assert.equal(publishHighlight(s, coordinator, { action: "publish", source, event: "e1", version: 3 }).ok, true);
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].entries[0].version, 3);
    assert.equal(s.versions[key], 3);

    const stalePublish = publishHighlight(s, coordinator, {
        action: "publish",
        source,
        event: "e1",
        version: 2,
    });
    assert.equal(stalePublish.ok, false);

    const retracted = applyHandoff(s, source, { action: "retract", event: "e1", version: 4 }, 300);
    assert.deepEqual(retracted, { ok: true, status: "retracted", event: "highlight:e1", version: 4 });
    assert.equal(s.items.length, 0);
    assert.equal(s.pending.length, 0);
    assert.equal(s.versions[key], -4);

    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 3, text: "old" }, 301).ok, false);
    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 5, text: "fresh" }, 302).ok, true);
    assert.equal(s.pending.length, 1);
});

test("pending retraction is monotonic and clears only that source event", () => {
    const s = coordinated([{ source }, { source: other, event: "e2" }]);
    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 1, text: "one" }, 10).ok, true);
    assert.equal(applyHandoff(s, other, { action: "submit", event: "e2", version: 1, text: "two" }, 11).ok, true);
    assert.equal(s.pending.length, 2);

    const retracted = applyHandoff(s, source, { action: "retract", event: "e1", version: 2 }, 12);
    assert.deepEqual(retracted, { ok: true, status: "retracted", event: "highlight:e1", version: 2 });
    assert.equal(s.pending.length, 1);
    assert.equal(s.pending[0].source, other);
    assert.equal(s.items.length, 0);
    assert.equal(s.versions[eventKey(source, "highlight:e1")], -2);

    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 1, text: "old" }, 13).ok, false);
    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 2, text: "old" }, 13).ok, false);
    assert.equal(applyHandoff(s, source, { action: "submit", event: "e1", version: 3, text: "new" }, 14).ok, true);
    assert.equal(s.pending.length, 2);
    assert.equal(publishHighlight(s, coordinator, { action: "publish", source, event: "e1", version: 3 }).ok, true);
    assert.equal(s.items.length, 1);
    assert.equal(s.pending.length, 1);
    assert.equal(s.pending[0].source, other);
});

test("coordinator grouping respects grants and groups a highlight with an existing source message", () => {
    const s = coordinated([{ source }]);
    assert.equal(
        put(s, {
            source,
            event: "reply:msg_1",
            version: 1,
            at: 50,
            kind: "reply",
            text: "source reply",
        }),
        true,
    );
    assert.equal(
        applyHandoff(
            s,
            source,
            { action: "submit", event: "e1", version: 1, text: "highlight", work: "w1", message: "msg_1" },
            100,
        ).ok,
        true,
    );
    assert.equal(s.pending.length, 1);
    assert.equal(publishHighlight(s, coordinator, { action: "publish", source, event: "e1", version: 1 }).ok, true);
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].entries.length, 2);
    assert.equal(s.items[0].entries[0].kind, "reply");
    assert.equal(s.items[0].entries[1].kind, "highlight");
    const review = rows(s, "all", 200);
    assert.equal(review.length, 1);
    assert.equal(review[0].kind, "highlight");
    assert.equal(review[0].group, "w1");

    const scoped = coordinated([{ source, work: "w1" }]);
    assert.equal(
        applyHandoff(scoped, source, { action: "submit", event: "e1", version: 1, text: "x", work: "w2" }, 100).ok,
        false,
    );
    assert.equal(
        applyHandoff(scoped, source, { action: "submit", event: "e1", version: 1, text: "x", work: "w1" }, 100).ok,
        true,
    );
    const before = structuredClone(scoped);
    const override = publishHighlight(scoped, coordinator, {
        action: "publish",
        source,
        event: "e1",
        version: 1,
        work: "w2",
    });
    assert.equal(override.ok, false);
    assert.deepEqual(scoped, before);
    assert.equal(
        publishHighlight(scoped, coordinator, {
            action: "publish",
            source,
            event: "e1",
            version: 1,
            message: "msg_1",
        }).ok,
        true,
    );
    assert.equal(scoped.pending.length, 0);
    assert.equal(scoped.items.length, 1);
    assert.equal(scoped.items[0].entries[0].work, "w1");
    assert.equal(scoped.items[0].entries[0].message, "msg_1");
});

test("corrections cannot silently relink a highlight to another message", () => {
    const s = exact();
    const initial = { action: "submit", event: "e1", version: 1, text: "original", message: "msg_A" };
    assert.equal(applyHandoff(s, source, initial, 100).ok, true);
    assert.equal(applyHandoff(s, source, { ...initial, version: 2, message: "msg_B" }, 110).ok, false);
    assert.equal(applyHandoff(s, source, { ...initial, version: 2, message: undefined }, 120).ok, true);
    assert.equal(s.items[0].entries[0].message, "msg_A");
});

test("corrections preserve or refuse work grouping changes", () => {
    const s = exact();
    const initial = { action: "submit", event: "e1", version: 1, text: "original", work: "group_A" };
    assert.equal(applyHandoff(s, source, initial, 100).ok, true);
    assert.equal(s.items[0].entries[0].work, "group_A");

    const corrected = applyHandoff(s, source, { action: "correct", event: "e1", version: 2, text: "updated" }, 110);
    assert.equal(corrected.ok, true);
    assert.equal(s.items[0].entries[0].work, "group_A", "omitting work preserves the source grouping");

    const before = structuredClone(s);
    const regrouped = applyHandoff(
        s,
        source,
        { action: "submit", event: "e1", version: 3, text: "regrouped", work: "group_B" },
        120,
    );
    assert.equal(regrouped.ok, false);
    assert.deepEqual(s, before);

    const pending = coordinated([{ source, work: "group_A" }]);
    const submit = { action: "submit", event: "e1", version: 1, text: "pending", work: "group_A" };
    assert.equal(applyHandoff(pending, source, submit, 100).ok, true);
    assert.equal(
        applyHandoff(pending, source, { action: "correct", event: "e1", version: 2, text: "pending updated" }, 110).ok,
        true,
    );
    assert.equal(pending.pending[0].work, "group_A");
    const pendingBefore = structuredClone(pending);
    assert.equal(
        applyHandoff(pending, source, { ...submit, version: 3, text: "pending regrouped", work: "group_B" }, 120).ok,
        false,
    );
    assert.deepEqual(pending, pendingBefore);
});

test("handoff manual actions are independent and never impersonate source requests", () => {
    const s = exact();
    assert.equal(
        applyHandoff(
            s,
            source,
            {
                action: "submit",
                event: "e1",
                version: 1,
                text: "needs a manual follow-up",
                manual: true,
                request: { kind: "permission", id: "perm_1" },
            },
            100,
        ).ok,
        true,
    );
    const item = s.items[0];
    assert.deepEqual(item.entries[0].action, { kind: "manual" });
    assert.equal(item.read, 0);

    assert.equal(change(s, { id: item.id, revision: item.revision, op: "read" }, 150), true);
    assert.equal(item.read, item.revision);
    assert.deepEqual(item.entries[0].action, { kind: "manual" });

    assert.equal(
        applyHandoff(s, source, { action: "submit", event: "e1", version: 2, text: "corrected text" }, 160).ok,
        true,
    );
    assert.deepEqual(s.items[0].entries[0].action, { kind: "manual" });
    assert.equal(s.items[0].read, 1);
    assert.equal(s.items[0].revision, 2);

    assert.equal(
        applyHandoff(s, source, { action: "submit", event: "e1", version: 3, text: "done", manual: false }, 170).ok,
        true,
    );
    assert.deepEqual(s.items[0].entries[0].action, { kind: "manual" }, "source cannot resolve a personal follow-up");

    const plain = exact();
    assert.equal(
        applyHandoff(plain, source, { action: "submit", event: "e1", version: 1, text: "plain" }, 100).ok,
        true,
    );
    assert.equal(plain.items[0].entries[0].action, undefined);

    const c = coordinated();
    assert.equal(
        applyHandoff(c, source, { action: "submit", event: "e1", version: 1, text: "manual", manual: true }, 100).ok,
        true,
    );
    assert.equal(
        publishHighlight(c, coordinator, {
            action: "publish",
            source,
            event: "e1",
            version: 1,
            manual: true,
            actionKind: "permission",
        }).ok,
        true,
    );
    assert.deepEqual(c.items[0].entries[0].action, { kind: "manual" });
});

test("native handoff tools use only context identity and recheck access inside the update", async () => {
    let current = coordinated([{ source }]);
    let updating = false;
    const store: Store = {
        read: async (fn) => fn(structuredClone(current)),
        update: async (fn) => {
            updating = true;
            try {
                const draft = structuredClone(current);
                const result = await fn(draft);
                current = structuredClone(draft);
                return result;
            } finally {
                updating = false;
            }
        },
    };
    const access = new Map<string, boolean>([
        [source, true],
        [coordinator, true],
        [other, true],
    ]);
    const allowCalls: string[] = [];
    const allowed = async (id: string) => {
        assert.equal(updating, true, "allowed must recheck inside the store update");
        allowCalls.push(id);
        return access.get(id) === true;
    };

    type NativeTool = {
        name: string;
        options?: { codemode?: boolean };
        execute: (input: unknown, context: { sessionID: string }) => Promise<{ content?: unknown }>;
    };
    const tools: NativeTool[] = [];
    const ctx = {
        tool: {
            transform: async (fn: (editor: { add: (tool: NativeTool) => void }) => void | Promise<void>) => {
                await fn({ add: (tool) => tools.push(tool) });
            },
        },
    } as unknown as Plugin.Context;

    await registerHandoffs(ctx, store, allowed);
    assert.deepEqual(
        tools.map((tool) => tool.name),
        ["inbox_handoff", "inbox_curate"],
    );
    assert.equal(
        tools.every((tool) => tool.options?.codemode === false),
        true,
    );

    async function run(tool: NativeTool, sessionID: string, input: unknown) {
        const result = await tool.execute(input, { sessionID });
        assert.equal(typeof result.content, "string");
        return JSON.parse(result.content as string);
    }

    const sourceTool = tools[0];
    const curateTool = tools[1];

    const submitted = await run(sourceTool, source, {
        action: "submit",
        event: "e1",
        version: 1,
        text: "from context",
        source: other,
    });
    assert.equal(submitted.ok, true);
    assert.equal(submitted.status, "pending");
    assert.equal(current.pending[0].source, source);
    assert.equal(current.pending[0].text, "from context");

    access.set(source, false);
    const blocked = await run(sourceTool, source, { action: "submit", event: "e1", version: 2, text: "blocked" });
    assert.equal(blocked.ok, false);
    assert.equal(current.pending.length, 1);
    assert.equal(current.pending[0].version, 1);

    const listBlocked = await run(curateTool, coordinator, { action: "list" });
    assert.equal(listBlocked.ok, true);
    assert.deepEqual(listBlocked.pending, []);
    assert.equal(current.pending.length, 1, "temporary source unavailability preserves pending data");

    access.set(source, true);
    const updated = await run(sourceTool, source, { action: "correct", event: "e1", version: 2, text: "updated" });
    assert.equal(updated.ok, true);
    assert.equal(current.pending.length, 1);
    assert.equal(current.pending[0].version, 2);

    const sourceList = await run(curateTool, source, { action: "list" });
    assert.equal(sourceList.ok, false);
    const sourcePublish = await run(curateTool, source, {
        action: "publish",
        source,
        event: "e1",
        version: 2,
    });
    assert.equal(sourcePublish.ok, false);

    const listed = await run(curateTool, coordinator, { action: "list" });
    assert.equal(listed.ok, true);
    assert.equal(listed.pending.length, 1);
    assert.deepEqual(listed.pending[0], {
        source,
        event: "highlight:e1",
        version: 2,
        at: listed.pending[0].at,
        text: "updated",
    });

    const published = await run(curateTool, coordinator, {
        action: "publish",
        source,
        event: "highlight:e1",
        version: 2,
    });
    assert.equal(published.ok, true);
    assert.equal(published.status, "published");
    assert.equal(current.pending.length, 0);
    assert.equal(current.items.length, 1);
    assert.equal(current.items[0].entries[0].text, "updated");

    // A source can still retract an authorized highlight when the destination is temporarily unavailable.
    await run(sourceTool, source, { action: "submit", event: "e2", version: 1, text: "second" });
    await run(curateTool, coordinator, { action: "publish", source, event: "e2", version: 1 });
    assert.equal(current.items.length, 2);
    access.set(coordinator, false);
    const offlineSubmit = await run(sourceTool, source, {
        action: "submit",
        event: "e3",
        version: 1,
        text: "offline destination",
    });
    assert.equal(offlineSubmit.ok, false);
    const offlineRetract = await run(sourceTool, source, { action: "retract", event: "e2", version: 2 });
    assert.equal(offlineRetract.ok, true);
    assert.equal(offlineRetract.status, "retracted");
    assert.equal(current.items.length, 1);
    assert.equal(current.items[0].entries[0].event, "highlight:e1");
    access.set(coordinator, true);

    access.set(source, false);
    const staleBlocked = await run(sourceTool, source, { action: "retract", event: "e1", version: 3 });
    assert.equal(staleBlocked.ok, false);
    assert.equal(current.items.length, 1);
    access.set(source, true);

    current.settings = { sessions: [owner], coordinator, grants: [] };
    const revoked = await run(sourceTool, source, { action: "retract", event: "e1", version: 3 });
    assert.equal(revoked.ok, false);
    assert.equal(current.items.length, 1);

    assert.equal(
        allowCalls.every((id) => id === source || id === coordinator),
        true,
    );
});

test("handoff payloads cannot inject reply previews or project highlight text as a preview", () => {
    const s = exact();
    assert.equal(
        applyHandoff(
            s,
            source,
            {
                action: "submit",
                event: "e1",
                version: 1,
                text: "Release ready for review",
                preview: "INJECTED_HANDOFF_PREVIEW",
            },
            100,
        ).ok,
        true,
    );
    const stored = s.items[0].entries[0] as Entry & { preview?: unknown };
    assert.equal("preview" in stored, false);
    const shown = rows(s, "all", 0)[0] as Row & { preview?: unknown };
    assert.equal("preview" in shown, false);
    const serialized = JSON.stringify(shown);
    assert.equal(serialized.includes("INJECTED_HANDOFF_PREVIEW"), false);
    assert.equal(serialized.includes("Release ready for review"), false);

    // Coordinator curation also rebuilds published entries without unknown preview data.
    const curated = coordinated();
    assert.equal(
        applyHandoff(
            curated,
            source,
            {
                action: "submit",
                event: "e2",
                version: 1,
                text: "Curation candidate",
                preview: "INJECTED_PENDING_PREVIEW",
            },
            100,
        ).ok,
        true,
    );
    assert.equal(
        publishHighlight(curated, coordinator, { action: "publish", source, event: "e2", version: 1 }).ok,
        true,
    );
    const published = curated.items[0].entries[0] as Entry & { preview?: unknown };
    assert.equal("preview" in published, false);
    assert.equal(JSON.stringify(rows(curated, "all", 0)).includes("INJECTED_PENDING_PREVIEW"), false);
    assert.equal(JSON.stringify(rows(curated, "all", 0)).includes("Curation candidate"), false);
});
