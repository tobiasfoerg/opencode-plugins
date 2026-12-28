import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import {
    createWindowHost,
    disclosureStore,
    emptyView,
    filterRows,
    row,
    type MockNode,
    type MockReply,
    type MockState,
} from "./window-host.ts";
import { SNOOZE_MS, type InboxRow } from "../../src/lib/gui-rows.ts";
import { unavailable, unexpected } from "../../src/lib/gui-client.ts";
import type { Preferences, Query } from "../../src/lib/types.ts";

const captured = vi.hoisted(() => ({
    setup: undefined as ((ctx: unknown) => void) | undefined,
    viewport: undefined as { first: number; size: number } | undefined,
}));

vi.mock("@opencode/plugin", () => ({
    default: {
        defineWindow(setup: (ctx: unknown) => void) {
            captured.setup = setup;
            return {};
        },
    },
}));

vi.mock("@opencode/ui", () => {
    const make = (type: string, props: Record<string, unknown>, children: unknown[] = []) => ({
        type,
        ...props,
        children: [children].flat(),
    });
    return {
        default: {
            text: (content: string | number, props: Record<string, unknown> = {}) => ({
                type: "text",
                ...props,
                text: String(content),
            }),
            rich: (items: unknown[], props: Record<string, unknown> = {}) => make("rich", { ...props, items }),
            button: (props: Record<string, unknown>) => make("button", props),
            iconButton: (props: Record<string, unknown>) => make("iconButton", props),
            row: (props: Record<string, unknown>, children: unknown[] = []) => make("row", props, children),
            col: (props: Record<string, unknown>, children: unknown[] = []) => make("col", props, children),
            frame: (props: Record<string, unknown>, children: unknown[] = []) => make("frame", props, children),
            box: (props: Record<string, unknown>, children: unknown[] = []) => make("box", props, children),
            badge: (props: Record<string, unknown>) => make("badge", props),
            pill: (props: Record<string, unknown>) => make("pill", props),
            icon: (props: Record<string, unknown>) => make("icon", props),
            spacer: (props: Record<string, unknown> = {}) => make("spacer", props),
            select: (props: Record<string, unknown>) => make("select", props),
            switch: (props: Record<string, unknown>) => make("switch", props),
            loader: (props: Record<string, unknown> = {}) => make("loader", props),
            divider: (props: Record<string, unknown> = {}) => make("divider", props),
            tabs: (props: Record<string, unknown>) => make("tabs", props),
            virtualList: (props: { count: number; scrollToIndex?: number; renderRow: (index: number) => MockNode }) => {
                const viewport = captured.viewport;
                if (viewport && props.scrollToIndex !== undefined) {
                    if (props.scrollToIndex < viewport.first) viewport.first = props.scrollToIndex;
                    if (props.scrollToIndex >= viewport.first + viewport.size)
                        viewport.first = props.scrollToIndex - viewport.size + 1;
                }
                const start = viewport?.first ?? 0;
                const length = Math.min(viewport?.size ?? props.count, props.count - start);
                return make(
                    "virtualList",
                    props,
                    Array.from({ length }, (_, i) => props.renderRow(start + i)),
                );
            },
            collapsible: (props: Record<string, unknown>, children: unknown[] = []) =>
                make("collapsible", props, children),
            tooltip: (props: Record<string, unknown>, children: unknown[] = []) => make("tooltip", props, children),
            settingsRow: (props: Record<string, unknown>, control?: unknown) =>
                make("settingsRow", props, control ? [control] : []),
            settingsList: (props: Record<string, unknown>, rows: unknown[] = []) => make("settingsList", props, rows),
        },
    };
});

// Evaluate the public GUI entry against the mocked Rune host modules.
import "../../src/gui.ts";

function host(store?: ReturnType<typeof disclosureStore>) {
    const setup = captured.setup;
    if (!setup) throw new Error("GUI setup was not registered");
    return createWindowHost(setup, store);
}

function nodesOf(node: MockNode | null | undefined): MockNode[] {
    if (!node) return [];
    const result: MockNode[] = [];
    const visit = (current: MockNode) => {
        result.push(current);
        for (const child of current.children ?? []) visit(child);
    };
    visit(node);
    return result;
}

function findIn(node: MockNode | null | undefined, key: string): MockNode | undefined {
    return nodesOf(node).find((item) => item.key === key);
}

function textOf(node: MockNode | null | undefined): string {
    return nodesOf(node)
        .map((item) => (typeof item.text === "string" ? item.text : ""))
        .filter(Boolean)
        .join(" ");
}

function primaryCalls(h: ReturnType<typeof host>) {
    return h.calls.filter((call) => call.method === "list" && (call.input as Query).filter !== "all");
}

function changeCalls(h: ReturnType<typeof host>) {
    return h.calls.filter((call) => call.method === "change");
}

function listCalls(h: ReturnType<typeof host>) {
    return h.calls.filter((call) => call.method === "list");
}

test("registers the native Rune panel, settings page, commands and read-only sidebar refresh", async () => {
    const h = host();
    assert.equal(h.panel().id, "inbox");
    assert.equal(h.panel().title, "Inbox");
    assert.match(h.panel().description ?? "", /Unread replies/);
    assert.equal(h.settings("inbox").id, "inbox");
    assert.equal(h.settings("inbox").title, "Inbox");
    assert.equal(h.settings("inbox").entries, undefined, "no unreachable search targets");
    assert.equal(h.commands.show.title, "Inbox: Show panel");
    assert.equal(h.commands.settings.title, "Inbox: Settings");
    assert.equal(h.commands["first-unread"].requiresSession, true);
    assert.equal(h.commands["next-unread"].requiresSession, true);
    assert.deepEqual(h.state.subscription, { type: "rpc.inbox.", options: { server: "*" } });

    const now = 5_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        h.state.defaultView = () => ({
            ...emptyView([
                row({
                    id: "a",
                    source: "one",
                    message: "m-a",
                    kind: "reply",
                    unread: true,
                    at: now - 2 * 3_600_000,
                    group: "work-1",
                }),
            ]),
            names: { one: "Project planning" },
        });
        h.render();
        await h.flush();
        assert.deepEqual(
            h.calls.map((call) => ({ method: call.method, input: call.input, options: call.options })),
            [
                {
                    method: "list",
                    input: { sessionID: "one" },
                    options: { server: "remote", directory: "/repo" },
                },
                {
                    method: "list",
                    input: { sessionID: "one", filter: "all" },
                    options: { server: "remote", directory: "/repo" },
                },
            ],
        );
        const text = h.text();
        assert.match(text, /Inbox/);
        assert.match(text, /Reply/);
        assert.match(text, /Project planning · Reply/);
        assert.match(text, /REL\(-2,hour\)/);
        assert.doesNotMatch(text, /m-a|work-1|Source session/);
        assert.match(text, /Read-only review/);
        assert.match(text, /never marks it read/);
        assert.equal(h.get("row-a").role, "listitem");
        assert.equal(h.get("open-a").role, "button");
        assert.equal(h.get("open-a").text, undefined);
        assert.equal(h.get("open-a").selected, true);
        assert.match(String(h.get("open-a").label), /Reply · Unread · Project planning/);
        assert.match(String(h.get("open-a").label), /CLIENT_TIME\(4992800000,monthDayYearTime\)/);
        assert.match(String(h.get("open-a").help), /Received CLIENT_TIME\(4992800000,monthDayYearTime\)/);
        assert.equal(h.find("badge-unread"), undefined);
        assert.equal(h.find("menu-a"), undefined);
        assert.equal(findIn(h.get("row-a"), "open-a")?.key, "open-a");
        assert.equal(h.find("preferences"), undefined);
        assert.equal(h.find("subscriptions"), undefined);
        assert.equal(h.find("open-settings")?.type, "iconButton");
        assert.equal(h.get("open-settings").label, "Inbox settings");
        assert.equal(h.get("first-unread").disabled, false);
        assert.equal(h.get("next-unread").disabled, false);
        assert.ok(h.calls.every((call) => call.method === "list"));

        // Opening the row opens the source and never mutates or marks read.
        await h.press("open-a");
        assert.deepEqual(h.state.scrollCalls[0], {
            sessionId: "one",
            messageId: "m-a",
            options: { highlight: true },
        });
        assert.match(h.text(), /Opened the item in Project planning\./);
        assert.equal(h.calls.length, 2);
        assert.equal(changeCalls(h).length, 0);
        assert.ok(h.calls.every((call) => call.method === "list"));
    } finally {
        clock.mockRestore();
    }
});

test("main sidebar shows a trailing count pill, hides zero, tracks active state and opens Inbox", async () => {
    const h = host();
    h.state.defaultView = (query) =>
        query.sessionID === "one"
            ? emptyView([
                  row({ id: "unread-one", source: "one", unread: true }),
                  row({ id: "read-one", source: "one", unread: false }),
              ])
            : emptyView();
    let slot = h.renderSlot();
    await h.flush();
    assert.deepEqual(listCalls(h), [
        {
            method: "list",
            input: { sessionID: "one", filter: "all" },
            options: { server: "remote", directory: "/repo" },
        },
    ]);
    slot = h.renderSlot();
    const main = findIn(slot, "open-inbox-sidebar");
    assert.equal(slot?.key, "inbox-sidebar");
    assert.equal(main?.key, "open-inbox-sidebar");
    assert.equal(main?.role, "button");
    assert.equal(main?.label, "Inbox, 1 unread. Open Inbox.");
    assert.equal(main?.selected, false);
    assert.equal(main?.disabled, false);
    assert.equal(findIn(slot, "sidebar-label")?.text, "Inbox");
    assert.equal(findIn(slot, "inbox-sidebar-pill")?.text, "1");
    assert.equal(findIn(slot, "inbox-urgent-header")?.text, undefined);
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "1");
    assert.equal(textOf(findIn(slot, "inbox-urgent-header")), "Needs attention 1");
    assert.equal(findIn(slot, "open-inbox-urgent-unread-one")?.role, "button");
    const slotText = textOf(slot);
    assert.match(slotText, /^Inbox 1 Needs attention 1 Reply (REL_NOW|CLIENT_TIME\(1000,monthDayYear\))$/);
    assert.doesNotMatch(slotText, /Inbox \(1\)/);

    await main?.onPress?.();
    assert.equal(h.state.panelOpened, "inbox");
    assert.equal(h.state.panelState, "selected");
    slot = h.renderSlot();
    await h.flush();
    assert.equal(findIn(slot, "open-inbox-sidebar")?.selected, true);
    assert.equal(findIn(slot, "inbox-sidebar-pill")?.text, "1");

    h.state.defaultView = (query) =>
        query.sessionID === "one" ? emptyView([row({ id: "read", source: "one", unread: false })]) : emptyView();
    h.emitChanged();
    await h.flush();
    h.render();
    await h.flush();
    slot = h.renderSlot();
    await h.flush();
    assert.equal(findIn(slot, "inbox-sidebar-pill"), undefined);
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "0");
    assert.equal(findIn(slot, "open-inbox-sidebar")?.label, "Open Inbox");
    assert.equal(textOf(slot), "Inbox Needs attention 0 All caught up");

    h.emitRouted({ id: "two", serverId: "remote", directory: "/work" });
    h.renderSlot();
    await h.flush();
    assert.deepEqual(listCalls(h).at(-1), {
        method: "list",
        input: { sessionID: "two", filter: "all" },
        options: { server: "remote", directory: "/work" },
    });
    assert.equal(findIn(h.renderSlot(), "inbox-sidebar-pill"), undefined);

    h.emitRouted(undefined);
    slot = h.renderSlot();
    assert.equal(findIn(slot, "open-inbox-sidebar")?.disabled, true);
});

// Measure the plugin tree in logical points. In 2.6.7 Sessions mode the next
// four native rows are 28 points high with 3-point gaps (navigation/list.rs).
// Report their offsets from the slot top, ignoring constant host/peer insets.
function geometry(h: ReturnType<typeof host>, count?: number, folded = false) {
    const root = h.renderSlot()!;
    assert.equal(h.slot().order, 50);
    assert.equal(root.key, "inbox-sidebar");
    assert.equal(root.shrink, false);
    const children = root.children!;
    assert.deepEqual(
        children.map((child) => child.key),
        ["open-inbox-sidebar", "inbox-urgent-header", ...(folded ? [] : ["inbox-urgent-rows"])],
    );
    let bottom = 0;
    const starts = children.map((child) => {
        assert.equal(child.shrink, false);
        const top = bottom + Number(child.mt ?? 0);
        bottom = top + Number(child.h);
        return top;
    });
    assert.deepEqual(starts, folded ? [0, 40] : [0, 40, 71]);
    assert.equal(bottom, root.h);
    assert.deepEqual(
        [0, 31, 62, 93].map((offset) => bottom + offset),
        folded ? [68, 99, 130, 161] : [161, 192, 223, 254],
    );
    assert.equal(findIn(root, "inbox-urgent-count")?.text, count?.toString());
    const rows = nodesOf(root).filter((node) => node.role === "listitem");
    assert.equal(rows.length, folded ? 0 : Math.min(count ?? 0, 3));
    for (const item of rows) assert.equal(item.h, 28);
    if (count === undefined) assert.equal(findIn(root, "inbox-sidebar-pill"), undefined);
    if (!rows.length)
        assert.equal(nodesOf(root).filter((node) => node.key?.startsWith("open-inbox-urgent-")).length, 0);
    return root;
}

test("Sessions action offsets stay fixed through 3 → 0 → loading → 1, panel changes, errors, Home and drafts", async () => {
    const h = host();
    const items = [1, 2, 3].map((i) => row({ id: `item${i}`, edit: 1, preview: `private ${i}`, message: `msg${i}` }));
    h.state.defaultView = () => ({ ...emptyView(items), writable: true });
    geometry(h);
    await h.flush();
    const full = geometry(h, 3);
    const old = findIn(full, "open-inbox-urgent-item1")!;
    h.state.defaultView = () => emptyView(items.map((item) => ({ ...item, unread: false })));
    h.emitChanged();
    assert.doesNotMatch(JSON.stringify(geometry(h)), /private/);
    await h.flush();
    geometry(h, 0);
    let complete!: (reply: MockReply) => void;
    h.state.autoCounts = false;
    h.state.replies.push({
        promise: new Promise((resolve) => {
            complete = resolve;
        }),
    });
    h.emitChanged();
    assert.match(textOf(geometry(h)), /Loading/);
    h.state.defaultView = () => emptyView([items[0]]);
    complete({ output: emptyView([items[0]]) });
    await h.flush();
    const main = findIn(geometry(h, 1), "open-inbox-sidebar")!;
    await main.onKey?.({ keyName: "Enter" });
    h.render();
    await h.flush();
    assert.equal(findIn(geometry(h, 1), "open-inbox-sidebar")?.selected, true);
    h.closePanel();
    assert.equal(findIn(geometry(h, 1), "open-inbox-sidebar")?.selected, false);
    h.emitConnected(false);
    assert.match(textOf(geometry(h)), /unavailable/);
    h.emitConnected(true);
    await h.flush();
    geometry(h, 1);
    h.state.replies.push({ offline: true });
    h.emitChanged();
    await h.flush();
    assert.match(textOf(geometry(h)), /unavailable/);
    const calls = h.calls.length;
    for (const kind of ["home", "draft", "automations", "settings"]) {
        // The route may change before the old routed session disappears.
        h.emitScreen({ kind, server: "remote", directory: "/other" });
        const idle = geometry(h);
        assert.equal(findIn(idle, "open-inbox-sidebar")?.disabled, true);
        assert.doesNotMatch(JSON.stringify(idle), /private|msg1/);
    }
    h.emitRouted(undefined);
    geometry(h);
    await old.onKey?.({ keyName: "Enter" });
    await main.onPress?.();
    await h.flush();
    assert.equal(h.state.panelState, "closed");
    assert.equal(h.state.scrollCalls.length, 0);
    assert.equal(h.calls.length, calls);
    assert(h.calls.every((call) => call.method === "list"));
});

test("folding alone changes height; only one boolean survives across screens, windows and reopen", async () => {
    const store = disclosureStore();
    const h = host(store);
    const other = host(store);
    h.state.defaultView = () => ({ ...emptyView([row({ id: "private", message: "m", edit: 0 })]), writable: true });
    geometry(h);
    geometry(other);
    await h.flush();
    const slot = geometry(h, 1);
    const header = findIn(slot, "inbox-urgent-header")!;
    await header.onKey?.({ keyName: " " });
    await header.onPress?.();
    geometry(h, 1, true);
    geometry(other, 0, true);
    h.emitChanged();
    geometry(h, undefined, true);
    await h.flush();
    geometry(h, 1, true);
    h.emitRouted(undefined);
    geometry(h, undefined, true);
    const stale = findIn(h.renderSlot(), "inbox-urgent-header")!;
    h.state.defaultView = () => emptyView();
    h.emitRouted({ id: "two", serverId: "remote", directory: "/work" });
    geometry(h, undefined, true);
    await h.flush();
    await stale.onPress?.();
    geometry(h, 0, true);
    const reopened = host(store);
    geometry(reopened, undefined, true);
    await reopened.flush();
    await findIn(geometry(reopened, 0, true), "inbox-urgent-header")!.onPress?.();
    geometry(other, 0);
    geometry(h, 0);
    await findIn(slot, "open-inbox-urgent-private")!.onPress?.();
    assert.deepEqual(store.writes, [false, true]);
    for (const window of [h, other, reopened]) {
        assert(window.calls.every((call) => call.method === "list"));
        assert.equal(window.state.scrollCalls.length, 0);
        assert.equal(window.state.panelOpened, undefined);
    }
});

test("scope mismatches, same-id workspace and server changes reject late lists and detached actions", async () => {
    const h = host();
    const secret = {
        ...emptyView([row({ id: "same", preview: "private old", message: "old", edit: 1 })]),
        writable: true,
    };
    h.state.defaultView = () => secret;
    h.render();
    await h.flush();
    const original = geometry(h, 1);
    h.state.autoCounts = false;
    let complete!: (reply: MockReply) => void;
    h.state.replies.push({
        promise: new Promise((resolve) => {
            complete = resolve;
        }),
    });
    h.closePanel();
    h.emitChanged();
    geometry(h);
    const before = h.calls.length;
    h.emitScreen({ kind: "session", server: "remote", sessionId: "one", directory: "/new" });
    geometry(h);
    assert.equal(h.calls.length, before);
    h.state.defaultView = () => emptyView([row({ id: "same", preview: "current", message: "new", edit: 1 })]);
    h.emitRouted({ id: "one", serverId: "remote", directory: "/new" });
    geometry(h);
    await h.flush();
    complete({ output: secret });
    await h.flush();
    const fresh = geometry(h, 1);
    assert.equal(findIn(fresh, "sidebar-urgent-title")?.text, "current");
    assert.doesNotMatch(JSON.stringify(fresh), /private old/);
    await findIn(original, "open-inbox-sidebar")!.onPress?.();
    await findIn(original, "inbox-urgent-header")!.onPress?.();
    await findIn(original, "open-inbox-urgent-same")!.onPress?.();
    assert.equal(h.state.scrollCalls.length, 0);
    assert.equal(h.state.panelOpened, undefined);
    assert.equal(h.calls.length, before + 1);
    assert.deepEqual(h.calls.at(-1)?.options, { server: "remote", directory: "/new" });
    h.state.server = "another";
    h.emitServersChanged();
    geometry(h);
    await findIn(fresh, "open-inbox-urgent-same")!.onKey?.({ keyName: "Enter" });
    assert.equal(h.calls.length, before + 1);
    h.emitRouted({ id: "one", serverId: "another", directory: "/new" });
    geometry(h);
    await h.flush();
    await findIn(geometry(h, 1), "open-inbox-urgent-same")!.onPress?.();
    await h.flush();
    assert.equal(h.state.scrollCalls.length, 1);
    assert.equal(h.state.scrollCalls[0].messageId, "new");
    assert(h.calls.every((call) => call.method === "list"));
    assert.deepEqual(h.calls.at(-1)?.options, { server: "another", directory: "/new" });
});

test("2.6.7 sends raw sidecar route/slot keys and local session, RPC and change-event keys", async () => {
    for (const panel of [true, false]) {
        const h = host();
        h.state.server = "local";
        h.emitRouted({ id: "one", serverId: "local", directory: "/repo" });
        const route = { kind: "session", sessionId: "one", server: "sidecar", directory: "/repo" };
        let revision = 1;
        h.state.defaultView = () => ({
            ...emptyView([row({ id: "entry", message: "anchor", revision, edit: 3 })]),
            writable: true,
        });
        h.state.pendingScroll = true;
        geometry(h);
        await h.flush();
        const before = geometry(h, 1);
        assert.deepEqual(
            h.calls.map((call) => call.options),
            [{ server: "local", directory: "/repo" }],
        );
        revision++;
        for (const server of ["sidecar", "remote", "local/", ""]) h.emitChanged({ server });
        assert.equal(h.calls.length, 1);
        h.emitChanged({ server: "local" });
        geometry(h);
        await h.flush();
        await findIn(before, "open-inbox-urgent-entry")!.onPress?.();
        assert.equal(h.state.scrollCalls.length, 0);
        const updated = geometry(h, 1);
        if (panel) {
            await findIn(updated, "open-inbox-sidebar")!.onPress?.();
            h.render();
            await h.flush();
            await h.press("open-entry");
        } else await findIn(updated, "open-inbox-urgent-entry")!.onPress?.();
        assert.equal(h.state.scrollCalls[0].messageId, "anchor");
        assert.equal(changeCalls(h).length, 0);
        h.emitScreen(route);
        geometry(h, 1);
        h.emitTimelineAnchor("anchor");
        await h.flush();
        assert.deepEqual(
            changeCalls(h).map((call) => call.input),
            [{ sessionID: "one", id: "entry", revision: 2, edit: 3, op: "read" }],
        );
        for (const call of h.calls) assert.deepEqual(call.options, { server: "local", directory: "/repo" });
    }
});

test("local authority is never inferred from an absent key, a different peer or a similar spelling", async () => {
    const raw = { kind: "session", sessionId: "one", server: "sidecar", directory: "/repo" };
    for (const override of [
        { server: "sidecar/" },
        { server: "remote" },
        { server: "LOCAL" },
        { server: undefined },
        { sessionId: undefined },
        { sessionId: "two" },
        { directory: "/elsewhere" },
        { directory: undefined },
    ]) {
        const h = host();
        h.state.server = "local";
        h.emitRouted({ id: "one", serverId: "local", directory: "/repo" });
        h.state.pendingScroll = true;
        h.state.defaultView = () => ({
            ...emptyView([row({ id: "entry", message: "anchor", edit: 0 })]),
            writable: true,
        });
        geometry(h);
        await h.flush();
        const prior = findIn(geometry(h, 1), "open-inbox-urgent-entry")!;
        await prior.onPress?.();
        h.emitScreen({ ...raw, ...override });
        geometry(h);
        h.render();
        await prior.onPress?.();
        assert.equal(h.state.scrollCalls.length, 1);
        assert.equal(h.calls.length, 1);
        h.emitScreen(raw);
        h.emitTimelineAnchor("anchor");
        await h.flush();
        assert.equal(changeCalls(h).length, 0);
    }
    const h = host();
    h.state.server = "local";
    h.emitRouted({ id: "one", serverId: "local", directory: "/repo" });
    h.state.server = "";
    geometry(h);
    h.render();
    assert.equal(h.calls.length, 0);
    h.state.server = "remote";
    h.emitServersChanged();
    geometry(h);
    h.emitRouted({ id: "one", serverId: "remote", directory: "/repo" });
    h.emitScreen(raw);
    geometry(h);
    assert.equal(h.calls.length, 0);
    h.emitScreen({ ...raw, server: "remote" });
    geometry(h);
    await h.flush();
    assert.deepEqual(
        h.calls.map((call) => call.options.server),
        ["remote"],
    );
});

test("Needs attention sidebar activation opens then marks only its displayed unread revision read", async () => {
    for (const activation of ["press", "key"] as const) {
        const h = host();
        const item = row({ id: `side-${activation}`, source: "one", message: "m-side", revision: 8, edit: 4 });
        h.state.defaultView = () => ({ ...emptyView([structuredClone(item)]), writable: true });
        let slot = h.renderSlot();
        await h.flush();
        slot = h.renderSlot();
        const button = findIn(slot, `open-inbox-urgent-${item.id}`)!;
        if (activation === "press") await button.onPress?.();
        else await button.onKey?.({ keyName: "Enter" });
        await h.flush();
        assert.deepEqual(h.state.scrollCalls.at(-1), {
            sessionId: "one",
            messageId: "m-side",
            options: { highlight: true },
        });
        assert.deepEqual(changeCalls(h).at(-1)?.input, {
            sessionID: "one",
            id: item.id,
            revision: 8,
            edit: 4,
            op: "read",
        });
        assert.equal(h.state.dialogs.length, 0);
    }
});

test("sidebar attention activation stays passive when read-only, navigation fails, or its callback is stale", async () => {
    const h = host();
    const item = row({ id: "side-stale", source: "one", message: "m-side" });
    h.state.defaultView = () => emptyView([structuredClone(item)]);
    let slot = h.renderSlot();
    await h.flush();
    slot = h.renderSlot();
    const stale = findIn(slot, "open-inbox-urgent-side-stale")!;
    h.emitRouted({ id: "two", serverId: "remote", directory: "/work" });
    await h.flush();
    await stale.onPress?.();
    assert.equal(changeCalls(h).length, 0);

    const readonly = host();
    readonly.state.defaultView = () => emptyView([structuredClone(item)]);
    slot = readonly.renderSlot();
    await readonly.flush();
    slot = readonly.renderSlot();
    await findIn(slot, "open-inbox-urgent-side-stale")?.onPress?.();
    await readonly.flush();
    assert.equal(changeCalls(readonly).length, 0);

    const failed = host();
    failed.state.defaultView = () => ({ ...emptyView([structuredClone(item)]), writable: true });
    failed.state.tabResult = null;
    slot = failed.renderSlot();
    await failed.flush();
    slot = failed.renderSlot();
    await findIn(slot, "open-inbox-urgent-side-stale")?.onPress?.();
    await failed.flush();
    assert.equal(changeCalls(failed).length, 0);
});

test("Needs attention disclosure stays collapsed across same-scope refreshes, updates its count, and ignores stale children", async () => {
    const h = host();
    h.state.defaultView = () => ({
        ...emptyView([row({ id: "disclose-a", source: "one", message: "m-a" })]),
        writable: true,
    });
    let slot = h.renderSlot();
    await h.flush();
    slot = h.renderSlot();
    const header = findIn(slot, "inbox-urgent-header")!;
    const detachedChild = findIn(slot, "open-inbox-urgent-disclose-a")!;
    assert.equal(header.role, "button");
    assert.match(String(header.label), /Needs attention, 1 item, expanded/);
    await header.onKey?.({ keyName: "Enter" });
    slot = h.renderSlot();
    assert.equal(findIn(slot, "inbox-urgent-rows"), undefined);
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "1");
    assert.match(String(findIn(slot, "inbox-urgent-header")?.label), /collapsed/);

    await detachedChild.onPress?.();
    assert.equal(h.state.scrollCalls.length, 0);
    assert.equal(changeCalls(h).length, 0);

    h.state.defaultView = () => ({
        ...emptyView([
            row({ id: "disclose-a", source: "one", message: "m-a" }),
            row({ id: "disclose-b", source: "one", message: "m-b" }),
        ]),
        writable: true,
    });
    h.emitChanged();
    await h.flush();
    slot = h.renderSlot();
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "2");
    assert.equal(findIn(slot, "inbox-urgent-rows"), undefined, "same-scope refresh preserves collapsed state");
    assert.match(String(findIn(slot, "inbox-urgent-header")?.label), /Needs attention, 2 items, collapsed/);
    await findIn(slot, "inbox-urgent-header")?.onPress?.();
    slot = h.renderSlot();
    assert.ok(findIn(slot, "open-inbox-urgent-disclose-b"));
});

test("panel Needs attention click and Enter mark read; other filters and detached handlers stay passive", async () => {
    for (const activation of ["press", "key"] as const) {
        const h = host();
        const item = row({ id: `panel-${activation}`, source: "one", message: "m-panel", revision: 9, edit: 2 });
        h.state.defaultView = () => ({ ...emptyView([structuredClone(item)]), writable: true });
        h.render();
        await h.flush();
        const button = h.get(`open-${item.id}`);
        if (activation === "press") await button.onPress?.();
        else await button.onKey?.({ keyName: "Enter" });
        await h.flush();
        assert.deepEqual(changeCalls(h).at(-1)?.input, {
            sessionID: "one",
            id: item.id,
            revision: 9,
            edit: 2,
            op: "read",
        });
        assert.equal(h.state.toasts.at(-1)?.actions?.[0]?.label, "Undo");
    }

    const h = host();
    const item = row({ id: "passive", source: "one", message: "m-passive" });
    h.state.defaultView = () => ({ ...emptyView([structuredClone(item)]), writable: true });
    h.render();
    await h.flush();
    const detached = h.get("open-passive");
    await h.change("view-tabs", "all");
    await detached.onPress?.();
    assert.equal(changeCalls(h).length, 0, "a detached Needs attention callback must not write");
    await h.press("open-passive");
    assert.equal(changeCalls(h).length, 0, "All remains passive");
});

test("an accepted timeline jump alone never acknowledges an unseen item on either surface", async () => {
    for (const panel of [true, false]) {
        for (const mode of ["late", "stale", "fallback", "missing"]) {
            const h = host();
            h.state.pendingScroll = true;
            h.state.scrollResult = mode !== "fallback";
            h.state.defaultView = () => ({
                ...emptyView([row({ id: "x", message: "target", edit: 4, action: "permission" })]),
                writable: true,
            });
            if (panel) h.render();
            else h.renderSlot();
            await h.flush();
            if (panel) await h.press("open-x");
            else await findIn(h.renderSlot(), "open-inbox-urgent-x")!.onPress?.();
            await h.flush();
            h.emitTimelineAnchor("other");
            assert.equal(changeCalls(h).length, 0);
            if (mode === "stale") h.emitChanged();
            if (mode !== "missing") h.emitTimelineAnchor("target");
            await h.flush();
            assert.equal(changeCalls(h).length, mode === "late" ? 1 : 0);
            if (mode === "late") assert.equal((changeCalls(h)[0].input as { op: string }).op, "read");
        }
    }
});

test("a confirmed multi-step anchor acknowledges the displayed final reply only", async () => {
    const h = host();
    h.state.pendingScroll = true;
    h.state.defaultView = () => ({
        ...emptyView([row({ id: "final", message: "last", turnAnchor: "first", edit: 1 })]),
        writable: true,
    });
    h.render();
    await h.flush();
    await h.press("open-final");
    assert.equal(h.state.scrollCalls[0].messageId, "last");
    h.emitTimelineAnchor("unrelated");
    assert.equal(changeCalls(h).length, 0);
    h.emitTimelineAnchor("first");
    await h.flush();
    assert.deepEqual(
        changeCalls(h).map((call) => call.input),
        [{ id: "final", edit: 1, revision: 1, sessionID: "one", op: "read" }],
    );
});

test("linked highlights wait for the requested source and write only the original coordinator receipt", async () => {
    for (const panel of [true, false])
        for (const message of [undefined, "target"])
            for (const interrupted of [false, true]) {
                const h = host();
                h.state.pendingScroll = true;
                h.state.defaultView = () => ({
                    ...emptyView([row({ id: "link", source: "two", kind: "highlight", edit: 3, message })]),
                    writable: true,
                });
                if (panel) h.render();
                else h.renderSlot();
                await h.flush();
                if (panel) await h.press("open-link");
                else await findIn(h.renderSlot(), "open-inbox-urgent-link")!.onPress?.();
                assert.equal(changeCalls(h).length, 0);
                if (interrupted) h.emitRouted({ id: "other", serverId: "remote", directory: "/repo" });
                h.emitRouted({ id: "two", serverId: "remote", directory: "/repo" });
                if (message) {
                    assert.equal(changeCalls(h).length, 0);
                    h.emitTimelineAnchor(message);
                }
                await h.flush();
                assert.deepEqual(
                    changeCalls(h).map((call) => call.input),
                    interrupted ? [] : [{ sessionID: "one", id: "link", edit: 3, revision: 1, op: "read" }],
                );
            }
});

test("a sidebar receipt finishing during panel confirmation invalidates the batch and leaves writes usable", async () => {
    const h = host();
    const rows = [row({ id: "a", edit: 0, message: "m-a" }), row({ id: "b", edit: 0, message: "m-b" })];
    h.state.defaultView = (query) => ({ ...emptyView(filterRows(rows, query.filter ?? "review")), writable: true });
    h.renderSlot();
    await h.flush();
    let finish!: (value: MockReply) => void;
    h.state.replies.push({
        promise: new Promise((resolve) => {
            finish = resolve;
        }),
    });
    await findIn(h.renderSlot(), "open-inbox-urgent-a")!.onPress?.();
    assert.equal(changeCalls(h).length, 1);
    h.render();
    await h.flush();
    let confirm!: (value: boolean) => void;
    h.state.confirm = new Promise((resolve) => {
        confirm = resolve;
    });
    await h.press("mark-all-read");
    rows[0].unread = false;
    rows[0].edit = 1;
    h.emitChanged();
    finish({ output: { applied: true } });
    await h.flush();
    confirm(true);
    await h.flush();
    assert.equal(
        h.calls.some((call) => call.method === "bulk"),
        false,
    );
    assert.equal(h.get("reload").disabled, false);
    assert.equal(h.find("open-a"), undefined);
    assert.equal(findIn(h.renderSlot(), "inbox-sidebar-pill")?.text, "1");
    assert.equal(findIn(h.renderSlot(), "inbox-urgent-count")?.text, "1");
    await h.press("open-b");
    assert.equal(changeCalls(h).length, 2);
});

test("bulk Undo can supersede an unfinished refresh without letting a late response overwrite it", async () => {
    const h = host();
    h.state.defaultView = () => ({ ...emptyView([row({ id: "x", edit: 0 })]), writable: true });
    h.render();
    await h.flush();
    h.state.confirm = true;
    let finish!: (value: MockReply) => void;
    h.state.replies.push(
        { output: { applied: true } },
        {
            promise: new Promise((resolve) => {
                finish = resolve;
            }),
        },
    );
    await h.press("mark-all-read");
    assert.equal(h.get("reload").disabled, true);
    await h.state.toasts.at(-1)!.actions![0].run!();
    await h.flush();
    finish({ output: { ...emptyView([]), writable: true } });
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "undoBulk").length, 1);
    assert.ok(h.find("open-x"));
    assert.equal(h.get("reload").disabled, false);
    assert.match(h.text(), /Undid the change/);
});

test("bulk Undo sends original post-edit targets after a filter change; conflicts refresh without another write", async () => {
    for (const op of ["read", "unread"] as const) {
        const h = host();
        const rows = [row({ id: "a", edit: 2 }), row({ id: "b", unread: false, edit: 5 })];
        h.state.defaultView = (query) => ({ ...emptyView(filterRows(rows, query.filter ?? "review")), writable: true });
        h.render();
        await h.flush();
        if (op === "unread") await h.change("view-tabs", "all");
        h.state.confirm = true;
        await h.press(`mark-all-${op}`);
        const undo = h.state.toasts.at(-1)!.actions![0];
        assert.equal(undo.label, "Undo");
        const changed = rows[op === "read" ? 0 : 1];
        changed.edit = changed.edit! + 1;
        changed.unread = op === "unread";
        rows.push(row({ id: "new", edit: 0 }));
        await h.change("view-tabs", "saved");
        h.state.replies.push({ output: { applied: false } });
        await undo.run!();
        await h.flush();
        assert.deepEqual(
            h.calls.filter((call) => call.method === "undoBulk").map((call) => call.input),
            [
                {
                    sessionID: "one",
                    filter: op === "read" ? "review" : "all",
                    op,
                    items: [{ id: changed.id, revision: 1, edit: changed.edit }],
                },
            ],
        );
        assert.match(h.text(), /Nothing undone/);
        assert.equal(h.get("reload").disabled, false);
        assert.equal(h.calls.filter((call) => call.method === "bulk").length, 1);
    }
});

test("single-item Undo supersedes an unfinished panel refresh with the captured post-edit token", async () => {
    const h = host();
    const initial = row({ id: "a", source: "one", message: "m-a", revision: 3, edit: 4, unread: true });
    let current = structuredClone(initial);
    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [structuredClone(current)] });
    h.render();
    await h.flush();
    h.state.menuResult = "read";
    h.state.replies.push({ output: { applied: true } });
    let finishRefresh!: (reply: MockReply) => void;
    h.state.replies.push({
        promise: new Promise<MockReply>((resolve) => {
            finishRefresh = resolve;
        }),
    });
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 1);
    assert.equal(h.get("reload").disabled, true, "post-edit refresh is still pending");
    const undo = h.state.toasts.at(-1)!.actions![0];
    assert.equal(undo.label, "Undo");

    const postEdit = { ...initial, unread: false, edit: 5 };
    const undone = { ...initial, unread: true, edit: 6 };
    current = undone;
    h.state.replies.push({ output: { applied: true } });
    await undo.run!();
    await h.flush();
    assert.deepEqual(
        changeCalls(h).map((call) => call.input),
        [
            { sessionID: "one", id: "a", revision: 3, edit: 4, op: "read" },
            { sessionID: "one", id: "a", revision: 3, edit: 5, op: "unread" },
        ],
    );
    assert.match(h.text(), /Inbox updated\./);
    assert.equal(h.get("reload").disabled, false);
    assert.match(String(h.get("open-a").label), /Unread/);

    // The superseded response arriving late must not overwrite the undone view.
    finishRefresh({ output: { enabled: true, gap: false, writable: true, rows: [structuredClone(postEdit)] } });
    await h.flush();
    assert.match(String(h.get("open-a").label), /Unread/);
    assert.equal(h.get("reload").disabled, false);
});

test("Undo can restore a row that left the filter while full counts are pending", async () => {
    const h = host();
    const initial = row({ id: "a", source: "one", revision: 3, edit: 4, unread: true });
    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [initial] });
    h.render();
    await h.flush();
    h.state.autoCounts = false;
    h.state.menuResult = "read";
    let finish!: (reply: MockReply) => void;
    h.state.replies.push(
        { output: { applied: true } },
        { output: { enabled: true, gap: false, writable: true, rows: [] } },
        {
            promise: new Promise<MockReply>((resolve) => {
                finish = resolve;
            }),
        },
    );
    await h.press("menu-a");
    assert.deepEqual(h.calls.at(-1)?.input, { sessionID: "one", filter: "all" });
    await h.state.toasts.at(-1)!.actions![0].run!();
    await h.flush();
    assert.deepEqual(changeCalls(h).at(-1)?.input, { sessionID: "one", id: "a", revision: 3, edit: 5, op: "unread" });
    finish({ output: { enabled: true, gap: false, writable: true, rows: [] } });
    await h.flush();
    assert.match(String(h.get("open-a").label), /Unread/);
});

test("Undo restores the original snooze deadline even if a changed event precedes the write response", async () => {
    const h = host();
    const snooze = Date.now() + 137 * 60_000;
    const initial = row({ id: "a", source: "one", revision: 3, edit: 4, snooze });
    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [initial] });
    h.render();
    await h.flush();
    h.state.menuResult = "unsnooze";
    let accept!: (reply: MockReply) => void;
    let finish!: (reply: MockReply) => void;
    h.state.replies.push(
        {
            promise: new Promise<MockReply>((resolve) => {
                accept = resolve;
            }),
        },
        {
            promise: new Promise<MockReply>((resolve) => {
                finish = resolve;
            }),
        },
    );
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 1);
    h.emitChanged();
    accept({ output: { applied: true } });
    await h.flush();
    await h.state.toasts.at(-1)!.actions![0].run!();
    await h.flush();
    assert.deepEqual(changeCalls(h).at(-1)?.input, {
        sessionID: "one",
        id: "a",
        revision: 3,
        edit: 5,
        op: "snooze",
        until: snooze,
    });
    finish({ output: { enabled: true, gap: false, writable: true, rows: [] } });
    await h.flush();
});

test("single-item Undo rejects stale rows and changed sessions while a refresh is pending", async () => {
    for (const mode of ["edit", "revision", "session"] as const) {
        const h = host();
        const initial = row({ id: "a", source: "one", message: "m-a", revision: 3, edit: 4, unread: true });
        h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [structuredClone(initial)] });
        h.render();
        await h.flush();
        h.state.menuResult = "read";
        h.state.replies.push({ output: { applied: true } });
        let finishRefresh!: (reply: MockReply) => void;
        h.state.replies.push({
            promise: new Promise<MockReply>((resolve) => {
                finishRefresh = resolve;
            }),
        });
        await h.press("menu-a");
        const undo = h.state.toasts.at(-1)!.actions![0];
        if (mode === "session") {
            h.emitRouted({ id: "two", serverId: "remote", directory: "/other" });
            await h.flush();
        } else {
            const stale = {
                ...initial,
                unread: false,
                revision: mode === "revision" ? 4 : initial.revision,
                edit: mode === "edit" ? 6 : 5,
            };
            finishRefresh({ output: { enabled: true, gap: false, writable: true, rows: [stale] } });
            await h.flush();
            h.render();
        }
        await undo.run!();
        await h.flush();
        assert.equal(changeCalls(h).length, 1, `${mode} must not send another change`);
        if (mode !== "session") {
            h.render();
            assert.match(h.text(), /Undo is no longer available for this item\./);
        }
    }
});

test("single-item sidebar Undo supersedes an unfinished refresh with the captured post-edit token", async () => {
    const h = host();
    h.state.autoCounts = false;
    const initial = row({
        id: "side",
        source: "one",
        message: "m-side",
        preview: "Sidebar reply",
        revision: 8,
        edit: 4,
        unread: true,
    });
    let current = structuredClone(initial);
    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [structuredClone(current)] });
    h.renderSlot();
    await h.flush();
    let slot = h.renderSlot();
    h.state.replies.push({ output: { applied: true } });
    let finishRefresh!: (reply: MockReply) => void;
    h.state.replies.push({
        promise: new Promise<MockReply>((resolve) => {
            finishRefresh = resolve;
        }),
    });
    await findIn(slot, "open-inbox-urgent-side")!.onPress?.();
    await h.flush();
    assert.equal(changeCalls(h).length, 1);
    const undo = h.state.toasts.at(-1)!.actions![0];
    assert.equal(undo.label, "Undo");

    const postEdit = { ...initial, unread: false, edit: 5 };
    const undone = { ...initial, unread: true, edit: 6 };
    current = undone;
    h.state.replies.push({ output: { applied: true } });
    await undo.run!();
    await h.flush();
    assert.deepEqual(
        changeCalls(h).map((call) => call.input),
        [
            { sessionID: "one", id: "side", revision: 8, edit: 4, op: "read" },
            { sessionID: "one", id: "side", revision: 8, edit: 5, op: "unread" },
        ],
    );

    // The superseded response arriving late must not overwrite the undone view.
    finishRefresh({ output: { enabled: true, gap: false, writable: true, rows: [structuredClone(postEdit)] } });
    await h.flush();
    slot = h.renderSlot();
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "1");
    assert.equal(findIn(slot, "sidebar-urgent-title")?.text, "Sidebar reply");
});

test("single-item sidebar Undo rejects stale rows and changed sessions", async () => {
    for (const mode of ["edit", "revision", "session"] as const) {
        const h = host();
        h.state.autoCounts = false;
        const initial = row({
            id: "side",
            source: "one",
            message: "m-side",
            preview: "Sidebar reply",
            revision: 8,
            edit: 4,
            unread: true,
        });
        let current = structuredClone(initial);
        h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [structuredClone(current)] });
        let slot = h.renderSlot();
        await h.flush();
        slot = h.renderSlot();
        h.state.replies.push({ output: { applied: true } });
        current = { ...initial, unread: false, edit: 5 };
        await findIn(slot, "open-inbox-urgent-side")!.onPress?.();
        await h.flush();
        assert.equal(changeCalls(h).length, 1);
        const undo = h.state.toasts.at(-1)!.actions![0];
        if (mode === "session") {
            h.emitRouted({ id: "two", serverId: "remote", directory: "/other" });
            await h.flush();
        } else {
            current = {
                ...initial,
                unread: false,
                revision: mode === "revision" ? 9 : initial.revision,
                edit: mode === "edit" ? 6 : 5,
            };
            h.emitChanged();
            await h.flush();
            h.renderSlot();
        }
        const before = h.state.infos.length;
        await undo.run!();
        await h.flush();
        assert.equal(changeCalls(h).length, 1, `${mode} must not send another change`);
        if (mode !== "session") {
            assert.equal(h.state.infos.at(-1), "Undo is no longer available for this item.");
            assert.equal(h.state.infos.length, before + 1);
        }
    }
});

test("focus is retried once the last row mounts, in either callback order; last is exclusive", async () => {
    for (const offsetFirst of [true, false]) {
        const h = host();
        h.state.defaultView = () => emptyView(Array.from({ length: 160 }, (_, i) => row({ id: `item${i}` })));
        captured.viewport = { first: 0, size: 8 };
        try {
            h.render();
            await h.flush();
            await h.key("row-item0", "End");
            h.state.focusCalls.length = 0;
            const list = () => h.get("inbox-list-review-desc");
            const offset = () =>
                (list().onScroll as (event: unknown) => void)({
                    kind: "scroll",
                    x: 0,
                    y: 7600,
                    maxX: 0,
                    maxY: 7600,
                    fy: 1,
                });
            const visible = (last: number) =>
                (list().onVisibleRows as (event: unknown) => void)({ kind: "visible-rows", first: last - 8, last });
            if (offsetFirst) offset();
            visible(159);
            assert.equal(h.state.focusCalls.length, 0);
            visible(160);
            if (!offsetFirst) offset();
            visible(160);
            assert.deepEqual(h.state.focusCalls, ["open-item159"]);
        } finally {
            captured.viewport = undefined;
        }
    }
});

test("160 rows: bounded scroll, drag, keyboard reveal, fixed controls, responsive filter and directional navigation", async () => {
    const h = host();
    const rows = Array.from({ length: 160 }, (_, i) =>
        row({ id: `n${i}`, edit: i, message: `m${i}`, at: 1000 + i, preview: `Reply ${i}` }),
    );
    h.state.defaultView = () => ({ ...emptyView(structuredClone(rows)), writable: true, gap: true });
    captured.viewport = { first: 0, size: 8 };
    try {
        h.render();
        await h.flush();
        const viewport = h.get("inbox-list-review-desc");
        assert.equal(viewport.count, 160);
        assert.equal(viewport.scrollY, true);
        assert.equal(h.get("inbox-page").h, "full");
        assert.equal(h.get("rows").minH, 0);
        assert.equal(h.get("view-tabs").items?.[0].badge, "160");
        assert.equal(h.find("group-attention"), undefined);
        assert.ok(h.find("row-n159"));
        assert.equal(h.find("row-n0"), undefined);
        // Pinned Rune 591bc516: post-layout scroll snapshots, a half-open
        // visible range and element-relative drag fractions. Synthetic events.
        const visible = viewport.onVisibleRows as (event: Record<string, unknown>) => void;
        visible({ kind: "visible-rows", first: 0, last: 8 });
        const offset = viewport.onScroll as (event: Record<string, unknown>) => void;
        const snapshot = { kind: "scroll", key: viewport.key, x: 0, maxX: 0, maxY: 7600 };
        offset({ ...snapshot, y: 3800, fy: 0.5 });
        assert.equal(h.get("scroll-thumb").h, "6%");
        assert.equal(h.get("scroll-track").children?.[0].h, "47%");
        const drag = h.get("scroll-track").onDrag as (event: Record<string, unknown>) => void;
        const event = {
            kind: "drag",
            key: "scroll-track",
            phase: "move",
            fx: 0.5,
            fy: 1,
            x: 6,
            y: 400,
            dx: 0,
            dy: 200,
            shift: false,
            mod: false,
            alt: false,
        };
        drag({ ...event, cancelled: true });
        assert.equal(h.get("inbox-list-review-desc").scrollToIndex, undefined);
        drag({ ...event, cancelled: false });
        assert.equal(h.get("inbox-list-review-desc").scrollToIndex, 159);
        assert.ok(h.find("row-n0"));
        visible({ kind: "visible-rows", first: 152, last: 160 });
        offset({ ...snapshot, y: 7600, fy: 1 });
        assert.equal(h.get("inbox-list-review-desc").scrollToIndex, undefined);
        for (const key of [
            "reload",
            "gap-toggle",
            "next-unread",
            "sort",
            "mark-all-read",
            "mark-all-unread",
            "open-settings",
        ]) {
            assert.ok(h.find(key));
            assert.equal(findIn(h.get("rows"), key), undefined);
        }
        await h.key("row-n0", "Home");
        assert.equal(h.get("open-n159").selected, true);
        await h.key("row-n159", "End");
        assert.equal(h.get("open-n0").selected, true);
        assert.equal(h.state.focusedKey, "open-n0");
        await h.press("sort");
        assert.equal(h.get("sort").text, "Oldest first");
        assert.equal(h.get("open-n0").selected, true);
        await h.press("first-unread");
        await h.press("next-unread");
        assert.deepEqual(
            h.state.scrollCalls.map((call) => call.messageId),
            ["m0", "m1"],
        );
        await h.key("row-n1", "j");
        assert.equal(h.get("open-n2").selected, true);
        const narrow = h.render({ width: 268 });
        assert.equal(findIn(narrow, "view-picker")?.options?.length, 7);
        assert.equal(findIn(narrow, "view-tabs"), undefined);
        assert.ok(findIn(h.render({ width: 720 }), "view-tabs"));
        assert.equal(changeCalls(h).length, 0);
    } finally {
        captured.viewport = undefined;
    }
});

test("bulk confirms only the affected rows in the current filter, including unmounted rows; changes invalidate confirmation", async () => {
    const h = host();
    const rows = Array.from({ length: 161 }, (_, i) =>
        row({ id: `r${i}`, revision: 3, edit: i, unread: i !== 159, saved: i < 160 }),
    );
    h.state.defaultView = (query) => ({ ...emptyView(filterRows(rows, query.filter ?? "review")), writable: true });
    captured.viewport = { first: 0, size: 8 };
    try {
        h.render();
        await h.flush();
        await h.change("view-tabs", "saved");
        assert.equal(h.find("row-r158"), undefined);
        await h.press("mark-all-read");
        assert.match(h.state.dialogs.at(-1)!.title, /159 items as read/);
        assert.match(h.state.dialogs.at(-1)!.body!, /Saved.*offscreen/);
        const calls = () => h.calls.filter((call) => call.method === "bulk");
        assert.equal(calls().length, 0);
        h.state.confirm = true;
        await h.press("mark-all-read");
        assert.deepEqual(calls()[0].input, {
            sessionID: "one",
            filter: "saved",
            op: "read",
            items: rows.slice(0, 159).map(({ id, revision, edit }) => ({ id, revision, edit })),
        });
        await h.press("mark-all-unread");
        assert.deepEqual(calls()[1].input, {
            sessionID: "one",
            filter: "saved",
            op: "unread",
            items: [{ id: "r159", revision: 3, edit: 159 }],
        });
        let confirm!: (value: boolean) => void;
        h.state.confirm = new Promise((resolve) => {
            confirm = resolve;
        });
        const old = h.get("mark-all-read");
        await old.onPress?.();
        rows.push(row({ id: "arrival", edit: 0, saved: true }));
        h.emitChanged();
        confirm(true);
        await h.flush();
        await old.onPress?.();
        await h.flush();
        assert.equal(calls().length, 2);
        assert.match(h.text(), /Nothing applied/);
        h.state.confirm = true;
        h.state.replies.push({ offline: true });
        await h.press("mark-all-read");
        assert.match(h.text(), /Could not confirm/);
        assert.equal(calls().length, 3);
    } finally {
        captured.viewport = undefined;
    }
});

test("rows use preview when present, otherwise an honest kind fallback, and drop private extras", async () => {
    const h = host();
    h.state.defaultView = () =>
        ({
            enabled: true,
            gap: false,
            rows: [
                {
                    ...row({
                        id: "x",
                        source: "project-src",
                        message: "m-x",
                        kind: "request",
                        unread: false,
                        saved: true,
                        archived: true,
                        snooze: 9999,
                        action: "permission",
                        group: "work-x",
                    }),
                    text: "PRIVATE TRANSCRIPT",
                    snippet: "PRIVATE SNIPPET",
                    title: "PRIVATE TITLE",
                },
                {
                    ...row({
                        id: "y",
                        source: "project-src",
                        message: "m-y",
                        kind: "reply",
                        unread: true,
                    }),
                    preview: "  Your fallback repair is complete\nwith details  ",
                    text: "PRIVATE TRANSCRIPT TWO",
                    snippet: "PRIVATE SNIPPET TWO",
                },
            ],
            names: { "project-src": "Project planning" },
        }) as unknown as ReturnType<NonNullable<MockState["defaultView"]>>;
    h.render();
    await h.flush();
    const text = h.text();
    assert.match(text, /Request/);
    assert.match(text, /Project planning · Permission request/);
    assert.match(text, /Saved/);
    assert.match(text, /Archived/);
    assert.match(text, /Snoozed/);
    assert.match(text, /Your fallback repair is complete with details/);
    assert.match(text, /Project planning · Reply/);
    assert.doesNotMatch(text, /PRIVATE/);
    assert.doesNotMatch(text, /project-src|m-x|m-y|work-x/);
    assert.equal(JSON.stringify(h.state).includes("PRIVATE"), false);
    assert.equal(h.get("row-x").role, "listitem");
    assert.match(String(h.get("row-x").label), /Permission request/);
    assert.match(String(h.get("row-x").label), /Project planning/);
    assert.match(String(h.get("row-x").label), /CLIENT_TIME\(1000,monthDayYearTime\)/);
    const openLabel = String(h.get("open-y").label);
    assert.match(openLabel, /^Your fallback repair is complete with details · Reply/);
    assert.equal(openLabel.split("Your fallback repair is complete with details").length - 1, 1);
    const rowLabel = String(h.get("row-y").label);
    assert.equal(rowLabel.split("Your fallback repair is complete with details").length - 1, 1);
    assert.equal(h.find("badge-unread"), undefined);
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("counted tabs cover Needs attention, Unread, Saved and All while Snoozed, Archived and Open actions live in overflow", async () => {
    const now = 5_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const allRows = [
            row({ id: "review", source: "one", message: "m-review", unread: true, at: now - 100 }),
            row({ id: "saved", source: "one", message: "m-saved", unread: false, saved: true, at: now - 200 }),
            row({
                id: "action",
                source: "one",
                message: "m-action",
                kind: "request",
                action: "manual",
                unread: false,
                at: now - 300,
            }),
            row({ id: "archived", source: "one", message: "m-archived", archived: true, at: now - 400 }),
            row({ id: "snoozed", source: "one", message: "m-snoozed", snooze: now + 9000, at: now - 500 }),
        ];
        const h = host();
        h.state.defaultView = (query) => ({
            enabled: true,
            gap: false,
            rows: filterRows(allRows, query.filter ?? "review").map((item) => ({
                ...item,
                snooze: item.id === "snoozed" ? now + 9000 : 0,
            })),
        });
        h.render();
        assert.equal(h.get("view-tabs").disabled, undefined);
        assert.equal(h.get("views-more").disabled, true, "views are unavailable while the first load runs");
        await h.flush();
        const tabs = h.get("view-tabs");
        assert.equal(tabs.value, "review");
        assert.deepEqual(
            tabs.items?.map((item) => [item.id, item.label, item.badge]),
            [
                ["review", "Needs attention", "2"],
                ["unread", "Unread", undefined],
                ["saved", "Saved", undefined],
                ["all", "All", undefined],
            ],
        );
        assert.equal(h.find("group-attention"), undefined, "a single group needs no duplicate heading");
        assert.equal(
            h.find("group-today"),
            undefined,
            "unread attention rows are pinned instead of duplicated in Today",
        );
        assert.equal(h.find("row-saved"), undefined);
        assert.ok(h.find("row-review"));
        assert.ok(h.find("row-action"));

        // Overflow menu shows counts and marks the active view without mutating.
        h.state.menuResult = (spec) => {
            const items = Object.fromEntries(spec.items.map((item) => [item.id, item]));
            assert.equal(items.actions.title, "Open actions");
            assert.equal(items.actions.detail, "1");
            assert.equal(items.snoozed.title, "Snoozed");
            assert.equal(items.snoozed.detail, "1");
            assert.equal(items.archived.title, "Archived");
            assert.equal(items.archived.detail, "1");
            assert.equal(items.actions.checked, false);
            return "snoozed";
        };
        await h.press("views-more");
        assert.deepEqual(primaryCalls(h).at(-1)?.input, { sessionID: "one", filter: "snoozed" });
        assert.equal(h.get("views-more").text, "Snoozed (1)");
        assert.equal(h.get("views-more").pressed, true);
        assert.equal(h.get("view-tabs").value, "");
        assert.ok(h.find("row-snoozed"));
        assert.equal(h.get("views-more").disabled, false);

        for (const [filter, id] of [
            ["unread", "review"],
            ["saved", "saved"],
            ["actions", "action"],
            ["archived", "archived"],
            ["all", "saved"],
        ] as const) {
            const before = listCalls(h).length;
            if (filter === "unread" || filter === "saved" || filter === "all") {
                await h.change("view-tabs", filter);
            } else {
                h.state.menuResult = filter;
                await h.press("views-more");
            }
            const added = listCalls(h).slice(before);
            // All may reuse the authoritative all-rows snapshot already fetched
            // for tab counts instead of issuing a duplicate RPC.
            if (filter !== "all") {
                assert.equal(
                    added.some((call) => (call.input as Query).filter === filter),
                    true,
                    `expected a list query for ${filter}`,
                );
            }
            assert.ok(h.find(`row-${id}`), `expected row-${id} under ${filter}`);
        }
        assert.ok(h.calls.every((call) => call.method === "list"));
        assert.equal(changeCalls(h).length, 0);

        const empty = host();
        empty.render();
        await empty.flush();
        assert.equal(empty.get("view-tabs").items?.find((item) => item.id === "review")?.badge, undefined);
        assert.match(empty.text(), /Nothing needs review/);
        assert.equal(changeCalls(empty).length, 0);
        assert.equal(empty.get("first-unread").disabled, true);
        assert.equal(empty.get("next-unread").disabled, true);
        for (const [filter, label] of [
            ["unread", "No unread items."],
            ["saved", "No saved items."],
            ["all", "No Inbox items."],
        ] as const) {
            await empty.change("view-tabs", filter);
            assert.match(empty.text(), new RegExp(label.replace(".", "\\.")));
            assert.equal(changeCalls(empty).length, 0);
        }
        for (const [filter, label] of [
            ["actions", "No open actions."],
            ["archived", "No archived items."],
            ["snoozed", "No snoozed items."],
        ] as const) {
            empty.state.menuResult = filter;
            await empty.press("views-more");
            assert.match(empty.text(), new RegExp(label.replace(".", "\\.")));
        }
    } finally {
        clock.mockRestore();
    }
});

test("disabled Inbox shows an accessible state and links settings without fake controls", async () => {
    const h = host();
    const prefs = {
        defaultFilter: "review" as const,
        snoozeMinutes: 60,
        sources: { defaultFilter: "default" as const, snoozeMinutes: "default" as const },
        revision: "p1",
    };
    h.state.defaultView = () => ({
        enabled: false,
        gap: false,
        writable: true,
        preferences: structuredClone(prefs),
        rows: [row({ id: "hidden", source: "private-source", message: "private-message" })],
    });
    h.render();
    await h.flush();
    const text = h.text();
    assert.match(text, /Inbox is off for this conversation/);
    assert.match(text, /OPENCODE_INBOX_POLICY sessions/);
    assert.match(text, /cannot change scopes/);
    assert.match(text, /Preferences and subscriptions are available in Inbox settings/);
    assert.doesNotMatch(text, /private-source/);
    assert.doesNotMatch(text, /private-message/);
    assert.equal(h.get("settings").role, "status");
    assert.equal(
        h.get("view-tabs").items?.every((item: { disabled?: boolean }) => item.disabled),
        true,
    );
    assert.equal(h.get("views-more").disabled, true);
    assert.equal(h.get("first-unread").disabled, true);
    assert.equal(h.get("next-unread").disabled, true);
    assert.equal(h.get("reload").disabled, false);
    assert.equal(h.find("row-hidden"), undefined);
    assert.equal(h.find("preferences"), undefined);
    assert.equal(h.find("subscriptions"), undefined);
    assert.equal(h.find("pref-reset-all"), undefined);
    await h.press("disabled-open-settings");
    assert.equal(h.state.settingsOpened, "inbox");
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("gap strip has a disclosure, and unavailable views never show cached or partial rows", async () => {
    const h = host();
    h.state.defaultView = () => ({
        enabled: true,
        gap: true,
        rows: [row({ id: "a", source: "one", message: "m-a" })],
    });
    h.render();
    await h.flush();
    assert.match(h.text(), /Catch-up may be incomplete/);
    assert.ok(h.find("row-a"));
    assert.equal(h.get("gap").role, "status");
    assert.equal(h.find("gap-details"), undefined);
    await h.press("gap-toggle");
    assert.match(h.text(), /Some updates may have been missed/);
    assert.ok(h.find("gap-details"));
    await h.press("gap-toggle");
    assert.equal(h.find("gap-details"), undefined);
    assert.match(h.text(), /Catch-up may be incomplete/);

    h.state.defaultView = () => ({
        enabled: false,
        unavailable: true,
        gap: true,
        rows: [row({ id: "stale", source: "secret-source", message: "secret-message" })],
    });
    await h.press("reload");
    const unavailableText = h.text();
    assert.match(unavailableText, /Inbox is unavailable/);
    assert.match(unavailableText, /No items are shown/);
    assert.match(unavailableText, /Nothing was marked read/);
    assert.doesNotMatch(unavailableText, /secret-source/);
    assert.equal(h.get("unavailable").role, "alert");
    assert.equal(h.find("row-stale"), undefined);
    assert.equal(
        h.get("view-tabs").items?.every((item: { disabled?: boolean }) => item.disabled),
        true,
    );
    assert.equal(h.get("first-unread").disabled, true);
    assert.equal(h.get("reload").disabled, false);

    h.state.defaultView = () => emptyView();
    await h.press("reload");
    assert.match(h.text(), /Nothing needs review/);
    assert.doesNotMatch(h.text(), /Inbox is unavailable/);
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("Inbox displays inaccessible servers, malformed replies, and recovery safely", async () => {
    const h = host();
    h.state.replies.push({ error: new Error("private upstream token abc123") });
    h.render();
    await h.flush();
    let text = h.text();
    assert.match(text, new RegExp(unavailable.replaceAll(".", "\\.")));
    assert.doesNotMatch(text, /private upstream/);
    assert.doesNotMatch(text, /abc123/);
    assert.equal(h.get("error").role, "alert");
    assert.equal(h.get("reload").text, "Retry");
    assert.equal(h.get("views-more").disabled, true);
    assert.ok(h.calls.every((call) => call.method === "list"));

    h.state.replies.push({ output: { enabled: true, gap: false, rows: [{ id: "broken" }] } });
    await h.press("reload");
    text = h.text();
    assert.match(text, new RegExp(unexpected.replaceAll(".", "\\.")));
    assert.doesNotMatch(text, /broken/);
    assert.equal(h.get("reload").text, "Retry");

    h.state.replies.push({ offline: true });
    await h.press("reload");
    assert.match(h.text(), new RegExp(unavailable.replaceAll(".", "\\.")));

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        rows: [row({ id: "fresh", source: "one", message: "m-fresh" })],
    });
    await h.press("reload");
    text = h.text();
    assert.ok(h.find("row-fresh"));
    assert.match(String(h.get("open-fresh").label), /CLIENT_TIME\(1000,monthDayYearTime\)/);
    assert.doesNotMatch(text, /Could not reach Inbox/);
    assert.equal(h.get("reload").text, "Refresh");
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("First unread and Next unread jump exactly, cycle in display order and never mark read", async () => {
    const now = 5_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const rows = [
            row({ id: "a", source: "one", message: "m-a", kind: "reply", unread: true, at: now - 100 }),
            row({ id: "c", source: "src-c", message: "m-c", kind: "highlight", unread: true, at: now - 200 }),
            row({ id: "d", source: "src-d", message: undefined, kind: "reply", unread: true, at: now - 300 }),
            row({ id: "b", source: "src-b", message: "m-b", kind: "reply", unread: false, at: now - 400 }),
        ];
        const h = host();
        h.state.defaultView = () => ({
            enabled: true,
            gap: false,
            rows: structuredClone(rows),
            names: { one: "Project planning", "src-c": "Design review", "src-d": "Inbox triage" },
        });
        h.render();
        await h.flush();
        assert.equal(primaryCalls(h).length, 1);

        await h.press("first-unread");
        assert.deepEqual(h.state.scrollCalls[0], {
            sessionId: "one",
            messageId: "m-a",
            options: { highlight: true },
        });
        assert.equal(h.state.tabCalls.length, 0);
        assert.match(h.text(), /Opened the item in Project planning\./);
        assert.equal(h.state.scrollCalls.length, 1);
        assert.equal(primaryCalls(h).length, 1);

        await h.press("next-unread");
        assert.deepEqual(h.state.scrollCalls.at(-1), {
            sessionId: "src-c",
            messageId: "m-c",
            options: { highlight: true },
        });
        assert.match(h.text(), /Opened the item in Design review\./);

        await h.press("next-unread");
        assert.deepEqual(h.state.tabCalls, [{ server: "remote", sessionId: "src-d", focus: true }]);
        assert.match(h.text(), /Opened Inbox triage\./);
        assert.doesNotMatch(h.text(), /Exact item jump unavailable/);

        await h.press("next-unread");
        assert.deepEqual(h.state.scrollCalls.at(-1), {
            sessionId: "one",
            messageId: "m-a",
            options: { highlight: true },
        });
        assert.ok(h.calls.every((call) => call.method === "list"));
    } finally {
        clock.mockRestore();
    }
});

test("Next unread follows the visible timeline anchor without treating visibility as read", async () => {
    const rows = [
        row({ id: "a", source: "one", message: "m-a", unread: true }),
        row({ id: "b", source: "one", message: "m-b", unread: true }),
        row({ id: "c", source: "other-source", message: "m-c", unread: true }),
    ];
    const h = host();
    h.state.defaultView = () => ({ enabled: true, gap: false, rows: structuredClone(rows) });
    h.render();
    await h.flush();
    h.emitTimelineAnchor("m-b");
    await h.flush();
    assert.equal(h.state.scrollCalls.length, 0);
    assert.ok(h.find("row-a"));
    await h.press("next-unread");
    assert.deepEqual(h.state.scrollCalls[0], {
        sessionId: "other-source",
        messageId: "m-c",
        options: { highlight: true },
    });
    assert.equal(primaryCalls(h).length, 1);
});

test("message jumps fall back to Open session and report failed source navigation truthfully", async () => {
    const h = host();
    h.state.scrollResult = false;
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        rows: [
            row({ id: "x", source: "src-x", message: "m-x", unread: true }),
            row({ id: "y", source: "src-y", message: undefined, unread: true }),
        ],
        names: { "src-x": "Project planning", "src-y": "Inbox triage" },
    });
    h.render();
    await h.flush();
    assert.equal(h.get("open-x").label?.includes("Jump"), false);
    assert.match(String(h.get("open-x").help), /Received /);

    await h.press("open-x");
    assert.deepEqual(h.state.scrollCalls, [{ sessionId: "src-x", messageId: "m-x", options: { highlight: true } }]);
    assert.deepEqual(h.state.tabCalls, [{ server: "remote", sessionId: "src-x", focus: true }]);
    assert.match(h.text(), /Exact item jump unavailable\. Opened Project planning\./);
    assert.match(h.state.info ?? "", /Exact item jump unavailable/);
    assert.doesNotMatch(h.text(), /Opened the item/);

    await h.press("open-y");
    assert.deepEqual(h.state.tabCalls.at(-1), { server: "remote", sessionId: "src-y", focus: true });
    assert.match(h.text(), /Opened Inbox triage\./);
    assert.doesNotMatch(h.text(), /src-y|m-y/);

    h.state.tabResult = null;
    await h.press("open-y");
    assert.match(h.text(), /Could not open Inbox triage\./);
    assert.equal(h.get("notice").role, "alert");
    assert.match(h.state.error ?? "", /Could not open Inbox triage\./);

    h.state.scrollResult = true;
    await h.press("open-x");
    assert.match(h.text(), /Opened the item in Project planning\./);
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("changed events invalidate cached rows before fresh data lands and ignore other servers", async () => {
    const h = host();
    const a = row({ id: "a", source: "one", message: "m-a", unread: true, at: 1000 });
    const b = row({ id: "b", source: "one", message: "m-b", unread: true, at: 2000 });
    h.state.defaultView = () => ({ enabled: true, gap: false, rows: [structuredClone(a)] });
    h.render();
    await h.flush();
    assert.ok(h.find("row-a"));
    assert.equal(primaryCalls(h).length, 1);

    let resolve!: (reply: MockReply) => void;
    const pending = new Promise<MockReply>((done) => {
        resolve = done;
    });
    h.state.replies.push({ promise: pending });
    h.emitChanged({ data: {} });
    assert.equal(primaryCalls(h).length, 2);
    const during = h.text();
    assert.match(during, /Loading Inbox/);
    assert.equal(h.find("row-a"), undefined);
    assert.doesNotMatch(during, /Project planning/);

    h.emitChanged({ server: "other", data: {} });
    h.emitChanged({ type: "rpc.inbox.other", data: {} });
    assert.equal(primaryCalls(h).length, 2);

    h.state.defaultView = () => ({ enabled: true, gap: false, rows: [structuredClone(b)] });
    resolve({ output: { enabled: true, gap: false, rows: [structuredClone(b)] } });
    await h.flush();
    const after = h.text();
    assert.ok(h.find("row-b"));
    assert.equal(h.find("row-a"), undefined);
    assert.match(String(h.get("open-b").label), /CLIENT_TIME\(2000,monthDayYearTime\)/);
    assert.doesNotMatch(after, /CLIENT_TIME\(1000/);
    assert.equal(primaryCalls(h).length, 2);

    await h.press("reload");
    assert.equal(primaryCalls(h).length, 3);
    assert.match(String(h.get("open-b").label), /CLIENT_TIME\(2000,monthDayYearTime\)/);
});

test("stale responses from an invalidated request are ignored even when they carry old rows", async () => {
    const h = host();
    let resolveOld!: (reply: MockReply) => void;
    let resolveNew!: (reply: MockReply) => void;
    const oldReply = new Promise<MockReply>((done) => {
        resolveOld = done;
    });
    const newReply = new Promise<MockReply>((done) => {
        resolveNew = done;
    });
    h.state.replies.push({ promise: oldReply }, { promise: newReply });
    h.render();
    await h.flush();
    assert.equal(primaryCalls(h).length, 1);
    assert.match(h.text(), /Loading Inbox/);

    h.emitChanged();
    assert.equal(primaryCalls(h).length, 2);
    resolveOld({
        output: {
            enabled: true,
            gap: false,
            rows: [row({ id: "old", source: "one", message: "m-old", at: 1000 })],
        },
    });
    await h.flush();
    const stillLoading = h.text();
    assert.match(stillLoading, /Loading Inbox/);
    assert.equal(h.find("row-old"), undefined);

    resolveNew({
        output: {
            enabled: true,
            gap: false,
            rows: [row({ id: "new", source: "one", message: "m-new", at: 2000 })],
        },
    });
    await h.flush();
    const fresh = h.text();
    assert.ok(h.find("row-new"));
    assert.equal(h.find("row-old"), undefined);
    assert.match(String(h.get("open-new").label), /CLIENT_TIME\(2000,monthDayYearTime\)/);
    assert.doesNotMatch(fresh, /CLIENT_TIME\(1000/);
    assert.equal(primaryCalls(h).length, 2);
});

test("session, server, and connection changes drop cached content and bind new queries correctly", async () => {
    const h = host();
    const old = row({ id: "old", source: "one", message: "m-old", at: 1000 });
    h.state.defaultView = (query) => ({
        enabled: true,
        gap: false,
        rows: [
            query.sessionID === "two"
                ? row({ id: "two", source: "two", message: "m-two", at: 2000 })
                : query.sessionID === "three"
                  ? row({ id: "three", source: "three", message: "m-three", at: 3000 })
                  : old,
        ],
    });
    h.render();
    await h.flush();
    assert.ok(h.find("row-old"));

    h.emitRouted({ id: "two", serverId: "remote", directory: "/work" });
    const clearing = h.text();
    assert.match(clearing, /Loading Inbox/);
    assert.equal(h.find("row-old"), undefined);
    await h.flush();
    assert.ok(h.find("row-two"));
    assert.match(String(h.get("open-two").label), /CLIENT_TIME\(2000,monthDayYearTime\)/);
    assert.deepEqual(primaryCalls(h).at(-1), {
        method: "list",
        input: { sessionID: "two" },
        options: { server: "remote", directory: "/work" },
    });

    h.state.server = "other";
    h.state.routed = { id: "three", serverId: "other", directory: "/other" };
    h.emitServersChanged();
    const serverClearing = h.text();
    assert.match(serverClearing, /Loading Inbox/);
    assert.equal(h.find("row-two"), undefined);
    await h.flush();
    assert.ok(h.find("row-three"));
    assert.match(String(h.get("open-three").label), /CLIENT_TIME\(3000,monthDayYearTime\)/);
    assert.deepEqual(primaryCalls(h).at(-1), {
        method: "list",
        input: { sessionID: "three" },
        options: { server: "other", directory: "/other" },
    });

    h.emitConnected(false);
    const offlineText = h.text();
    assert.equal(h.find("row-three"), undefined);
    assert.match(offlineText, /offline/);
    assert.equal(h.get("error").role, "alert");

    const callsBefore = primaryCalls(h).length;
    h.emitConnected(true);
    await h.flush();
    assert.equal(primaryCalls(h).length, callsBefore + 1);
    assert.ok(h.find("row-three"));
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("closing the panel purges cached rows and reopening reloads from the server", async () => {
    const h = host();
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        rows: [row({ id: "old", source: "one", message: "m-old", at: 1000 })],
    });
    h.render();
    await h.flush();
    assert.equal(primaryCalls(h).length, 1);
    h.closePanel();

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        rows: [row({ id: "new", source: "one", message: "m-new", at: 2000 })],
    });
    h.render();
    const reopening = h.text();
    assert.match(reopening, /Loading Inbox/);
    assert.doesNotMatch(reopening, /CLIENT_TIME\(1000/);
    await h.flush();
    assert.match(String(h.get("open-new").label), /CLIENT_TIME\(2000,monthDayYearTime\)/);
    assert.equal(primaryCalls(h).length, 2);
});

test("views, selection and canceled menus stay mutation-free", async () => {
    const h = host();
    const item = row({ id: "a", source: "one", message: "m-a", revision: 2, edit: 3, unread: true });
    h.state.defaultView = (query) => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: query.filter === "saved" ? [] : [structuredClone(item)],
    });
    h.render();
    await h.flush();
    await h.change("view-tabs", "saved");
    assert.equal(changeCalls(h).length, 0);
    assert.equal(h.find("menu-a"), undefined);
    await h.change("view-tabs", "unread");
    h.state.menuResult = null;
    await h.press("menu-a");
    assert.equal(h.state.menuOpens.length, 1);
    assert.equal(changeCalls(h).length, 0);
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("palette commands open the panel/settings and drive unread navigation only when loaded", async () => {
    const h = host();
    h.commands.show.run();
    assert.equal(h.state.panelOpened, "inbox");
    h.commands["first-unread"].run();
    assert.match(h.state.info ?? "", /Open Inbox and wait/);
    assert.equal(h.state.panelOpened, "inbox");
    h.commands.settings.run();
    assert.equal(h.state.settingsOpened, "inbox");

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        rows: [row({ id: "a", source: "one", message: "m-a", unread: true })],
    });
    h.render();
    await h.flush();
    h.commands["first-unread"].run();
    assert.deepEqual(h.state.scrollCalls[0], {
        sessionId: "one",
        messageId: "m-a",
        options: { highlight: true },
    });
    h.commands["next-unread"].run();
    assert.equal(h.state.scrollCalls.length, 2);
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("read-only GUI source only calls the list RPC and exposes no write controls", async () => {
    const h = host();
    h.state.defaultView = () => emptyView([row({ id: "a", source: "one", message: "m-a", unread: true })]);
    h.render();
    await h.flush();
    await h.press("first-unread");
    await h.press("next-unread");
    await h.press("open-a");
    await h.press("reload");
    assert.ok(h.calls.length >= 2);
    assert.ok(h.calls.every((call) => call.method === "list"));
    assert.deepEqual(Object.keys(h.commands).sort(), ["first-unread", "next-unread", "settings", "show"]);
    assert.equal(h.find("write"), undefined);
    assert.equal(h.find("read-a"), undefined);
    assert.equal(h.find("save-a"), undefined);
    assert.equal(h.find("archive-a"), undefined);
    assert.equal(h.find("menu-a"), undefined);
    assert.equal(h.find("resolve-a"), undefined);
});

test("writable row overflow menu holds every reversible action, confirms cancellations, snoozes with preferences and offers Undo", async () => {
    const now = 1_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const h = host();
        const rows = [
            row({
                id: "a",
                source: "one",
                message: "m-a",
                revision: 3,
                edit: 4,
                unread: true,
                action: "manual",
                at: now - 100,
            }),
            row({
                id: "b",
                source: "one",
                message: "m-b",
                revision: 7,
                edit: 0,
                unread: false,
                saved: true,
                archived: true,
                snooze: now + 5000,
                resolved: true,
                at: now - 200,
            }),
            row({
                id: "c",
                source: "one",
                kind: "request",
                action: "permission",
                revision: 2,
                edit: 2,
                unread: true,
                at: now - 300,
            }),
        ];
        h.state.defaultView = () => ({
            enabled: true,
            gap: false,
            writable: true,
            preferences: {
                defaultFilter: "review",
                snoozeMinutes: 240,
                sources: { defaultFilter: "default", snoozeMinutes: "ui" },
                revision: "p1",
            },
            rows: structuredClone(rows),
        });
        h.render();
        await h.flush();
        assert.equal(h.find("read-a"), undefined);
        assert.equal(h.find("save-a"), undefined);
        assert.equal(h.find("archive-a"), undefined);
        assert.ok(h.find("menu-a"));
        assert.ok(h.find("menu-b"));
        assert.ok(h.find("menu-c"));
        assert.equal(h.find("resolve-c"), undefined);
        assert.match(h.text(), /Opening a Needs attention row marks it read/);
        assert.doesNotMatch(h.text(), /Read-only review/);

        // Menu structure: all valid actions, with permission requests not offering Resolve.
        h.state.menuResult = null;
        await h.press("menu-a");
        let spec = h.state.menuOpens.at(-1)!;
        assert.equal(spec.anchorKey, "menu-a");
        assert.match(spec.label ?? "", /Actions for Reply in this conversation/);
        assert.deepEqual(
            spec.items.map((item) => [item.id, item.title, item.shortcut]),
            [
                ["read", "Mark read", "U"],
                ["save", "Save", "S"],
                ["snooze", "Snooze", "H"],
                ["archive", "Archive", "A"],
                ["resolve", "Resolve follow-up", "R"],
            ],
        );
        assert.equal(changeCalls(h).length, 0);
        await h.press("menu-c");
        spec = h.state.menuOpens.at(-1)!;
        assert.deepEqual(
            spec.items.map((item) => item.id),
            ["read", "save", "snooze", "archive"],
        );
        await h.press("menu-b");
        spec = h.state.menuOpens.at(-1)!;
        assert.deepEqual(
            spec.items.map((item) => item.id),
            ["unread", "unsave", "unsnooze", "restore", "reopen"],
        );

        // Context menu opens at pointer coordinates.
        await h.contextMenu("open-a", 120, 340);
        spec = h.state.menuOpens.at(-1)!;
        assert.equal(spec.x, 120);
        assert.equal(spec.y, 340);
        assert.equal(spec.anchorKey, undefined);

        const cases: Array<[string, string, string, number, number, boolean]> = [
            ["a", "read", "a", 3, 4, false],
            ["a", "save", "a", 3, 4, false],
            ["a", "snooze", "a", 3, 4, true],
            ["a", "archive", "a", 3, 4, false],
            ["a", "resolve", "a", 3, 4, false],
            ["b", "unread", "b", 7, 0, false],
            ["b", "unsave", "b", 7, 0, false],
            ["b", "unsnooze", "b", 7, 0, false],
            ["b", "restore", "b", 7, 0, false],
            ["b", "reopen", "b", 7, 0, false],
        ];
        for (const [rowId, op, id, revision, edit, snoozes] of cases) {
            h.state.menuResult = op;
            await h.press(`menu-${rowId}`);
            const expected: Record<string, unknown> = {
                sessionID: "one",
                id,
                revision,
                edit,
                op,
            };
            if (snoozes) expected.until = now + 240 * 60_000;
            assert.deepEqual(changeCalls(h).at(-1), {
                method: "change",
                input: expected,
                options: { server: "remote", directory: "/repo" },
            });
            assert.deepEqual(primaryCalls(h).at(-1)?.input, { sessionID: "one" });
            assert.match(h.text(), /Inbox updated\./);
            assert.equal(h.state.toasts.at(-1)?.title, "Inbox updated");
            assert.equal(h.state.toasts.at(-1)?.actions?.[0]?.label, "Undo");
        }
        assert.equal(changeCalls(h).length, cases.length);
        assert.ok(h.calls.every((call) => call.method === "list" || call.method === "change"));

        // Undo sends the inverse operation against the refreshed row state.
        const toast = h.state.toasts.at(-1)!;
        const refreshed = row({
            id: "b",
            source: "one",
            message: "m-b",
            revision: 7,
            edit: 1,
            unread: false,
            saved: false,
            archived: false,
            snooze: 0,
            action: "manual",
            at: now - 200,
        });
        h.state.defaultView = () => ({
            enabled: true,
            gap: false,
            writable: true,
            rows: [structuredClone(refreshed)],
        });
        await h.press("reload");
        await toast.actions?.[0]?.run?.();
        await h.flush();
        assert.deepEqual(changeCalls(h).at(-1)?.input, {
            sessionID: "one",
            id: "b",
            revision: 7,
            edit: 1,
            op: "resolve",
        });
        assert.ok(h.calls.every((call) => call.method === "list" || call.method === "change"));
    } finally {
        clock.mockRestore();
    }
});

test("keyboard row movement, open, read, save, snooze, archive, resolve and menu shortcuts operate on the row", async () => {
    const now = 1_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const h = host();
        const rows = [
            row({
                id: "a",
                source: "one",
                message: "m-a",
                revision: 3,
                edit: 4,
                unread: true,
                action: "manual",
                at: now - 100,
            }),
            row({
                id: "b",
                source: "one",
                message: "m-b",
                revision: 5,
                edit: 6,
                unread: false,
                at: now - 200,
            }),
            row({
                id: "c",
                source: "one",
                kind: "request",
                action: "permission",
                revision: 2,
                edit: 2,
                unread: true,
                at: now - 300,
            }),
        ];
        h.state.defaultView = () => ({
            enabled: true,
            gap: false,
            writable: true,
            rows: structuredClone(rows),
        });
        h.render();
        await h.flush();
        assert.equal(h.get("open-a").selected, true);
        assert.equal(h.state.focusedKey, undefined);

        // Both open follow-ups are pinned in Needs attention before the read row: a, c, then b.
        await h.key("row-a", "j");
        assert.equal(h.state.focusedKey, "open-c");
        assert.equal(h.get("open-c").selected, true);
        await h.key("row-c", "ArrowDown");
        assert.equal(h.state.focusedKey, "open-b");
        assert.equal(h.get("open-b").selected, true);
        await h.key("row-b", "j");
        assert.equal(h.state.focusedKey, "open-b");
        await h.key("row-b", "k");
        assert.equal(h.state.focusedKey, "open-c");
        await h.key("row-c", "ArrowUp");
        assert.equal(h.state.focusedKey, "open-a");

        await h.key("open-a", "Enter");
        assert.deepEqual(h.state.scrollCalls[0], {
            sessionId: "one",
            messageId: "m-a",
            options: { highlight: true },
        });
        assert.equal((changeCalls(h).at(-1)?.input as Record<string, unknown> | undefined)?.op, "read");

        await h.key("row-a", "u");
        assert.equal(
            changeCalls(h).at(-1)?.input && (changeCalls(h).at(-1)!.input as Record<string, unknown>).op,
            "read",
        );
        await h.key("row-a", "s");
        assert.equal((changeCalls(h).at(-1)!.input as Record<string, unknown>).op, "save");
        await h.key("row-a", "h");
        const snooze = changeCalls(h).at(-1)!.input as Record<string, unknown>;
        assert.equal(snooze.op, "snooze");
        assert.equal(snooze.until, now + SNOOZE_MS);
        await h.key("row-a", "a");
        assert.equal((changeCalls(h).at(-1)!.input as Record<string, unknown>).op, "archive");
        await h.key("row-a", "r");
        assert.equal((changeCalls(h).at(-1)!.input as Record<string, unknown>).op, "resolve");

        const resolvesBefore = changeCalls(h).length;
        await h.key("row-c", "r");
        assert.equal(changeCalls(h).length, resolvesBefore, "permission request cannot be resolved here");

        h.state.menuResult = null;
        await h.key("row-b", "m");
        assert.equal(h.state.menuOpens.at(-1)?.anchorKey, "menu-b");
        assert.equal(changeCalls(h).length, resolvesBefore);
    } finally {
        clock.mockRestore();
    }
});

test("writes re-fetch after conflicts and surface transport or malformed failures safely", async () => {
    const h = host();
    const initialRow = row({ id: "a", source: "one", message: "m-a", revision: 3, edit: 4, unread: true });
    const freshRow = row({
        id: "a",
        source: "one",
        message: "m-a",
        revision: 5,
        edit: 6,
        unread: false,
        saved: true,
    });
    h.state.defaultView = (query) => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [structuredClone(query.filter === "saved" ? initialRow : initialRow)],
    });
    h.render();
    await h.flush();

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [structuredClone(freshRow)],
    });
    h.state.replies.push({ output: { applied: false } });
    h.state.menuResult = "read";
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 1);
    assert.deepEqual(changeCalls(h)[0].input, {
        sessionID: "one",
        id: "a",
        revision: 3,
        edit: 4,
        op: "read",
    });
    assert.equal(primaryCalls(h).length, 2);
    assert.match(h.text(), /not applied/);
    assert.match(h.text(), /Reloaded the latest state/);
    assert.equal(h.get("notice").role, "alert");
    assert.ok(h.find("menu-a"));
    assert.match(h.text(), /Opening a Needs attention row marks it read/);

    h.state.replies.push({ error: new Error("private upstream token abc123") });
    h.state.menuResult = "unread";
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 2);
    assert.match(h.text(), new RegExp(unavailable.replaceAll(".", "\\.")));
    assert.doesNotMatch(h.text(), /private upstream|abc123/);
    assert.equal(h.get("notice").role, "alert");
    assert.equal(h.get("menu-a").disabled, false);

    h.state.replies.push({ output: { applied: "yes" } });
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 3);
    assert.match(h.text(), new RegExp(unexpected.replaceAll(".", "\\.")));
    assert.equal(h.get("menu-a").disabled, false);

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [row({ id: "a", source: "one", message: "m-a", revision: 6, edit: 7, unread: true })],
    });
    h.state.menuResult = "unread";
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 4);
    assert.ok(primaryCalls(h).length >= 3);
    assert.match(h.text(), /Inbox updated\./);
    assert.equal(h.get("menu-a").disabled, false);
    assert.ok(h.calls.every((call) => call.method === "list" || call.method === "change"));
});

test("Rune renders later Saved and Archived rows and preserves Undo across unrelated edits", async () => {
    const now = 5_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
        const rows = Array.from({ length: 48 }, (_, index) =>
            row({
                id: `item-${index}`,
                source: index % 3 === 0 ? "two" : "one",
                message: `message-${index}`,
                revision: 1,
                edit: 0,
                unread: index % 4 !== 1,
                saved: index >= 24 || index % 5 === 0,
                archived: index >= 24 || index === 0,
                action: index === 11 ? "manual" : index === 13 ? "permission" : undefined,
                kind: index === 13 ? "request" : "reply",
                at: now - index * 1_000,
                preview: index === 13 ? undefined : `Synthetic outcome ${index}`,
            }),
        );
        const h = host();
        h.state.defaultView = (query) => ({
            enabled: true,
            gap: false,
            writable: true,
            rows: filterRows(rows, query.filter ?? "review").map((item) => structuredClone(item)),
            names: { one: "Project planning", two: "Design review" },
        });

        h.render();
        await h.flush();
        assert.equal(h.find("row-item-0"), undefined, "archived item is outside Review");
        assert.ok(h.find("row-item-11"), "open follow-up remains in Needs attention");
        assert.ok(h.find("row-item-13"), "permission decision remains open in Needs attention");
        assert.equal(h.find("row-item-5"), undefined, "a read, saved reply is not in Review");

        await h.change("view-tabs", "all");
        assert.equal(
            nodesOf(h.get("rows")).filter((node) => node.role === "listitem").length,
            48,
            "All renders the full >40-item result set",
        );
        assert.equal(h.get("view-tabs").items?.find((item) => item.id === "all")?.badge, "48");
        assert.ok(h.find("row-item-0"));
        assert.ok(h.find("row-item-13"));
        assert.doesNotMatch(h.text(), /message-13/);
        assert.match(String(h.get("open-item-1").label), /Read/);
        assert.match(String(h.get("open-item-13").label), /Permission request/);

        await h.change("view-tabs", "saved");
        assert.equal(nodesOf(h.get("rows")).filter((node) => node.role === "listitem").length, 29);
        assert.ok(h.find("row-item-0"));
        assert.ok(h.find("row-item-5"));
        assert.match(String(h.get("open-item-47").label), /Synthetic outcome 47/);
        h.state.menuResult = "archived";
        await h.press("views-more");
        assert.equal(nodesOf(h.get("rows")).filter((node) => node.role === "listitem").length, 25);
        await h.press("open-item-47");
        assert.equal(h.state.scrollCalls.at(-1)?.messageId, "message-47");

        await h.change("view-tabs", "all");
        await h.press("open-item-3");
        assert.deepEqual(h.state.scrollCalls.at(-1), {
            sessionId: "two",
            messageId: "message-3",
            options: { highlight: true },
        });
        await h.key("row-item-2", "j");
        assert.equal(h.state.focusedKey, "open-item-3");
        const jumps = h.state.scrollCalls.length;
        await h.key("open-item-3", "Enter");
        assert.equal(h.state.scrollCalls.length, jumps + 1);
        assert.equal(h.state.scrollCalls.at(-1)?.messageId, "message-3");
        await h.press("first-unread");
        assert.equal(h.state.scrollCalls.at(-1)?.messageId, "message-11", "open follow-ups stay pinned");
        await h.press("next-unread");
        assert.equal(h.state.scrollCalls.at(-1)?.messageId, "message-2");
        await h.press("next-unread");
        assert.equal(h.state.scrollCalls.at(-1)?.messageId, "message-3");
        assert.equal(changeCalls(h).length, 0, "navigation and keyboard open do not acknowledge rows");

        h.state.menuResult = "save";
        await h.press("menu-item-2");
        const undo = h.state.toasts.at(-1)?.actions?.[0];
        assert.equal(undo?.label, "Undo");
        assert.deepEqual(changeCalls(h).at(-1)?.input, {
            sessionID: "one",
            id: "item-2",
            revision: 1,
            edit: 0,
            op: "save",
        });

        // A separate row's edit does not invalidate this item's Undo token.
        const changedOther = { ...rows[3], saved: true, edit: 1 };
        rows[3] = changedOther;
        rows[2] = { ...rows[2], saved: true, edit: 1 };
        await h.press("reload");
        const changesBeforeUndo = changeCalls(h).length;
        await undo?.run?.();
        await h.flush();
        assert.equal(changeCalls(h).length, changesBeforeUndo + 1);
        assert.deepEqual(changeCalls(h).at(-1)?.input, {
            sessionID: "one",
            id: "item-2",
            revision: 1,
            edit: 1,
            op: "unsave",
        });
        assert.equal(
            changeCalls(h).some((call) => (call.input as Record<string, unknown>).id === "item-3"),
            false,
        );
        assert.ok(h.calls.every((call) => call.method === "list" || call.method === "change"));
    } finally {
        clock.mockRestore();
    }
});

test("neither a delayed menu nor Undo can retarget a newer edit, revision or session", async () => {
    const h = host();
    let current = row({ id: "a", source: "one", revision: 1, edit: 0, unread: true, preview: "Private preview" });
    h.state.defaultView = () => ({ ...emptyView([current]), writable: true });
    h.render();
    await h.flush();
    let choose!: (value: string) => void;
    h.state.menuResult = () =>
        new Promise<string>((resolve) => {
            choose = resolve;
        });
    const menu = h.get("menu-a").onPress!();
    await h.flush();
    current = { ...current, revision: 2 };
    h.emitChanged();
    await h.flush();
    choose("read");
    await menu;
    await h.flush();
    assert.equal(changeCalls(h).length, 0);
    h.state.menuResult = "read";
    await h.press("menu-a");
    const toast = h.state.toasts.at(-1)!;
    assert.doesNotMatch(JSON.stringify(toast), /Private preview/);
    const undo = toast.actions![0].run!;
    for (const [revision, edit] of [
        [3, 1],
        [2, 3],
    ]) {
        current = { ...current, unread: false, revision, edit };
        h.emitChanged();
        await h.flush();
        await undo();
        await h.flush();
        assert.equal(changeCalls(h).length, 1);
    }
    current = { ...current, source: "two", revision: 2, edit: 1 };
    h.emitRouted({ id: "two", serverId: "remote", directory: "/other" });
    h.render();
    await h.flush();
    await undo();
    await h.flush();
    assert.equal(changeCalls(h).length, 1);
});

test("writes reject stale displayed rows and overlapping presses", async () => {
    const h = host();
    const initialRow = row({ id: "a", source: "one", message: "m-a", revision: 3, edit: 4, unread: true });
    const freshRow = row({ id: "a", source: "one", message: "m-a", revision: 4, edit: 5, unread: true });
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [structuredClone(initialRow)],
    });
    h.render();
    await h.flush();
    const staleHandler = h.get("row-a").onKey;
    if (!staleHandler) throw new Error("Expected stale row keyboard handler");

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [structuredClone(freshRow)],
    });
    await h.press("reload");
    assert.equal(primaryCalls(h).length, 2);
    await staleHandler({ keyName: "u" });
    await h.flush();
    assert.equal(changeCalls(h).length, 0);
    assert.match(h.text(), /changed since it was shown/);
    assert.ok(h.find("menu-a"));

    let resolveChange!: (reply: MockReply) => void;
    const pending = new Promise<MockReply>((done) => {
        resolveChange = done;
    });
    h.state.replies.push({ promise: pending });
    h.state.menuResult = "read";
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 1);
    assert.deepEqual(changeCalls(h)[0].input, {
        sessionID: "one",
        id: "a",
        revision: 4,
        edit: 5,
        op: "read",
    });
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 1);
    assert.equal(h.get("menu-a").disabled, true);
    assert.match(h.text(), /Saving Inbox change/);

    resolveChange({ output: { applied: true } });
    await h.flush();
    assert.equal(changeCalls(h).length, 1);
    assert.match(h.text(), /Inbox updated\./);
    assert.equal(h.get("menu-a").disabled, false);
});

test("read-only, disabled, unavailable, and invalid-edit views expose no personal writes", async () => {
    const h = host();
    const writableRow = row({ id: "a", source: "one", message: "m-a", edit: 4, unread: true });
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: false,
        rows: [structuredClone(writableRow)],
    });
    h.render();
    await h.flush();
    assert.equal(h.find("menu-a"), undefined);
    assert.match(h.text(), /Read-only review/);
    assert.match(h.text(), /Personal changes are unavailable/);

    h.state.defaultView = () => ({ enabled: true, gap: false, rows: [structuredClone(writableRow)] });
    await h.press("reload");
    assert.equal(h.find("menu-a"), undefined);
    assert.match(h.text(), /Read-only review/);

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [
            row({ id: "neg", edit: -1, unread: true, source: "one" }),
            row({ id: "none", unread: true, source: "one" }),
            row({ id: "frac", edit: 1.5, unread: true, source: "one" }),
            row({ id: "zero", edit: 0, unread: true, source: "one" }),
        ],
    });
    await h.press("reload");
    assert.equal(h.find("menu-neg"), undefined);
    assert.equal(h.find("menu-none"), undefined);
    assert.equal(h.find("menu-frac"), undefined);
    assert.ok(h.find("menu-zero"));
    assert.equal(h.get("menu-zero").disabled, false);
    assert.match(h.text(), /edit token is unavailable or invalid/);

    h.state.defaultView = () => ({ enabled: false, gap: false, writable: true, rows: [structuredClone(writableRow)] });
    await h.press("reload");
    assert.equal(h.find("menu-a"), undefined);
    assert.match(h.text(), /Inbox is off for this conversation/);

    h.state.defaultView = () => ({
        enabled: false,
        gap: true,
        unavailable: true,
        writable: true,
        rows: [structuredClone(writableRow)],
    });
    await h.press("reload");
    assert.equal(h.find("menu-a"), undefined);
    assert.match(h.text(), /Inbox is unavailable/);
    assert.ok(h.calls.every((call) => call.method === "list"));
});

test("preferences live on the Inbox settings page, show sources, update/reset, and apply snoozeMinutes", async () => {
    const h = host();
    const prefs: Preferences = {
        defaultFilter: "unread",
        snoozeMinutes: 240,
        sources: { defaultFilter: "ui", snoozeMinutes: "options" },
        revision: "p1",
    };
    const rows = [row({ id: "a", source: "one", message: "m-a", revision: 2, edit: 3, unread: true })];
    const now = vi.spyOn(Date, "now").mockReturnValue(2_000_000);
    try {
        h.state.defaultView = () => ({
            enabled: true,
            gap: false,
            writable: true,
            preferences: structuredClone(prefs),
            rows: structuredClone(rows),
        });
        h.render();
        await h.flush();
        assert.deepEqual(primaryCalls(h)[0], {
            method: "list",
            input: { sessionID: "one" },
            options: { server: "remote", directory: "/repo" },
        });
        assert.equal(h.get("view-tabs").value, "unread");
        assert.equal(h.find("preferences"), undefined);
        assert.equal(h.find("pref-default-filter"), undefined);
        assert.equal(h.find("pref-snooze"), undefined);
        assert.equal(h.find("pref-reset-all"), undefined);
        assert.match(h.text(), /Personal changes affect this Inbox only/);

        await h.press("open-settings");
        assert.equal(h.state.settingsOpened, "inbox");
        let settingsNode = h.renderSettings();
        let text = textOf(settingsNode);
        assert.match(text, /Default filter: Unread \(source: ui\)/);
        assert.match(text, /Snooze duration: 240 minutes \(source: options\)/);
        assert.match(text, /Reply previews: On \(source: default\)/);
        assert.match(text, /Turning off deletes stored previews/);
        assert.match(text, /never enrolls sessions or sources/);
        assert.equal(findIn(settingsNode, "pref-default-filter")?.value, "unread");
        assert.equal(findIn(settingsNode, "pref-snooze")?.value, "240");
        assert.deepEqual(
            findIn(settingsNode, "pref-snooze")?.options?.map((option) => option.value),
            ["15", "60", "240", "1440"],
        );

        await h.press("menu-a");
        assert.equal(h.state.menuOpens.length, 1);
        h.state.menuResult = "snooze";
        await h.press("menu-a");
        assert.deepEqual(changeCalls(h).at(-1)?.input, {
            sessionID: "one",
            id: "a",
            revision: 2,
            edit: 3,
            op: "snooze",
            until: 2_000_000 + 240 * 60_000,
        });
        assert.match(h.text(), /Inbox updated\./);

        // Simulate the server applying each preference update before the reload.
        prefs.revision = "p2";
        prefs.defaultFilter = "saved";
        prefs.sources.defaultFilter = "ui";
        settingsNode = h.renderSettings();
        await findIn(settingsNode, "pref-default-filter")?.onChange?.({ value: "saved" });
        await h.flush();
        assert.equal(h.calls.filter((call) => call.method === "preferences").length, 1);
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p1",
            key: "defaultFilter",
            value: "saved",
        });
        assert.match(textOf(h.renderSettings()), /Default filter: Saved/);
        assert.match(textOf(h.renderSettings()), /Inbox preferences updated\./);

        prefs.revision = "p3";
        prefs.snoozeMinutes = 1440;
        prefs.sources.snoozeMinutes = "ui";
        settingsNode = h.renderSettings();
        await findIn(settingsNode, "pref-snooze")?.onChange?.({ value: "1440" });
        await h.flush();
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p2",
            key: "snoozeMinutes",
            value: 1440,
        });

        settingsNode = h.renderSettings();
        await findIn(settingsNode, "pref-reset-default-filter")?.onPress?.();
        await h.flush();
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p3",
            key: "defaultFilter",
        });
        assert.equal(
            "value" in (h.calls.filter((call) => call.method === "preferences").at(-1)!.input as object),
            false,
        );

        settingsNode = h.renderSettings();
        await findIn(settingsNode, "pref-reset-snooze")?.onPress?.();
        await h.flush();
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p3",
            key: "snoozeMinutes",
        });

        settingsNode = h.renderSettings();
        assert.equal(findIn(settingsNode, "pref-preview-replies")?.checked, true);
        await findIn(settingsNode, "pref-preview-replies")?.onChange?.({ checked: false });
        await h.flush();
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p3",
            key: "previewReplies",
            value: false,
        });
        settingsNode = h.renderSettings();
        await findIn(settingsNode, "pref-reset-preview")?.onPress?.();
        await h.flush();
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p3",
            key: "previewReplies",
        });

        settingsNode = h.renderSettings();
        await findIn(settingsNode, "pref-reset-all")?.onPress?.();
        await h.flush();
        assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
            sessionID: "one",
            revision: "p3",
            key: "all",
        });
        assert.ok(h.calls.every((call) => ["list", "preferences", "change"].includes(call.method)));
        assert.equal(h.calls.filter((call) => call.method === "subscription").length, 0);
    } finally {
        now.mockRestore();
    }
});

test("preference changes guard conflicts, failures, stale revisions, read-only, missing and disabled views", async () => {
    const h = host();
    const prefs = {
        defaultFilter: "review" as const,
        snoozeMinutes: 60,
        sources: { defaultFilter: "default" as const, snoozeMinutes: "default" as const },
        revision: "p1",
    };
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        preferences: structuredClone(prefs),
        rows: [],
    });
    h.render();
    await h.flush();

    h.state.replies.push({ output: { applied: false } });
    let settingsNode = h.renderSettings();
    await findIn(settingsNode, "pref-default-filter")?.onChange?.({ value: "saved" });
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "preferences").length, 1);
    assert.match(h.text(), /preference was not applied/);
    assert.equal(h.get("notice").role, "alert");

    h.state.replies.push({ error: new Error("secret preference token") });
    settingsNode = h.renderSettings();
    await findIn(settingsNode, "pref-reset-all")?.onPress?.();
    await h.flush();
    assert.match(h.text(), new RegExp(unavailable.replaceAll(".", "\\.")));
    assert.doesNotMatch(h.text(), /secret preference token/);
    const resetAfterError = findIn(h.renderSettings(), "pref-reset-all");
    assert.equal(resetAfterError?.disabled, false);

    const staleSelect = findIn(h.renderSettings(), "pref-default-filter");
    const revisions = { ...prefs, revision: "p2" };
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        preferences: structuredClone(revisions),
        rows: [],
    });
    await h.press("reload");
    const preferencesBefore = h.calls.filter((call) => call.method === "preferences").length;
    await staleSelect?.onChange?.({ value: "saved" });
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "preferences").length, preferencesBefore);
    assert.match(h.text(), /preferences changed since they were shown/);

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: false,
        preferences: { ...prefs, revision: "p3", defaultFilter: "actions" },
        rows: [],
    });
    await h.press("reload");
    settingsNode = h.renderSettings();
    const readOnlyText = textOf(settingsNode);
    assert.match(readOnlyText, /Default filter: Open actions \(source: default\)/);
    assert.match(readOnlyText, /Preferences are read-only/);
    assert.equal(findIn(settingsNode, "pref-default-filter"), undefined);
    assert.equal(findIn(settingsNode, "pref-reset-all"), undefined);

    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [] });
    await h.press("reload");
    settingsNode = h.renderSettings();
    assert.match(textOf(settingsNode), /no preference or subscription settings available/);
    assert.equal(findIn(settingsNode, "preferences"), undefined);

    h.state.defaultView = () => ({
        enabled: false,
        gap: false,
        writable: true,
        preferences: { ...prefs, revision: "p4" },
        rows: [],
    });
    await h.press("reload");
    assert.match(h.text(), /OPENCODE_INBOX_POLICY sessions/);
    assert.match(h.text(), /Preferences and subscriptions are available in Inbox settings/);
    settingsNode = h.renderSettings();
    const disabledText = textOf(settingsNode);
    assert.match(disabledText, /Default filter: Review \(source: default\)/);
    const disabledReset = findIn(settingsNode, "pref-reset-all");
    assert.ok(disabledReset);
    const disabledBefore = h.calls.filter((call) => call.method === "preferences").length;
    await disabledReset?.onPress?.();
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "preferences").length, disabledBefore + 1);
    assert.equal(h.calls.filter((call) => call.method === "preferences").at(-1)?.input && true, true);
    assert.deepEqual(h.calls.filter((call) => call.method === "preferences").at(-1)?.input, {
        sessionID: "one",
        revision: "p4",
        key: "all",
    });
    assert.ok(h.calls.every((call) => call.method === "list" || call.method === "preferences"));
});

test("revocation during confirmation hides both surfaces, rejects late counts and reloads on cancel", async () => {
    const h = host();
    const old = {
        ...emptyView([row({ id: "obsolete", source: "one", preview: "Private excerpt" })]),
        writable: true,
        subscriptions: { revision: "s1", sessions: ["one"], excluded: [], autoSubscribe: false },
    };
    let finish!: (value: MockReply) => void;
    let decide!: (value: boolean) => void;
    h.state.autoCounts = false;
    h.state.replies.push(
        { output: old },
        {
            promise: new Promise<MockReply>((resolve) => {
                finish = resolve;
            }),
        },
    );
    h.render();
    h.renderSlot();
    await h.flush();
    assert.ok(h.find("row-obsolete"));
    h.state.confirm = new Promise((resolve) => {
        decide = resolve;
    });
    await findIn(h.renderSettings(), "subscription-disable-current")!.onPress!();
    await h.flush();
    h.emitChanged();
    assert.equal(h.find("row-obsolete"), undefined);
    finish({ output: old });
    await h.flush();
    assert.doesNotMatch(JSON.stringify(h.renderSlot()), /Private excerpt/);
    const before = listCalls(h).length;
    decide(false);
    await h.flush();
    assert.ok(listCalls(h).length > before);
    assert.equal(h.find("row-obsolete"), undefined);
    assert.equal(
        h.calls.some((call) => call.method === "subscription"),
        false,
    );
});

test("closing the panel during revocation hands refresh back to the sidebar", async () => {
    const h = host();
    h.render();
    h.renderSlot();
    await h.flush();
    h.state.defaultView = () => emptyView([row({ id: "fresh", source: "one", preview: "Fresh reply" })]);
    h.emitChanged();
    h.closePanel();
    await h.flush();
    assert.equal(findIn(h.renderSlot(), "sidebar-urgent-title")?.text, "Fresh reply");
});

test("subscriptions live on the Inbox settings page, list conversations, require confirmation and keep the session menu", async () => {
    const h = host();
    const subscriptions = {
        revision: "s1",
        sessions: ["one", "two"],
        excluded: ["three"],
        autoSubscribe: false,
    };
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        subscriptions: structuredClone(subscriptions),
        names: { one: "Project planning", two: "Design review", three: "Inbox triage" },
        rows: [],
    });
    h.render();
    await h.flush();
    assert.equal(h.find("subscriptions"), undefined);
    assert.equal(h.find("auto-subscribe"), undefined);
    assert.equal(h.find("subscription-disable-current"), undefined);
    assert.equal(h.state.menuItems.length, 1);
    const menu = h.state.menuItems[0];
    assert.equal(menu.menu, "session.row");
    assert.equal(menu.id, "toggle-subscription");
    assert.equal(menu.when?.("one"), true);
    assert.equal(menu.enabled?.(), true);

    let settingsNode = h.renderSettings();
    let text = textOf(settingsNode);
    assert.match(text, /Auto-subscribe future sessions only: Off/);
    assert.match(text, /Catch-up is on for Project planning\./);
    assert.match(text, /Enabled conversations/);
    assert.match(text, /Excluded conversations/);
    assert.match(text, /Design review/);
    assert.match(text, /Inbox triage/);
    assert.doesNotMatch(text, /session one|Design review \(two\)/);
    assert.ok(findIn(settingsNode, "subscription-disable-current"));
    assert.ok(findIn(settingsNode, "disable-one"));
    assert.ok(findIn(settingsNode, "disable-two"));
    assert.ok(findIn(settingsNode, "enable-three"));
    assert.equal(findIn(settingsNode, "auto-subscribe")?.checked, false);
    assert.equal(findIn(settingsNode, "enable-one"), undefined);
    assert.equal(findIn(settingsNode, "disable-three"), undefined);

    h.state.confirm = false;
    await findIn(settingsNode, "subscription-disable-current")?.onPress?.();
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "subscription").length, 0);
    assert.equal(h.state.dialogs.length, 1);
    assert.match(h.state.dialogs[0].title, /Disable Inbox subscription/);
    assert.match(h.state.dialogs[0].body ?? "", /Project planning/);
    assert.equal(h.state.dialogs[0].confirmLabel, "Disable subscription");

    h.state.confirm = true;
    settingsNode = h.renderSettings();
    await findIn(settingsNode, "subscription-disable-current")?.onPress?.();
    await h.flush();
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "disable",
    });
    assert.match(h.text(), /Inbox subscriptions updated\./);

    settingsNode = h.renderSettings();
    await findIn(settingsNode, "disable-two")?.onPress?.();
    await h.flush();
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "disable",
        target: "two",
    });
    await findIn(h.renderSettings(), "enable-three")?.onPress?.();
    await h.flush();
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "enable",
        target: "three",
    });

    await findIn(h.renderSettings(), "auto-subscribe")?.onChange?.({ checked: true });
    await h.flush();
    assert.match(h.state.dialogs.at(-1)?.title ?? "", /Auto-subscribe future sessions/);
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "autoOn",
    });
    await findIn(h.renderSettings(), "auto-subscribe")?.onChange?.({ checked: false });
    await h.flush();
    assert.match(h.state.dialogs.at(-1)?.title ?? "", /Stop auto-subscribing future sessions/);
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "autoOff",
    });

    const dialogsBefore = h.state.dialogs.length;
    menu.run("two");
    await h.flush();
    assert.equal(h.state.dialogs.length, dialogsBefore + 1);
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "disable",
        target: "two",
    });
    menu.run("four");
    await h.flush();
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "enable",
        target: "four",
    });
    menu.run("one");
    await h.flush();
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "disable",
    });
    assert.ok(h.calls.every((call) => call.method === "list" || call.method === "subscription"));
    assert.equal(h.calls.filter((call) => call.method === "subscription").length, 8);
});

test("subscription changes require subscriptions and writable, preserve disabled views and guard conflicts", async () => {
    const h = host();
    const subscriptions = {
        revision: "s1",
        sessions: ["two"],
        excluded: ["three"],
        autoSubscribe: true,
    };
    const prefs = {
        defaultFilter: "saved" as const,
        snoozeMinutes: 15,
        sources: { defaultFilter: "ui" as const, snoozeMinutes: "ui" as const },
        revision: "p1",
    };
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        subscriptions: structuredClone(subscriptions),
        preferences: structuredClone(prefs),
        rows: [],
    });
    h.render();
    await h.flush();
    let settingsNode = h.renderSettings();
    let text = textOf(settingsNode);
    assert.match(text, /Catch-up is off for this conversation\./);
    assert.ok(findIn(settingsNode, "subscription-enable-current"));
    assert.equal(findIn(settingsNode, "auto-subscribe")?.checked, true);
    assert.ok(findIn(settingsNode, "disable-two"));
    assert.ok(findIn(settingsNode, "enable-three"));

    h.state.confirm = true;
    h.state.replies.push({ output: { applied: false } });
    await findIn(settingsNode, "subscription-enable-current")?.onPress?.();
    await h.flush();
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s1",
        op: "enable",
    });
    assert.match(h.text(), /subscription change was not applied/);

    h.state.replies.push({ error: new Error("secret subscription token") });
    settingsNode = h.renderSettings();
    await findIn(settingsNode, "disable-two")?.onPress?.();
    await h.flush();
    assert.match(h.text(), new RegExp(unavailable.replaceAll(".", "\\.")));
    assert.doesNotMatch(h.text(), /secret subscription token/);
    assert.equal(findIn(h.renderSettings(), "disable-two")?.disabled, false);

    const staleDisable = findIn(h.renderSettings(), "disable-two");
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        subscriptions: { ...subscriptions, revision: "s2" },
        preferences: structuredClone(prefs),
        rows: [],
    });
    await h.press("reload");
    const subscriptionBefore = h.calls.filter((call) => call.method === "subscription").length;
    await staleDisable?.onPress?.();
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "subscription").length, subscriptionBefore);
    assert.match(h.text(), /subscriptions changed since they were shown/);

    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: false,
        subscriptions: { ...subscriptions, revision: "s3" },
        preferences: { ...prefs, revision: "p3" },
        rows: [],
    });
    await h.press("reload");
    settingsNode = h.renderSettings();
    text = textOf(settingsNode);
    assert.match(text, /Subscription settings are read-only/);
    assert.match(text, /Default filter: Saved/);
    assert.match(text, /Preferences are read-only/);
    assert.match(text, /Catch-up is off for this conversation\./);
    assert.equal(findIn(settingsNode, "auto-subscribe"), undefined);
    assert.equal(findIn(settingsNode, "subscription-enable-current"), undefined);
    assert.equal(findIn(settingsNode, "disable-two"), undefined);
    assert.equal(findIn(settingsNode, "enable-three"), undefined);
    assert.equal(findIn(settingsNode, "pref-default-filter"), undefined);

    const menu = h.state.menuItems[0];
    assert.equal(menu.when?.("one"), true);
    assert.equal(menu.enabled?.(), false);
    const readOnlyCalls = h.calls.length;
    menu.run("two");
    await h.flush();
    assert.equal(h.calls.length, readOnlyCalls);

    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [] });
    await h.press("reload");
    settingsNode = h.renderSettings();
    assert.equal(findIn(settingsNode, "subscriptions"), undefined);
    assert.equal(findIn(settingsNode, "preferences"), undefined);
    assert.equal(menu.when?.("one"), false);
    assert.equal(menu.enabled?.(), false);

    h.state.confirm = false;
    h.state.defaultView = () => ({
        enabled: false,
        gap: false,
        writable: true,
        subscriptions: { ...subscriptions, revision: "s4" },
        preferences: { ...prefs, revision: "p4" },
        rows: [],
    });
    await h.press("reload");
    text = h.text();
    assert.match(text, /OPENCODE_INBOX_POLICY sessions/);
    assert.match(text, /Inbox is off for this conversation/);
    settingsNode = h.renderSettings();
    assert.match(textOf(settingsNode), /Default filter: Saved/);
    assert.ok(findIn(settingsNode, "subscription-enable-current"));
    assert.ok(findIn(settingsNode, "disable-two"));
    assert.ok(findIn(settingsNode, "enable-three"));
    assert.equal(menu.when?.("one"), true);
    assert.equal(menu.enabled?.(), true);

    const disabledCalls = h.calls.filter((call) => call.method === "subscription").length;
    await findIn(settingsNode, "subscription-enable-current")?.onPress?.();
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "subscription").length, disabledCalls);
    h.state.confirm = true;
    settingsNode = h.renderSettings();
    await findIn(settingsNode, "subscription-enable-current")?.onPress?.();
    await h.flush();
    assert.equal(h.calls.filter((call) => call.method === "subscription").length, disabledCalls + 1);
    assert.deepEqual(h.calls.filter((call) => call.method === "subscription").at(-1)?.input, {
        sessionID: "one",
        revision: "s4",
        op: "enable",
    });
    assert.ok(h.calls.every((call) => call.method === "list" || call.method === "subscription"));
});

test("personal mutations refresh the routed sidebar unread count", async () => {
    const h = host();
    let unread = true;
    h.state.defaultView = (query) => {
        const rows = [row({ id: "a", source: "one", message: "m-a", revision: 1, edit: 0, unread })];
        if (query.filter === "unread") return { enabled: true, gap: false, rows: rows.filter((item) => item.unread) };
        if (query.filter === "all") return { enabled: true, gap: false, rows };
        return { enabled: true, gap: false, writable: true, rows };
    };
    let slot = h.renderSlot();
    await h.flush();
    slot = h.renderSlot();
    assert.equal(findIn(slot, "inbox-sidebar-pill")?.text, "1");
    h.render();
    await h.flush();
    await h.press("open-settings");
    assert.ok(h.find("menu-a"));
    unread = false;
    h.state.menuResult = "read";
    await h.press("menu-a");
    await h.flush();
    const refreshCalls = h.calls.filter((call) => call.method === "list" && (call.input as Query).filter === "all");
    assert.equal(refreshCalls.length, 2);
    assert.deepEqual(refreshCalls.at(-1)?.input, { sessionID: "one", filter: "all" });
    slot = h.renderSlot();
    await h.flush();
    assert.equal(findIn(slot, "inbox-sidebar-pill"), undefined);
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "0");
    assert.equal(findIn(slot, "open-inbox-sidebar")?.label, "Open Inbox");
});

test("a self-originated changed event during a mutation still leaves Undo available", async () => {
    const h = host();
    const initial = row({ id: "a", source: "one", message: "m-a", revision: 3, edit: 4, unread: true });
    const fresh = { ...initial, revision: 4, edit: 5, unread: false };
    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [structuredClone(initial)] });
    h.render();
    await h.flush();
    const callsBefore = primaryCalls(h).length;

    let resolveChange!: (reply: MockReply) => void;
    const pending = new Promise<MockReply>((done) => {
        resolveChange = done;
    });
    h.state.replies.push({ promise: pending });
    h.state.menuResult = "read";
    await h.press("menu-a");
    assert.equal(changeCalls(h).length, 1);
    h.state.defaultView = () => ({ enabled: true, gap: false, writable: true, rows: [structuredClone(fresh)] });
    h.emitChanged();
    await h.flush();
    assert.equal(primaryCalls(h).length, callsBefore, "in-flight mutation defers its own invalidation");
    assert.equal(h.find("menu-a"), undefined);

    resolveChange({ output: { applied: true } });
    await h.flush();
    assert.equal(primaryCalls(h).length, callsBefore + 1, "mutation completion reloads the refreshed row");
    assert.match(h.text(), /Inbox updated\./);
    assert.equal(h.state.toasts.at(-1)?.title, "Inbox updated");
    assert.equal(h.state.toasts.at(-1)?.actions?.[0]?.label, "Undo");
    assert.equal(h.get("menu-a").disabled, false);
});

test("a failed sidebar refresh retains the headings without stale counts, private rows or stale jumps", async () => {
    const h = host();
    let fail = false;
    h.state.defaultView = (query) => {
        if (fail && query.filter === "all") throw new Error("private network detail");
        const rows = [row({ id: "a", source: "one", message: "m-a", unread: true, preview: "Please review" })];
        return { enabled: true, gap: false, rows };
    };
    h.renderSlot();
    await h.flush();
    assert.equal(findIn(h.renderSlot(), "inbox-sidebar-pill")?.text, "1");
    const old = findIn(h.renderSlot(), "open-inbox-urgent-a");
    assert.equal(old?.role, "button");
    fail = true;
    h.emitChanged();
    assert.doesNotMatch(JSON.stringify(h.renderSlot()), /Please review/);
    await old?.onPress?.();
    assert.deepEqual(h.state.scrollCalls, []);
    assert.deepEqual(h.state.tabCalls, []);
    await h.flush();
    const slot = h.renderSlot();
    assert.equal(findIn(slot, "inbox-sidebar-pill"), undefined);
    assert.equal(findIn(slot, "inbox-urgent-count"), undefined);
    assert.equal(findIn(slot, "open-inbox-urgent-a"), undefined);
    assert.doesNotMatch(JSON.stringify(slot), /Please review|private network detail/);
    assert.match(String(findIn(slot, "inbox-urgent-header")?.label), /unavailable/i);
});

test("late all-rows results cannot repopulate the cache after a disconnect or revocation", async () => {
    const h = host();
    let finish!: (value: MockReply) => void;
    h.state.autoCounts = false;
    h.state.replies.push({
        promise: new Promise<MockReply>((resolve) => {
            finish = resolve;
        }),
    });
    h.renderSlot();
    await h.flush();
    h.emitConnected(false);
    finish({ output: emptyView([row({ id: "obsolete", source: "one", preview: "Old preview" })]) });
    await h.flush();
    assert.doesNotMatch(JSON.stringify(h.renderSlot()), /Old preview/);
    h.emitConnected(true);
    await h.flush();
    assert.equal(listCalls(h).length, 2);
    assert.doesNotMatch(JSON.stringify(h.renderSlot()), /Old preview/);

    h.state.defaultView = () => emptyView([row({ id: "before", source: "one", preview: "Current preview" })]);
    h.render();
    await h.flush();
    await h.change("view-tabs", "all");
    await h.flush();
    await h.get("reload").onPress?.();
    await h.flush();
    assert.ok(h.find("row-before"));
    h.state.defaultView = () => emptyView();
    await h.get("reload").onPress?.();
    await h.flush();
    assert.equal(h.find("row-before"), undefined);
    assert.doesNotMatch(JSON.stringify(h.renderSlot()), /Current preview/);
});

test("sidebar urgent section lists at most three Needs attention rows in authoritative order with native hierarchy and honest fallbacks", async () => {
    const h = host();
    const base = 5_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(base);
    try {
        h.state.defaultView = (query) => {
            if (query.filter !== "all") return emptyView();
            return {
                enabled: true,
                gap: false,
                names: { one: "Project planning", two: "Design review" },
                rows: [
                    row({
                        id: "decision",
                        source: "two",
                        message: "m-d",
                        kind: "request",
                        action: "permission",
                        unread: false,
                        at: base - 60_000,
                    }),
                    row({
                        id: "follow",
                        source: "one",
                        message: "m-f",
                        kind: "reply",
                        action: "manual",
                        unread: false,
                        at: base - 120_000,
                        preview: "Update docs",
                    }),
                    row({
                        id: "reply",
                        source: "one",
                        message: "m-r",
                        kind: "reply",
                        unread: true,
                        at: base - 180_000,
                        preview: "  Please\n check\t the PR  ",
                    }),
                    row({
                        id: "fourth",
                        source: "two",
                        message: "m-4",
                        kind: "highlight",
                        unread: true,
                        at: base - 240_000,
                        preview: "One more update",
                    }),
                    row({ id: "resolved-unread", source: "one", resolved: true, unread: true, at: base - 300_000 }),
                    row({
                        id: "snoozed",
                        source: "one",
                        snooze: base + 10_000,
                        unread: true,
                        at: base - 360_000,
                        preview: "Snoozed",
                    }),
                    row({
                        id: "archived",
                        source: "one",
                        archived: true,
                        unread: true,
                        at: base - 420_000,
                        preview: "Archived",
                    }),
                    row({
                        id: "read-reply",
                        source: "one",
                        unread: false,
                        at: base - 480_000,
                        preview: "Already read",
                    }),
                ],
            };
        };
        h.renderSlot();
        await h.flush();
        const slot = h.renderSlot();
        assert.equal(findIn(slot, "inbox-urgent-header")?.role, "button");
        assert.deepEqual(findIn(slot, "inbox-urgent-header")?.keys, ["Enter", " "]);
        assert.equal(findIn(slot, "inbox-urgent-header")?.hover, "surface-hover");
        assert.equal(findIn(slot, "inbox-urgent-header")?.h, 28);
        assert.equal(findIn(slot, "inbox-urgent-header")?.pl, 8);
        assert.equal(findIn(slot, "inbox-urgent-header")?.label, "Needs attention, 4 items, expanded, showing top 3");
        assert.equal(findIn(slot, "inbox-urgent-header")?.help, "Showing the top 3 of 4. Open Inbox to review all.");
        assert.equal(findIn(slot, "inbox-urgent-title")?.text, "Needs attention");
        assert.equal(findIn(slot, "inbox-urgent-title")?.size, 13);
        assert.equal(findIn(slot, "inbox-urgent-title")?.weight, 440);
        assert.equal(findIn(slot, "inbox-urgent-title")?.lineHeight, 16);
        assert.equal(findIn(slot, "inbox-urgent-title")?.tracking, -0.04);
        assert.equal(findIn(slot, "inbox-urgent-title")?.color, "text-faint");
        assert.equal(findIn(slot, "inbox-urgent-count")?.text, "4");
        assert.equal(findIn(slot, "inbox-urgent-count")?.variant, "subtle");

        const list = findIn(slot, "inbox-urgent-rows");
        assert.equal(list?.role, "list");
        assert.equal(list?.gap, 3);
        const order = nodesOf(list)
            .filter((node) => node.role === "listitem")
            .map((node) => node.key);
        assert.deepEqual(order, ["inbox-urgent-item-decision", "inbox-urgent-item-follow", "inbox-urgent-item-reply"]);
        assert.equal(findIn(slot, "open-inbox-urgent-fourth"), undefined);
        assert.equal(findIn(slot, "open-inbox-urgent-resolved-unread"), undefined);
        assert.equal(findIn(slot, "open-inbox-urgent-snoozed"), undefined);
        assert.equal(findIn(slot, "open-inbox-urgent-archived"), undefined);
        assert.equal(findIn(slot, "open-inbox-urgent-read-reply"), undefined);

        const decision = findIn(slot, "open-inbox-urgent-decision");
        assert.equal(decision?.role, "button");
        assert.equal(decision?.h, 28);
        assert.equal(decision?.pl, 8);
        assert.equal(decision?.pr, 8);
        assert.equal(decision?.gap, 8);
        assert.equal(decision?.radius, 6);
        assert.equal(decision?.focusable, true);
        assert.equal(decision?.hover, "surface-hover");
        assert.equal(decision?.press, "surface-press");
        assert.deepEqual(decision?.keys, ["Enter"]);
        assert.equal(findIn(decision, "sidebar-urgent-dot")?.fill, "status-warning");
        assert.equal(findIn(decision, "sidebar-urgent-title")?.text, "Permission request");
        assert.equal(findIn(decision, "sidebar-urgent-title")?.size, 13);
        assert.equal(findIn(decision, "sidebar-urgent-title")?.weight, 440);
        assert.equal(findIn(decision, "sidebar-urgent-title")?.lineHeight, 16);
        assert.equal(findIn(decision, "sidebar-urgent-title")?.color, "text-muted");
        assert.equal(findIn(decision, "sidebar-urgent-title")?.hoverGroupColor, "text-strong");
        assert.equal(findIn(decision, "sidebar-urgent-title")?.grow, 1);
        assert.equal(findIn(decision, "sidebar-urgent-title")?.truncate, true);
        assert.equal(findIn(decision, "sidebar-urgent-time")?.size, 11);
        assert.equal(findIn(decision, "sidebar-urgent-time")?.weight, 440);
        assert.equal(findIn(decision, "sidebar-urgent-time")?.lineHeight, 16);
        assert.equal(findIn(decision, "sidebar-urgent-time")?.color, "text-faint");
        assert.equal(findIn(decision, "sidebar-urgent-time")?.tabular, true);
        assert.equal(findIn(decision, "sidebar-urgent-time")?.text, "1m");

        const follow = findIn(slot, "open-inbox-urgent-follow");
        assert.equal(findIn(follow, "sidebar-urgent-title")?.text, "Update docs");
        assert.equal(findIn(follow, "sidebar-urgent-dot")?.fill, "status-warning");
        assert.match(String(follow?.label), /^Update docs · Reply · Manual follow-up/);
        assert.match(String(follow?.label), /Project planning/);

        const reply = findIn(slot, "open-inbox-urgent-reply");
        assert.equal(findIn(reply, "sidebar-urgent-title")?.text, "Please check the PR");
        assert.equal(findIn(reply, "sidebar-urgent-dot")?.fill, "accent");
        const replyLabel = String(reply?.label);
        assert.match(replyLabel, /^Please check the PR · Reply · Unread/);
        assert.equal(replyLabel.split("Please check the PR").length - 1, 1, "preview announced once");
        assert.match(replyLabel, /Project planning/);
        assert.equal(findIn(reply, "sidebar-urgent-title")?.help, undefined);
        assert.equal(reply?.help, "Please check the PR · Received CLIENT_TIME(4999820000,monthDayYearTime)");
        assert.doesNotMatch(JSON.stringify(slot), /SECRET|src-|Please\\n/);
        assert.doesNotMatch(textOf(slot), /Already read|Snoozed|Archived|One more update/);
        assert.doesNotMatch(textOf(slot), /Inbox \(/);
    } finally {
        clock.mockRestore();
    }
});

test("sidebar urgent rows open the exact source, fall back to the session, then to the Inbox panel", async () => {
    const h = host();
    h.state.defaultView = (query) =>
        query.filter === "all"
            ? {
                  enabled: true,
                  gap: false,
                  names: { one: "Project planning" },
                  rows: [
                      row({
                          id: "a",
                          source: "one",
                          message: "m-a",
                          unread: true,
                          at: Date.now() - 60_000,
                          preview: "Check the doc",
                      }),
                  ],
              }
            : emptyView();
    h.renderSlot();
    await h.flush();
    let slot = h.renderSlot();
    assert.ok(findIn(slot, "open-inbox-urgent-a"));

    await findIn(slot, "open-inbox-urgent-a")?.onKey?.({ keyName: "Enter" });
    await h.flush();
    assert.deepEqual(h.state.scrollCalls.at(-1), {
        sessionId: "one",
        messageId: "m-a",
        options: { highlight: true },
    });
    assert.equal(h.state.tabCalls.length, 0);
    assert.equal(h.state.panelOpened, undefined);
    assert.equal(h.state.toasts.length, 0);

    await findIn(slot, "open-inbox-urgent-a")?.onPress?.();
    await h.flush();
    assert.equal(h.state.scrollCalls.length, 2);
    assert.equal(h.state.panelOpened, undefined);

    h.state.scrollResult = false;
    await findIn(slot, "open-inbox-urgent-a")?.onPress?.();
    await h.flush();
    assert.deepEqual(h.state.tabCalls.at(-1), { server: "remote", sessionId: "one", focus: true });
    assert.match(h.state.info ?? "", /Exact item jump unavailable/);
    assert.equal(h.state.panelOpened, undefined);

    h.state.tabResult = null;
    await findIn(slot, "open-inbox-urgent-a")?.onPress?.();
    await h.flush();
    assert.equal(h.state.panelOpened, "inbox");
    assert.match(h.state.errors.at(-1) ?? "", /Could not open Project planning/);
    slot = h.renderSlot();
    assert.ok(findIn(slot, "open-inbox-sidebar"));
});

test("sidebar urgent rows share the active panel reload, refresh independently when closed, and never leak other scopes", async () => {
    const h = host();
    let current: InboxRow[] = [
        row({ id: "a", source: "src-other", message: "m-a", unread: true, preview: "First item" }),
        {
            ...row({
                id: "hidden",
                source: "src-other",
                unread: false,
                preview: "Read item",
            }),
            text: "SECRET_TEXT",
            snippet: "SECRET_SNIPPET",
        } as InboxRow,
    ];
    h.state.defaultView = (query) => {
        if (query.filter === "all") return { enabled: true, gap: false, rows: structuredClone(current) };
        return emptyView(structuredClone(current));
    };
    h.renderSlot();
    await h.flush();
    let slot = h.renderSlot();
    assert.equal(listCalls(h).length, 1);
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "1");
    assert.equal(findIn(slot, "sidebar-urgent-title")?.text, "First item");
    const label = String(findIn(slot, "open-inbox-urgent-a")?.label);
    assert.match(label, /First item/);
    assert.equal(label.split("First item").length - 1, 1);
    assert.doesNotMatch(label, /src-other|SECRET/);
    assert.match(label, /source conversation/);
    assert.doesNotMatch(JSON.stringify(slot), /SECRET_TEXT|SECRET_SNIPPET|Read item|src-other/);

    // Opening the panel reuses the sidebar's all-rows snapshot for tab counts
    // and updates both surfaces from one authoritative load after invalidation.
    h.render();
    await h.flush();
    assert.equal(
        listCalls(h).filter((call) => (call.input as Query).filter === "all").length,
        1,
        "panel tab counts reuse the sidebar all-rows snapshot",
    );
    assert.equal(findIn(h.renderSlot(), "sidebar-urgent-title")?.text, "First item");

    current = [row({ id: "b", source: "one", message: "m-b", unread: true, preview: "Second item" })];
    h.state.defaultView = (query) =>
        query.filter === "all"
            ? { enabled: true, gap: false, rows: structuredClone(current) }
            : emptyView(structuredClone(current));
    h.emitChanged();
    await h.flush();
    const allAfter = listCalls(h).filter((call) => (call.input as Query).filter === "all");
    assert.equal(allAfter.length, 2, "active panel load supplies the sidebar without a duplicate all query");
    slot = h.renderSlot();
    assert.equal(findIn(slot, "sidebar-urgent-title")?.text, "Second item");
    assert.equal(findIn(slot, "open-inbox-urgent-a"), undefined);
    assert.equal(findIn(slot, "inbox-urgent-count")?.text, "1");

    // With the panel closed, the sidebar refreshes itself on changed events
    // and hides private details on unavailable reads.
    h.closePanel();
    current = [row({ id: "c", source: "one", message: "m-c", unread: true, preview: "Third item" })];
    h.emitChanged();
    await h.flush();
    slot = h.renderSlot();
    assert.equal(findIn(slot, "sidebar-urgent-title")?.text, "Third item");
    h.state.defaultView = () => ({ enabled: false, gap: false, unavailable: true, rows: [] });
    h.emitChanged();
    await h.flush();
    slot = h.renderSlot();
    assert.equal(findIn(slot, "sidebar-urgent-title"), undefined);
    assert.equal(findIn(slot, "inbox-urgent-count"), undefined);

    // Disabled collection retains the geometry with no implied subscription.
    h.state.defaultView = () => ({ enabled: false, gap: false, rows: [] });
    h.emitChanged();
    await h.flush();
    slot = h.renderSlot();
    assert.equal(findIn(slot, "inbox-urgent-status")?.text, "Inbox is off here");
    assert.equal(findIn(slot, "inbox-urgent-count"), undefined);
    assert.equal(findIn(slot, "sidebar-urgent-title"), undefined);
});

test("rows group pinned Needs attention first, then Today, Yesterday and Earlier with localized relative time", async () => {
    const h = host();
    const base = new Date(2026, 11, 24, 12, 0, 0, 0).getTime();
    const clock = vi.spyOn(Date, "now").mockReturnValue(base);
    try {
        h.state.defaultView = () => ({
            enabled: true,
            gap: false,
            rows: [
                row({
                    id: "old-action",
                    source: "one",
                    kind: "request",
                    action: "manual",
                    unread: false,
                    at: base - 3 * 86_400_000 + 3_600_000,
                }),
                row({ id: "resolved", source: "one", resolved: true, unread: true, at: base - 3 * 86_400_000 }),
                row({ id: "pinned-unread", source: "one", unread: true, at: base - 1 * 3_600_000 }),
                row({ id: "today", source: "one", unread: false, at: base - 2 * 3_600_000 }),
                row({
                    id: "yesterday",
                    source: "one",
                    unread: false,
                    at: new Date(2026, 11, 23, 9, 0, 0, 0).getTime(),
                }),
                row({ id: "earlier", source: "one", unread: false, at: new Date(2026, 11, 20, 9, 0, 0, 0).getTime() }),
                row({ id: "older", source: "one", unread: false, at: new Date(2025, 10, 10, 9, 0, 0, 0).getTime() }),
            ],
        });
        h.render();
        await h.flush();
        const order = nodesOf(h.render())
            .filter(
                (node) =>
                    node.role === "listitem" ||
                    (node.role === "heading" && String(node.key ?? "").startsWith("group-")),
            )
            .map((node) => node.key);
        assert.deepEqual(order, [
            "group-attention",
            "row-old-action",
            "row-pinned-unread",
            "group-today",
            "row-today",
            "group-yesterday",
            "row-yesterday",
            "group-earlier",
            "row-resolved",
            "row-earlier",
            "row-older",
        ]);
        assert.equal(findIn(h.get("group-attention"), "group-count")?.text, "2");
        assert.equal(findIn(h.get("row-pinned-unread"), "time")?.text, "REL(-1,hour)");
        assert.equal(findIn(h.get("row-today"), "time")?.text, "REL(-2,hour)");
        assert.equal(findIn(h.get("row-yesterday"), "time")?.text, "REL_YESTERDAY");
        assert.equal(findIn(h.get("row-earlier"), "time")?.text, "REL(-4,day)");
        assert.match(String(findIn(h.get("row-older"), "time")?.text), /^CLIENT_TIME\(/);
        assert.match(String(findIn(h.get("row-older"), "time")?.text), /,monthDayYear\)/);
        assert.match(String(h.get("open-today").label), /CLIENT_TIME\([0-9]+,monthDayYearTime\)/);
        assert.match(String(h.get("open-today").help), /Received CLIENT_TIME\([0-9]+,monthDayYearTime\)/);
        assert.equal(findIn(h.get("row-pinned-unread"), "dot")?.fill, "accent");
        assert.equal(findIn(h.get("row-today"), "dot")?.fill, undefined);
        assert.equal(findIn(h.get("row-today"), "title")?.weight, "regular");
        assert.equal(findIn(h.get("row-pinned-unread"), "title")?.weight, "semibold");
    } finally {
        clock.mockRestore();
    }
});

test("rows are listitems with a separate open target and overflow button, without nested interactive controls", async () => {
    const h = host();
    h.state.defaultView = () => ({
        enabled: true,
        gap: false,
        writable: true,
        rows: [row({ id: "a", source: "one", message: "m-a", revision: 2, edit: 3, unread: true })],
    });
    h.render();
    await h.flush();
    const rowNode = h.get("row-a");
    assert.equal(rowNode.role, "listitem");
    const open = findIn(rowNode, "open-a");
    assert.ok(open);
    assert.equal(open.role, "button");
    const nestedInteractive = nodesOf(open).filter((node) =>
        ["button", "iconButton", "select", "switch", "tabs"].includes(String(node.type)),
    );
    assert.deepEqual(nestedInteractive, []);
    const menuNode = findIn(rowNode, "menu-a");
    assert.equal(menuNode?.type, "iconButton");
    assert.equal(menuNode?.icon, "outline-dots");
    assert.match(String(menuNode?.label), /Actions for Reply in this conversation/);
    assert.equal(h.get("menu-a").type, "iconButton");
    assert.equal(h.get("rows").role, "list");
    assert.ok(h.calls.every((call) => call.method === "list"));
});
