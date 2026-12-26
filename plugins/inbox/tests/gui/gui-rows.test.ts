import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
    ACTION_METADATA,
    FILTERS,
    PREVIEW_MAX_LENGTH,
    PRIMARY_TABS,
    SECONDARY_TABS,
    SNOOZE_MS,
    TABS,
    actionAllowed,
    actionMetadata,
    activeRovingIndex,
    buildChange,
    buildPreferencesInput,
    buildSubscriptionInput,
    cursorForAnchor,
    filterEmpty,
    filterLabel,
    firstUnread,
    groupAccessibleLabel,
    groupRows,
    inboxCounts,
    isFilter,
    isTabFilter,
    keyboardIntent,
    moveRovingIndex,
    moveRovingSelection,
    nextUnread,
    overflowActions,
    resolveKeyboardAction,
    rowAccessibleLabel,
    rowActions,
    rowAriaLabel,
    rowBadges,
    rowDisplayTimestamp,
    rowMatchesFilter,
    rowNeedsAttention,
    rowPresentation,
    rowWritable,
    rovingTabIndex,
    rowsForFilter,
    sanitizePreferences,
    sanitizeRow,
    sanitizeSubscriptions,
    sanitizeView,
    tabAccessibleLabel,
    tabCounts,
    tabInfo,
    validEdit,
    visibleTabs,
    type FilterOption,
} from "../../src/lib/gui-rows.ts";
import { formatLocalTime, formatRelativeTime, sessionDisplayName } from "../../src/lib/format.ts";
import { canJumpToMessage, jumpToRow, navigationMessage } from "../../src/lib/gui-nav.ts";
import type { InboxRow, InboxView } from "../../src/lib/gui-rows.ts";

function resolvedOp(action: ReturnType<typeof resolveKeyboardAction>): string | undefined {
    return action?.kind === "action" ? action.op : undefined;
}

function row(overrides: Partial<InboxRow> & Pick<InboxRow, "id">): InboxRow {
    return {
        revision: 1,
        source: "one",
        at: 1000,
        kind: "reply",
        unread: true,
        saved: false,
        archived: false,
        snooze: 0,
        ...overrides,
    };
}

function timeline(overrides: Partial<TimelineService> = {}): TimelineService {
    return {
        Turns: () => [],
        ActiveMessage: () => null,
        ScrollToMessage: () => true,
        Changed: { Connect: () => ({ Disconnect() {} }) } as unknown as Signal<[]>,
        ActiveMessageChanged: { Connect: () => ({ Disconnect() {} }) } as unknown as Signal<[string | undefined]>,
        ...overrides,
    };
}

function tabs(overrides: Partial<TabsService> = {}): TabsService {
    return {
        List: () => [],
        Open: () => "tab-one",
        Focus: () => {},
        Close: () => {},
        Move: () => {},
        Changed: { Connect: () => ({ Disconnect() {} }) } as unknown as Signal<[]>,
        ...overrides,
    };
}

test("sanitizeView keeps display metadata only, removes private extras, and deduplicates rows", () => {
    const view = sanitizeView({
        enabled: true,
        gap: false,
        unavailable: false,
        rows: [
            {
                id: "a",
                revision: 2,
                source: "one",
                message: "m-a",
                at: 10,
                kind: "reply",
                unread: true,
                saved: true,
                archived: false,
                snooze: 0,
                text: "private transcript snippet",
                snippet: "private snippet",
                work: "work-secret",
            },
            {
                id: "a",
                revision: 9,
                source: "one",
                at: 11,
                kind: "reply",
                unread: false,
                saved: false,
                archived: false,
                snooze: 0,
            },
            {
                id: "b",
                revision: 3,
                source: "two",
                message: "",
                at: 12,
                kind: "request",
                unread: false,
                saved: false,
                archived: true,
                snooze: 5000,
                action: "manual",
                group: "work-1",
            },
        ],
    });
    assert.deepEqual(view, {
        enabled: true,
        gap: false,
        rows: [
            {
                id: "a",
                revision: 2,
                source: "one",
                message: "m-a",
                at: 10,
                kind: "reply",
                unread: true,
                saved: true,
                archived: false,
                snooze: 0,
            },
            {
                id: "b",
                revision: 3,
                source: "two",
                at: 12,
                kind: "request",
                unread: false,
                saved: false,
                archived: true,
                snooze: 5000,
                action: "manual",
                group: "work-1",
            },
        ],
    });
    assert.equal("text" in view!.rows[0], false);
    assert.equal("snippet" in view!.rows[0], false);
    assert.equal("work" in view!.rows[0], false);
    assert.equal(view!.unavailable, undefined);
    assert.deepEqual(sanitizeView({ enabled: false, gap: true, unavailable: true, rows: [] }), {
        enabled: false,
        gap: true,
        unavailable: true,
        rows: [],
    });
});

test("sanitizeView rejects malformed responses and sanitizeRow requires every display field", () => {
    for (const raw of [
        null,
        undefined,
        [],
        "view",
        {},
        { enabled: true, gap: false },
        { enabled: true, gap: false, rows: "none" },
        { enabled: true, gap: "no", rows: [] },
        { enabled: true, gap: false, unavailable: "yes", rows: [] },
        { enabled: true, gap: false, rows: [null] },
        { enabled: true, gap: false, rows: [{ id: "a" }] },
        {
            enabled: true,
            gap: false,
            rows: [{ ...row({ id: "a" }), kind: "permission" }],
        },
        {
            enabled: true,
            gap: false,
            rows: [{ ...row({ id: "a" }), action: "approve" }],
        },
        {
            enabled: true,
            gap: false,
            rows: [{ ...row({ id: "a" }), message: 3 }],
        },
        {
            enabled: true,
            gap: false,
            rows: [{ ...row({ id: "a" }), group: false }],
        },
        {
            enabled: true,
            gap: false,
            rows: [{ ...row({ id: "a" }), at: Number.POSITIVE_INFINITY }],
        },
    ])
        assert.equal(sanitizeView(raw), undefined);
    assert.equal(sanitizeRow({ ...row({ id: "a" }), id: "" }), undefined);
    assert.equal(sanitizeRow({ ...row({ id: "a" }), source: "" }), undefined);
});

test("filters name every view and empty state", () => {
    assert.deepEqual(
        FILTERS.map((option) => option.value),
        ["review", "unread", "actions", "saved", "archived", "snoozed", "all"],
    );
    assert.deepEqual(
        FILTERS.map((option) => option.label),
        ["Review", "Unread", "Open actions", "Saved", "Archived", "Snoozed", "All"],
    );
    for (const option of FILTERS as readonly FilterOption[]) {
        assert.equal(isFilter(option.value), true);
        assert.equal(filterLabel(option.value), option.label);
        assert.equal(filterEmpty(option.value), option.empty);
        assert.ok(option.empty.length > 0);
    }
    assert.equal(isFilter("inbox"), false);
    assert.equal(isFilter(undefined), false);
});

test("row labels and badges stay metadata-only and expose read, action, and group state", () => {
    const item = row({
        id: "x",
        source: "src",
        message: "m-1",
        kind: "request",
        unread: false,
        saved: true,
        archived: true,
        snooze: 9999,
        action: "permission",
        group: "work-7",
    });
    assert.deepEqual(rowBadges(item), [
        { label: "Read", variant: "subtle" },
        { label: "Saved", variant: "success" },
        { label: "Archived", variant: "neutral" },
        { label: "Snoozed", variant: "warning" },
    ]);
    const label = rowAccessibleLabel(item, { session: "Project planning", time: "Dec 24, 2026, 2:15 PM" });
    assert.match(label, /Request/);
    assert.match(label, /Permission request/);
    assert.match(label, /Read/);
    assert.match(label, /Saved/);
    assert.match(label, /Archived/);
    assert.match(label, /Snoozed/);
    assert.match(label, /Project planning/);
    assert.match(label, /Dec 24, 2026, 2:15 PM/);
    assert.doesNotMatch(label, /src|m-1|work-7/);
    assert.equal("text" in item, false);
});

test("first and next unread follow displayed order, skip non-unread rows, and wrap", () => {
    const rows = [
        row({ id: "b", unread: false }),
        row({ id: "a", unread: true }),
        row({ id: "c", unread: false }),
        row({ id: "d", unread: true }),
        row({ id: "e", unread: true }),
    ];
    assert.equal(firstUnread(rows)?.id, "a");
    assert.equal(firstUnread([]), undefined);
    assert.equal(nextUnread(rows)?.id, "a");
    assert.equal(nextUnread(rows, "a")?.id, "d");
    assert.equal(nextUnread(rows, "d")?.id, "e");
    assert.equal(nextUnread(rows, "e")?.id, "a");
    assert.equal(nextUnread(rows, "c")?.id, "d");
    assert.equal(nextUnread(rows, "missing")?.id, "a");
    assert.equal(nextUnread([row({ id: "only", unread: true })], "only")?.id, "only");
    assert.equal(nextUnread([row({ id: "read", unread: false })], "read"), undefined);
    assert.equal(nextUnread([], "a"), undefined);
});

test("visible timeline anchor maps to a cursor only for the active source session", () => {
    const rows = [
        row({ id: "a", source: "one", message: "m-a" }),
        row({ id: "b", source: "two", message: "m-b" }),
        row({ id: "c", source: "one" }),
    ];
    assert.equal(cursorForAnchor(rows, "m-a", "one"), "a");
    assert.equal(cursorForAnchor(rows, "m-b", "one"), undefined);
    assert.equal(cursorForAnchor(rows, "m-b", "two"), "b");
    assert.equal(cursorForAnchor(rows, "m-c", "one"), undefined);
    assert.equal(cursorForAnchor(rows, null, "one"), undefined);
    assert.equal(cursorForAnchor(rows, undefined, "one"), undefined);
});

test("jumpToRow uses exact timeline jumps when available and falls back to the source session", () => {
    const exactRow = row({ id: "a", source: "src", message: "m-1" });
    const scrollCalls: unknown[] = [];
    const tabCalls: unknown[] = [];
    const exactTimeline = timeline({
        ScrollToMessage(sessionId, messageId, options) {
            scrollCalls.push({ sessionId, messageId, options });
            return true;
        },
    });
    const openTabs = tabs({
        Open(spec) {
            tabCalls.push(spec);
            return "tab";
        },
    });
    assert.equal(canJumpToMessage(exactRow, exactTimeline), true);
    assert.equal(canJumpToMessage(exactRow, undefined), false);
    assert.equal(canJumpToMessage(row({ id: "b", message: undefined }), exactTimeline), false);
    const exact = jumpToRow(exactRow, { target: "remote", timeline: exactTimeline, tabs: openTabs });
    assert.deepEqual(exact, { kind: "message", source: "src", message: "m-1" });
    assert.deepEqual(scrollCalls, [{ sessionId: "src", messageId: "m-1", options: { highlight: true } }]);
    assert.equal(tabCalls.length, 0);
    assert.deepEqual(
        navigationMessage(exact, () => "Project planning"),
        {
            text: "Opened the item in Project planning.",
            error: false,
        },
    );
    assert.deepEqual(navigationMessage(exact), {
        text: "Opened the item in the source conversation.",
        error: false,
    });

    const failedScroll = jumpToRow(exactRow, {
        target: "remote",
        timeline: timeline({ ScrollToMessage: () => false }),
        tabs: openTabs,
    });
    assert.deepEqual(failedScroll, { kind: "session", source: "src", exactUnavailable: true });
    assert.deepEqual(tabCalls, [{ server: "remote", sessionId: "src", focus: true }]);
    assert.deepEqual(
        navigationMessage(failedScroll, () => "Project planning"),
        {
            text: "Exact item jump unavailable. Opened Project planning.",
            error: false,
        },
    );

    const throwingTimeline = jumpToRow(exactRow, {
        target: "remote",
        timeline: timeline({
            ScrollToMessage() {
                throw new Error("timeline unavailable");
            },
        }),
        tabs: openTabs,
    });
    assert.deepEqual(throwingTimeline, { kind: "session", source: "src", exactUnavailable: true });

    const noMessage = jumpToRow(row({ id: "c", source: "src-2" }), {
        target: "remote",
        timeline: exactTimeline,
        tabs: openTabs,
    });
    assert.deepEqual(noMessage, { kind: "session", source: "src-2", exactUnavailable: false });
    assert.deepEqual(
        navigationMessage(noMessage, () => "Project planning"),
        {
            text: "Opened Project planning.",
            error: false,
        },
    );

    const failed = jumpToRow(exactRow, {
        target: "remote",
        timeline: timeline({ ScrollToMessage: () => false }),
        tabs: tabs({ Open: () => null }),
    });
    assert.deepEqual(failed, { kind: "failed", source: "src" });
    assert.deepEqual(
        navigationMessage(failed, () => "Project planning"),
        {
            text: "Could not open Project planning. Open it from the conversation list or retry.",
            error: true,
        },
    );

    const noServices = jumpToRow(exactRow, { target: "remote" });
    assert.deepEqual(noServices, { kind: "failed", source: "src" });
});

test("helper fixture shapes remain structurally a View", () => {
    const view: InboxView = { enabled: true, gap: false, rows: [row({ id: "a" })] };
    assert.equal(sanitizeView(view)!.rows.length, 1);
});

test("sanitizeView keeps verified names only and rejects malformed maps", () => {
    const view = sanitizeView({
        enabled: true,
        gap: false,
        rows: [row({ id: "a", source: "one" })],
        names: { one: " Project planning ", two: "Design review" },
    });
    assert.deepEqual(view?.names, { one: "Project planning", two: "Design review" });
    assert.equal(sanitizeView({ enabled: true, gap: false, rows: [], names: {} })?.names, undefined);
    assert.equal(sanitizeView({ enabled: true, gap: false, rows: [], names: { one: 4 } }), undefined);
    assert.equal(sanitizeView({ enabled: true, gap: false, rows: [], names: { one: "   " } }), undefined);
    assert.equal(sanitizeView({ enabled: true, gap: false, rows: [], names: { one: "x".repeat(121) } }), undefined);
    assert.equal(sanitizeView({ enabled: true, gap: false, rows: [], names: "one" }), undefined);
});

test("sanitizeView preserves writable, row edit and resolved only when valid", () => {
    const rowWithEdit = { ...row({ id: "a", revision: 4, action: "manual" }), edit: 0, resolved: true };
    const view = sanitizeView({ enabled: true, gap: false, writable: true, rows: [rowWithEdit] });
    assert.deepEqual(view, {
        enabled: true,
        gap: false,
        writable: true,
        rows: [{ ...row({ id: "a", revision: 4, action: "manual" }), edit: 0, resolved: true }],
    });
    assert.equal(sanitizeView({ enabled: true, gap: false, writable: false, rows: [] })?.writable, false);
    assert.equal(sanitizeView({ enabled: true, gap: false, writable: "yes", rows: [] }), undefined);
    assert.equal(sanitizeView({ enabled: true, gap: false, rows: [{ ...row({ id: "a" }), edit: "4" }] }), undefined);
    assert.equal(
        sanitizeView({ enabled: true, gap: false, rows: [{ ...row({ id: "a" }), resolved: "yes" }] }),
        undefined,
    );
    assert.equal(
        sanitizeView({ enabled: true, gap: false, rows: [{ ...row({ id: "a" }), edit: Number.NaN }] }),
        undefined,
    );
});

test("write gating requires writable true and a valid non-negative integer edit token", () => {
    const editable = row({ id: "a", edit: 0 });
    const view: InboxView = { enabled: true, gap: false, writable: true, rows: [editable] };
    assert.equal(validEdit(0), true);
    assert.equal(validEdit(4), true);
    assert.equal(validEdit(-1), false);
    assert.equal(validEdit(1.5), false);
    assert.equal(validEdit(Number.POSITIVE_INFINITY), false);
    assert.equal(validEdit(undefined), false);
    assert.equal(rowWritable(view, editable), true);
    assert.equal(rowWritable({ ...view, writable: false }, editable), false);
    assert.equal(rowWritable({ enabled: false, gap: false, writable: true, rows: [] }, editable), false);
    assert.equal(
        rowWritable({ enabled: true, gap: false, writable: true, unavailable: true, rows: [] }, editable),
        false,
    );
    assert.equal(rowWritable(view, { ...editable, edit: -1 }), false);
    assert.equal(rowWritable(view, { ...editable, edit: 1.5 }), false);
    assert.equal(rowWritable(view, row({ id: "no-edit" })), false);
    assert.match(rowAccessibleLabel({ ...editable, resolved: true }), /Resolved/);
});

test("row actions expose only valid personal operations and never approvals", () => {
    const manual = row({ id: "a", action: "manual", edit: 1 });
    assert.deepEqual(
        rowActions(manual).map((action) => action.op),
        ["read", "save", "snooze", "archive", "resolve"],
    );
    const closed = row({
        id: "b",
        resolved: true,
        saved: true,
        archived: true,
        snooze: 5000,
        unread: false,
        edit: 1,
    });
    assert.deepEqual(
        rowActions(closed).map((action) => action.op),
        ["unread", "unsave", "unsnooze", "restore", "reopen"],
    );
    for (const action of ["permission", "form"] as const) {
        const request = row({ id: "c", kind: "request", action, edit: 1 });
        const ops = rowActions(request).map((item) => item.op);
        assert.equal(ops.includes("resolve"), false);
        assert.equal(ops.includes("reopen"), false);
        assert.equal(actionAllowed(request, "resolve"), false);
        assert.equal(actionAllowed(request, "reopen"), false);
    }
    assert.equal(actionAllowed(closed, "resolve"), false);
    assert.equal(actionAllowed(manual, "reopen"), false);
    assert.equal(actionAllowed(row({ id: "d", edit: 1 }), "reopen"), false);
    assert.equal(actionAllowed(closed, "reopen"), true);
    assert.equal(actionAllowed(manual, "resolve"), true);
    assert.equal(actionAllowed(manual, "unread"), false);
    assert.equal(actionAllowed(closed, "read"), false);
    assert.equal(actionAllowed(closed, "unread"), true);
    assert.equal(actionAllowed(manual, "save") && actionAllowed(closed, "unsave"), true);
    assert.equal(actionAllowed(row({ id: "s", saved: true, edit: 1 }), "save"), false);
    assert.equal(actionAllowed(row({ id: "s", saved: true, edit: 1 }), "unsave"), true);
    assert.equal(actionAllowed(row({ id: "ar", archived: true, edit: 1 }), "archive"), false);
    assert.equal(actionAllowed(row({ id: "ar", archived: true, edit: 1 }), "restore"), true);
    assert.equal(actionAllowed(row({ id: "sn", snooze: 123, edit: 1 }), "snooze"), false);
    assert.equal(actionAllowed(row({ id: "sn", snooze: 123, edit: 1 }), "unsnooze"), true);
});

test("buildChange sends flat displayed revision/edit, one-hour snooze, and rejects invalid paths", () => {
    const item = row({ id: "a", revision: 7, action: "manual", edit: 3 });
    assert.deepEqual(buildChange("one", item, "read", 1_000_000), {
        sessionID: "one",
        id: "a",
        revision: 7,
        edit: 3,
        op: "read",
    });
    const snooze = buildChange("one", item, "snooze", 1_000_000);
    assert.deepEqual(snooze, {
        sessionID: "one",
        id: "a",
        revision: 7,
        edit: 3,
        op: "snooze",
        until: 1_000_000 + SNOOZE_MS,
    });
    assert.equal(SNOOZE_MS, 3_600_000);
    const unsnooze = buildChange("one", { ...item, snooze: 5000 }, "unsnooze", 1_000_000);
    assert.deepEqual(unsnooze, { sessionID: "one", id: "a", revision: 7, edit: 3, op: "unsnooze" });
    assert.equal("until" in unsnooze!, false);
    assert.equal(buildChange("one", { ...item, edit: -1 }, "read", 1_000_000), undefined);
    assert.equal(buildChange("one", { ...item, edit: 1.5 }, "read", 1_000_000), undefined);
    assert.equal(buildChange("one", row({ id: "no-edit" }), "read", 1_000_000), undefined);
    assert.equal(buildChange("", item, "read", 1_000_000), undefined);
    assert.equal(buildChange("one", item, "unread", 1_000_000), undefined);
    assert.equal(buildChange("one", item, "unsnooze", 1_000_000), undefined);
    assert.equal(buildChange("one", item, "reopen", 1_000_000), undefined);
    assert.equal(
        buildChange("one", row({ id: "p", kind: "request", action: "permission", edit: 1 }), "resolve", 1_000_000),
        undefined,
    );
    assert.equal(
        buildChange("one", row({ id: "f", kind: "request", action: "form", edit: 1 }), "resolve", 1_000_000),
        undefined,
    );
});

test("sanitizeView preserves preferences and subscriptions, including disabled views", () => {
    const raw = {
        enabled: false,
        gap: false,
        writable: true,
        rows: [],
        preferences: {
            defaultFilter: "unread",
            snoozeMinutes: 240,
            sources: { defaultFilter: "ui", snoozeMinutes: "options" },
            revision: "p1",
        },
        subscriptions: {
            revision: "s1",
            sessions: ["one", "two", "one"],
            excluded: ["three"],
            autoSubscribe: true,
        },
    };
    const view = sanitizeView(raw);
    assert.deepEqual(view, {
        enabled: false,
        gap: false,
        writable: true,
        rows: [],
        preferences: raw.preferences,
        subscriptions: { revision: "s1", sessions: ["one", "two"], excluded: ["three"], autoSubscribe: true },
    });
    assert.deepEqual(sanitizeView({ enabled: false, gap: false, writable: true, rows: [] }), {
        enabled: false,
        gap: false,
        writable: true,
        rows: [],
    });
    assert.equal(sanitizeView({ ...raw, preferences: { ...raw.preferences, defaultFilter: "nope" } }), undefined);
    assert.equal(sanitizeView({ ...raw, preferences: { ...raw.preferences, snoozeMinutes: 0 } }), undefined);
    assert.equal(
        sanitizeView({
            ...raw,
            preferences: { ...raw.preferences, sources: { defaultFilter: "bad", snoozeMinutes: "default" } },
        }),
        undefined,
    );
    assert.equal(sanitizeView({ ...raw, preferences: { ...raw.preferences, revision: "" } }), undefined);
    assert.equal(sanitizeView({ ...raw, subscriptions: { ...raw.subscriptions, sessions: [""] } }), undefined);
    assert.equal(sanitizeView({ ...raw, subscriptions: { ...raw.subscriptions, autoSubscribe: "yes" } }), undefined);
    assert.equal(
        sanitizePreferences({
            defaultFilter: "review",
            snoozeMinutes: 15,
            sources: { defaultFilter: "default", snoozeMinutes: "ui" },
            revision: "r",
        })?.defaultFilter,
        "review",
    );
    assert.equal(
        sanitizeSubscriptions({ revision: "s", sessions: [], excluded: [], autoSubscribe: false })?.autoSubscribe,
        false,
    );
});

test("buildPreferencesInput omits value for resets and validates allowed values", () => {
    assert.deepEqual(buildPreferencesInput("one", "p1", "defaultFilter", "saved"), {
        sessionID: "one",
        revision: "p1",
        key: "defaultFilter",
        value: "saved",
    });
    assert.deepEqual(buildPreferencesInput("one", "p1", "snoozeMinutes", 240), {
        sessionID: "one",
        revision: "p1",
        key: "snoozeMinutes",
        value: 240,
    });
    for (const key of ["defaultFilter", "snoozeMinutes", "all"] as const) {
        const reset = buildPreferencesInput("one", "p1", key);
        assert.deepEqual(reset, { sessionID: "one", revision: "p1", key });
        assert.equal("value" in reset!, false);
    }
    assert.equal(buildPreferencesInput("one", "p1", "defaultFilter", "bogus"), undefined);
    assert.equal(buildPreferencesInput("one", "p1", "snoozeMinutes", 30), undefined);
    assert.equal(buildPreferencesInput("one", "p1", "snoozeMinutes", "60"), undefined);
    assert.equal(buildPreferencesInput("one", "p1", "all", "saved"), undefined);
    assert.equal(buildPreferencesInput("", "p1", "all"), undefined);
    assert.equal(buildPreferencesInput("one", "", "all"), undefined);
});

test("buildSubscriptionInput defaults target to current and validates operations", () => {
    assert.deepEqual(buildSubscriptionInput("one", "s1", "enable"), {
        sessionID: "one",
        revision: "s1",
        op: "enable",
    });
    assert.deepEqual(buildSubscriptionInput("one", "s1", "disable", "one"), {
        sessionID: "one",
        revision: "s1",
        op: "disable",
    });
    assert.deepEqual(buildSubscriptionInput("one", "s1", "disable", "two"), {
        sessionID: "one",
        revision: "s1",
        op: "disable",
        target: "two",
    });
    assert.deepEqual(buildSubscriptionInput("one", "s1", "enable", "three"), {
        sessionID: "one",
        revision: "s1",
        op: "enable",
        target: "three",
    });
    assert.deepEqual(buildSubscriptionInput("one", "s1", "autoOn", "ignored"), {
        sessionID: "one",
        revision: "s1",
        op: "autoOn",
    });
    assert.deepEqual(buildSubscriptionInput("one", "s1", "autoOff"), {
        sessionID: "one",
        revision: "s1",
        op: "autoOff",
    });
    assert.equal(buildSubscriptionInput("one", "s1", "enable", ""), undefined);
    assert.equal(buildSubscriptionInput("", "s1", "enable"), undefined);
    assert.equal(buildSubscriptionInput("one", "", "enable"), undefined);
    assert.equal(buildSubscriptionInput("one", "s1", "toggle" as never), undefined);
});

test("snooze input applies configured snoozeMinutes and rejects invalid durations", () => {
    const item = row({ id: "a", revision: 2, edit: 1 });
    assert.equal(
        (buildChange("one", item, "snooze", 1_000_000, 15) as { until?: number }).until,
        1_000_000 + 15 * 60_000,
    );
    assert.equal(
        (buildChange("one", item, "snooze", 1_000_000, 1440) as { until?: number }).until,
        1_000_000 + 1440 * 60_000,
    );
    assert.equal(buildChange("one", item, "snooze", 1_000_000, 0), undefined);
    assert.equal(buildChange("one", item, "snooze", 1_000_000, Number.NaN), undefined);
});

test("sanitizeRow accepts optional bounded preview and rejects invalid types", () => {
    const item = row({ id: "p" });
    assert.deepEqual(sanitizeRow({ ...item, preview: "  hello\n  world  " }), { ...item, preview: "hello world" });
    const long = "x".repeat(PREVIEW_MAX_LENGTH + 20);
    assert.equal(PREVIEW_MAX_LENGTH, 90);
    const bounded = sanitizeRow({ ...item, preview: long })?.preview;
    assert.equal(Array.from(bounded ?? "").length, PREVIEW_MAX_LENGTH);
    assert(bounded?.endsWith("…"));
    assert.equal(sanitizeRow({ ...item, preview: "   \n\t " })?.preview, undefined);
    assert.equal("preview" in sanitizeRow({ ...item, preview: "   \n\t " })!, false);
    for (const preview of [null, 3, {}, [], true]) {
        assert.equal(sanitizeRow({ ...item, preview }), undefined);
    }
    const view = sanitizeView({
        enabled: true,
        gap: false,
        rows: [{ ...item, preview: "A summary", text: "SECRET TEXT", snippet: "SECRET SNIPPET", work: "SECRET WORK" }],
    });
    assert.equal(view?.rows[0].preview, "A summary");
    assert.equal("text" in view!.rows[0], false);
    assert.equal("snippet" in view!.rows[0], false);
    assert.equal("work" in view!.rows[0], false);
});

test("presentation deterministically separates read state, decisions, and manual follow-ups", () => {
    const unread = row({ id: "u" });
    const read = row({ id: "r", unread: false });
    const permission = row({ id: "p", kind: "request", action: "permission", unread: false });
    const form = row({ id: "f", kind: "request", action: "form" });
    const manualOpen = row({ id: "m", kind: "request", action: "manual", unread: false });
    const resolvedRead = row({ id: "rr", unread: false, resolved: true });
    const resolvedUnread = row({ id: "ru", resolved: true });

    const openPresentation = rowPresentation(manualOpen);
    assert.equal(openPresentation.category, "manual");
    assert.equal(openPresentation.followUpState, "open");
    assert.equal(openPresentation.followUpLabel, "Open follow-up");
    assert.equal(openPresentation.primaryLabel, "Open follow-up");
    assert.equal(openPresentation.readState, "read");
    assert.equal(openPresentation.readLabel, "Read");
    assert.equal(openPresentation.resolved, false);
    assert.equal(openPresentation.emphasis, "strong");
    assert.equal(openPresentation.muted, false);

    const permissionPresentation = rowPresentation(permission);
    assert.equal(permissionPresentation.category, "decision");
    assert.equal(permissionPresentation.decision, "permission");
    assert.equal(permissionPresentation.followUpState, "decision");
    assert.equal(permissionPresentation.followUpLabel, "Permission request");
    assert.equal(permissionPresentation.primaryLabel, "Permission request");
    assert.equal(permissionPresentation.muted, false);
    assert.equal(rowPresentation(form).followUpLabel, "Form request");

    const readResolved = rowPresentation(resolvedRead);
    assert.equal(readResolved.readState, "read");
    assert.equal(readResolved.resolved, true);
    assert.equal(readResolved.followUpState, "resolved");
    assert.equal(readResolved.primaryLabel, "Resolved");
    assert.equal(readResolved.emphasis, "muted");
    assert.equal(readResolved.muted, true);
    assert.deepEqual(
        readResolved.badges.map((badge) => badge.label),
        ["Read", "Resolved"],
    );

    const unreadResolved = rowPresentation(resolvedUnread);
    assert.equal(unreadResolved.readState, "unread");
    assert.equal(unreadResolved.resolved, true);
    assert.equal(unreadResolved.followUpState, "resolved");
    assert.equal(unreadResolved.emphasis, "strong");
    assert.equal(unreadResolved.muted, false);
    assert.deepEqual(
        unreadResolved.badges.map((badge) => badge.label),
        ["Unread", "Resolved"],
    );

    assert.equal(rowPresentation(unread).primaryLabel, "Unread");
    assert.equal(rowPresentation(read).primaryLabel, "Read");
    assert.equal(rowPresentation(read).muted, true);
    assert.equal(rowAccessibleLabel(permission), "Request · Permission request · Read · conversation");
    assert.equal(rowAccessibleLabel(resolvedRead), "Reply · Read · Resolved · conversation");
    assert.deepEqual(rowPresentation(manualOpen), rowPresentation(manualOpen));
});

test("tab counts mirror server filters and expose Needs attention, Unread, Saved, All, Snoozed, Archived", () => {
    const now = Date.UTC(2026, 11, 24, 18, 0);
    const rows = [
        row({ id: "a", at: now - 3_600_000 }),
        row({ id: "b", kind: "request", action: "permission", unread: false }),
        row({ id: "c", kind: "request", action: "manual", unread: false }),
        row({ id: "d", unread: false, resolved: true }),
        row({ id: "e", resolved: true }),
        row({ id: "f", unread: false, saved: true }),
        row({ id: "g", unread: true, archived: true }),
        row({ id: "h", unread: true, snooze: now + 3_600_000 }),
        row({ id: "i", unread: true, archived: true, snooze: now + 3_600_000 }),
        row({ id: "j", unread: true, snooze: now - 1000 }),
    ];
    assert.deepEqual(
        PRIMARY_TABS.map((tab) => tab.label),
        ["Needs attention", "Unread", "Saved", "All"],
    );
    assert.deepEqual(
        SECONDARY_TABS.map((tab) => tab.label),
        ["Snoozed", "Archived"],
    );
    assert.deepEqual(
        TABS.map((tab) => tab.filter),
        ["review", "unread", "saved", "all", "snoozed", "archived"],
    );
    assert.equal(isTabFilter("review"), true);
    assert.equal(isTabFilter("actions"), false);
    assert.equal(tabInfo("review")?.label, "Needs attention");
    assert.equal(tabInfo("actions"), undefined);
    assert.deepEqual(inboxCounts(rows, now), {
        review: 4,
        unread: 3,
        actions: 2,
        saved: 1,
        archived: 2,
        snoozed: 1,
        all: 10,
    });
    assert.deepEqual(tabCounts(rows, now), {
        review: 4,
        unread: 3,
        saved: 1,
        all: 10,
        snoozed: 1,
        archived: 2,
    });
    assert.deepEqual(
        visibleTabs(rows, now).map((tab) => [tab.label, tab.count]),
        [
            ["Needs attention", 4],
            ["Unread", 3],
            ["Saved", 1],
            ["All", 10],
            ["Snoozed", 1],
            ["Archived", 2],
        ],
    );
    assert.deepEqual(
        rowsForFilter(rows, "review", now).map((item) => item.id),
        ["a", "b", "c", "j"],
    );
    assert.deepEqual(
        rowsForFilter(rows, "unread", now).map((item) => item.id),
        ["a", "e", "j"],
    );
    assert.deepEqual(
        rowsForFilter(rows, "snoozed", now).map((item) => item.id),
        ["h"],
    );
    assert.equal(rowNeedsAttention(rows[3], now), false);
    assert.equal(rowNeedsAttention(rows[4], now), false);
    assert.equal(rowMatchesFilter(rows[6], "unread", now), false);
    assert.equal(tabAccessibleLabel({ label: "Needs attention", count: 5 }), "Needs attention, 5 items");
    assert.equal(tabAccessibleLabel({ label: "Saved", count: 1 }, true), "Saved, 1 item, selected");
});

test("groupRows pins Needs attention then groups remaining rows by Today, Yesterday, Earlier", () => {
    const now = Date.UTC(2026, 11, 24, 18, 0);
    const pinnedOld = row({ id: "pin-old", at: Date.UTC(2026, 11, 19, 12) });
    const pinnedDecision = row({
        id: "pin-decision",
        at: Date.UTC(2026, 11, 20, 12),
        kind: "request",
        action: "permission",
        unread: false,
    });
    const pinnedManual = row({
        id: "pin-manual",
        at: now - 5 * 3_600_000,
        kind: "request",
        action: "manual",
        unread: false,
    });
    const today = row({ id: "today", at: now - 2 * 3_600_000, unread: false });
    const todayResolved = row({ id: "today-resolved", at: now - 3_600_000, unread: false, resolved: true });
    const todaySnoozed = row({ id: "today-snoozed", at: now - 3_600_000, snooze: now + 10_000 });
    const yesterday = row({ id: "yesterday", at: Date.UTC(2026, 11, 23, 12), unread: false });
    const earlier = row({ id: "earlier", at: Date.UTC(2026, 11, 22, 12), unread: false });
    const archivedUnread = row({ id: "archived", at: Date.UTC(2026, 11, 1, 12), archived: true });
    const rows = [
        earlier,
        today,
        pinnedDecision,
        yesterday,
        archivedUnread,
        pinnedOld,
        todayResolved,
        todaySnoozed,
        pinnedManual,
    ];
    const groups = groupRows(rows, now, { timeZone: "UTC" });
    assert.deepEqual(
        groups.map((group) => [group.id, group.label, group.pinned, group.count]),
        [
            ["attention", "Needs attention", true, 3],
            ["today", "Today", false, 3],
            ["yesterday", "Yesterday", false, 1],
            ["earlier", "Earlier", false, 2],
        ],
    );
    assert.deepEqual(
        groups[0].rows.map((item) => item.id),
        ["pin-decision", "pin-old", "pin-manual"],
    );
    assert.equal(
        groups.flatMap((group) => group.rows).length,
        rows.length,
        "pinned rows are not duplicated in date groups",
    );
    assert.equal(
        groups.some((group) => group.rows.some((item) => item.id === "archived" && group.id === "attention")),
        false,
    );
    assert.deepEqual(
        groupRows([], now, { includeEmpty: true }).map((group) => [group.id, group.count]),
        [
            ["attention", 0],
            ["today", 0],
            ["yesterday", 0],
            ["earlier", 0],
        ],
    );
    assert.deepEqual(groupRows([], now), []);
    assert.equal(groupAccessibleLabel({ label: "Today", count: 1 }), "Today, 1 item");
    assert.equal(groupAccessibleLabel({ label: "Earlier", count: 4 }), "Earlier, 4 items");

    const nearMidnight = Date.UTC(2026, 11, 24, 4, 30); // Dec 23 23:30 New York
    const afterMidnight = Date.UTC(2026, 11, 24, 5, 30); // Dec 24 00:30 New York
    const readRow = row({ id: "midnight", at: nearMidnight, unread: false });
    assert.deepEqual(
        groupRows([readRow], afterMidnight, { timeZone: "America/New_York" }).map((group) => group.id),
        ["yesterday"],
    );
    assert.deepEqual(
        groupRows([readRow], afterMidnight, { timeZone: "UTC" }).map((group) => group.id),
        ["today"],
    );
});

test("roving selection helpers move deterministically without DOM assumptions", () => {
    assert.equal(activeRovingIndex(2, 5), 2);
    assert.equal(activeRovingIndex(99, 5), 0);
    assert.equal(activeRovingIndex(-1, 5), 0);
    assert.equal(activeRovingIndex(0, 0), -1);
    assert.equal(moveRovingIndex(0, 5, "next"), 1);
    assert.equal(moveRovingIndex(4, 5, "next"), 4);
    assert.equal(moveRovingIndex(4, 5, "next", { wrap: true }), 0);
    assert.equal(moveRovingIndex(0, 5, "prev"), 0);
    assert.equal(moveRovingIndex(0, 5, "prev", { wrap: true }), 4);
    assert.equal(moveRovingIndex(2, 5, "first"), 0);
    assert.equal(moveRovingIndex(2, 5, "home"), 0);
    assert.equal(moveRovingIndex(2, 5, "last"), 4);
    assert.equal(moveRovingIndex(2, 5, "end"), 4);
    assert.equal(moveRovingIndex(-1, 5, "next"), 0);
    assert.equal(moveRovingIndex(-1, 5, "prev"), 4);
    assert.equal(moveRovingIndex(0, 0, "next"), -1);
    assert.equal(rovingTabIndex(2, 2), 0);
    assert.equal(rovingTabIndex(1, 2), -1);
    assert.equal(rovingTabIndex(-1, -1), -1);
    const ids = ["a", "b", "c"];
    assert.equal(moveRovingSelection(ids, "b", "next"), "c");
    assert.equal(moveRovingSelection(ids, "c", "next"), "c");
    assert.equal(moveRovingSelection(ids, "c", "next", { wrap: true }), "a");
    assert.equal(moveRovingSelection(ids, "a", "prev"), "a");
    assert.equal(moveRovingSelection(ids, "a", "prev", { wrap: true }), "c");
    assert.equal(moveRovingSelection(ids, undefined, "next"), "a");
    assert.equal(moveRovingSelection(ids, undefined, "prev"), "c");
    assert.equal(moveRovingSelection(ids, "missing", "last"), "c");
    assert.equal(moveRovingSelection([], undefined, "next"), undefined);
});

test("keyboard intents and row actions map arrows, J/K, Enter, U, S, H, A, R safely", () => {
    assert.deepEqual(keyboardIntent("ArrowDown"), { kind: "move", move: "next" });
    assert.deepEqual(keyboardIntent("j"), { kind: "move", move: "next" });
    assert.deepEqual(keyboardIntent("J"), { kind: "move", move: "next" });
    assert.deepEqual(keyboardIntent("ArrowUp"), { kind: "move", move: "prev" });
    assert.deepEqual(keyboardIntent("k"), { kind: "move", move: "prev" });
    assert.deepEqual(keyboardIntent("Home"), { kind: "move", move: "first" });
    assert.deepEqual(keyboardIntent("End"), { kind: "move", move: "last" });
    assert.deepEqual(keyboardIntent("Enter"), { kind: "open" });
    assert.deepEqual(keyboardIntent("u"), { kind: "toggle", target: "read" });
    assert.deepEqual(keyboardIntent("s"), { kind: "toggle", target: "saved" });
    assert.deepEqual(keyboardIntent("h"), { kind: "toggle", target: "snooze" });
    assert.deepEqual(keyboardIntent("a"), { kind: "toggle", target: "archive" });
    assert.deepEqual(keyboardIntent("r"), { kind: "toggle", target: "followup" });
    assert.deepEqual(keyboardIntent("R"), { kind: "toggle", target: "followup" });
    assert.deepEqual(keyboardIntent({ key: "A", shiftKey: true }), { kind: "toggle", target: "archive" });
    assert.equal(keyboardIntent("Escape"), undefined);
    assert.equal(keyboardIntent({ key: "a", ctrlKey: true }), undefined);
    assert.equal(keyboardIntent({ key: "a", metaKey: true }), undefined);
    assert.equal(keyboardIntent({ key: "a", altKey: true }), undefined);
    assert.equal(keyboardIntent({ key: 65 }), undefined);

    const unreadRow = row({ id: "a", unread: true });
    const readRow = row({ id: "b", unread: false });
    assert.deepEqual(resolveKeyboardAction("u", unreadRow), {
        kind: "action",
        op: "read",
        label: "Mark read",
        shortcut: "U",
        metadata: ACTION_METADATA.read,
    });
    assert.equal(resolvedOp(resolveKeyboardAction("U", readRow)), "unread");
    assert.equal(resolvedOp(resolveKeyboardAction("s", readRow)), "save");
    assert.equal(resolvedOp(resolveKeyboardAction("s", row({ id: "saved", saved: true }))), "unsave");
    assert.equal(resolvedOp(resolveKeyboardAction("h", readRow)), "snooze");
    assert.equal(resolvedOp(resolveKeyboardAction("h", row({ id: "sn", snooze: 5000 }))), "unsnooze");
    assert.equal(resolvedOp(resolveKeyboardAction("a", readRow)), "archive");
    assert.equal(resolvedOp(resolveKeyboardAction("a", row({ id: "ar", archived: true }))), "restore");
    const manual = row({ id: "m", kind: "request", action: "manual" });
    assert.equal(resolvedOp(resolveKeyboardAction("r", manual)), "resolve");
    const resolved = row({ id: "rr", unread: false, resolved: true });
    assert.equal(resolvedOp(resolveKeyboardAction("r", resolved)), "reopen");
    for (const action of ["permission", "form"] as const) {
        assert.equal(resolveKeyboardAction("r", row({ id: "decision", kind: "request", action })), undefined);
    }
    assert.equal(resolveKeyboardAction("r", row({ id: "reply" })), undefined);
    assert.equal(resolveKeyboardAction("Enter"), undefined);
    assert.deepEqual(resolveKeyboardAction("Enter", unreadRow), { kind: "open" });
    assert.deepEqual(resolveKeyboardAction("ArrowDown", unreadRow), { kind: "move", move: "next" });
    assert.equal(resolveKeyboardAction("u"), undefined);
    assert.equal(resolveKeyboardAction({ key: "a", ctrlKey: true }, unreadRow), undefined);

    for (const op of [
        "read",
        "unread",
        "save",
        "unsave",
        "snooze",
        "unsnooze",
        "archive",
        "restore",
        "resolve",
        "reopen",
    ] as const) {
        const metadata = actionMetadata(op);
        assert.equal(metadata.op, op);
        assert.equal(metadata.label, ACTION_METADATA[op].label);
        assert.equal(metadata.destructive, false);
    }
});

test("overflow menu exports action metadata with shortcuts and row-specific accessible labels", () => {
    const manual = row({ id: "m", kind: "request", action: "manual", unread: true, edit: 1 });
    const menu = overflowActions(manual, { session: "Project planning", time: "Dec 24, 2026, 2:15 PM" });
    assert.deepEqual(
        menu.map((action) => [action.op, action.label, action.shortcut]),
        [
            ["read", "Mark read", "U"],
            ["save", "Save", "S"],
            ["snooze", "Snooze", "H"],
            ["archive", "Archive", "A"],
            ["resolve", "Resolve follow-up", "R"],
        ],
    );
    assert.ok(menu.every((action) => action.accessibleLabel.startsWith(`${action.label}: `)));
    assert.match(menu[0].accessibleLabel, /Project planning/);
    assert.match(menu[0].accessibleLabel, /Unread/);
    const accessible = rowAccessibleLabel(manual, { session: "Project planning", time: "Dec 24, 2026, 2:15 PM" });
    assert.equal(menu[0].accessibleLabel, `Mark read: ${accessible}`);
    assert.deepEqual(
        overflowActions(row({ id: "closed", unread: false, resolved: true })).map((action) => action.op),
        ["unread", "save", "snooze", "archive", "reopen"],
    );
    for (const action of ["permission", "form"] as const) {
        const ops = overflowActions(row({ id: "d", kind: "request", action })).map((item) => item.op);
        assert.equal(ops.includes("resolve"), false);
        assert.equal(ops.includes("reopen"), false);
    }
});

test("accessible labels, muted session names, relative time, and previews compose without raw IDs", () => {
    const now = Date.UTC(2026, 11, 24, 16, 15);
    const item = row({
        id: "i",
        source: "missing",
        at: Date.UTC(2026, 11, 24, 14, 15),
        kind: "request",
        action: "permission",
        unread: false,
        resolved: false,
        preview: "Please review the release note.",
    });
    const session = sessionDisplayName({ other: "Design review" }, "missing");
    assert.equal(session, "Conversation unavailable");
    const relative = formatRelativeTime(item.at, now, "en-US", "America/New_York");
    const absolute = formatLocalTime(item.at, "en-US", "America/New_York");
    assert.equal(relative, "2h");
    assert.equal(absolute, "Dec 24, 2026, 9:15 AM");
    assert.deepEqual(rowDisplayTimestamp(item, now, "en-US", "America/New_York"), {
        relative: "2h",
        absolute: "Dec 24, 2026, 9:15 AM",
    });
    const label = rowAriaLabel(item, {
        session,
        relativeTime: relative,
        time: absolute,
    });
    assert.equal(label, rowAccessibleLabel(item, { session, relativeTime: relative, time: absolute }));
    for (const expected of [
        "Request",
        "Permission request",
        "Read",
        "Conversation unavailable",
        "2h",
        "Dec 24, 2026, 9:15 AM",
        "Please review the release note.",
    ]) {
        assert.match(label, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.doesNotMatch(label, /missing/);
    const resolved = row({ id: "res", unread: false, resolved: true, source: "ses_abc123" });
    assert.equal(
        rowAccessibleLabel(resolved, { session: sessionDisplayName({}, resolved.source, { shortRef: true }) }),
        "Reply · Read · Resolved · Conversation …abc123",
    );
    assert.equal(
        rowAccessibleLabel(row({ id: "m", kind: "request", action: "manual", unread: false }), {
            session: "Project planning",
        }),
        "Request · Manual follow-up · Read · Project planning",
    );
    assert.deepEqual(PRIMARY_TABS, TABS.slice(0, 4));
    assert.deepEqual(SECONDARY_TABS, TABS.slice(4));
});
