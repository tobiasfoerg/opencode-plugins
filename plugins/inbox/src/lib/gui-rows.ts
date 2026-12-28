import type {
    Change,
    Filter,
    Row,
    View,
    Preferences,
    PreferenceInput,
    Subscriptions,
    SubscriptionInput,
} from "./types.ts";
import { extractPreview } from "./preview.ts";
import {
    calendarDayOffset,
    formatTimestamp,
    itemCount,
    mutedSessionName,
    sessionDisplayName,
    type SessionNameOptions,
} from "./format.ts";

export type PreferenceSource = Preferences["sources"]["defaultFilter"];
export type InboxPreferences = Preferences;
export type SubscriptionOp = SubscriptionInput["op"];
export type InboxSubscriptions = Subscriptions;
export type PreferencesInput = PreferenceInput;
export type { SubscriptionInput };

/** Display row: server metadata plus an optional bounded single-line preview. */
export type InboxRow = Row & { preview?: string };
export type InboxView = Omit<View, "rows"> & { rows: InboxRow[] };
export { mutedSessionName, sessionDisplayName, type SessionNameOptions };

export type ChangeOp = Change["op"];
export type ChangeInput = Change & { sessionID: string; edit: number };

export const SNOOZE_MINUTES = [15, 60, 240, 1440] as const;
export const SNOOZE_DEFAULT_MINUTES = 60;
export const SNOOZE_MS = SNOOZE_DEFAULT_MINUTES * 60_000;

export type FilterOption = { value: Filter; label: string; empty: string };
export type BadgeTone = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success";
export type RowBadge = { label: string; variant: BadgeTone };

export const FILTERS: readonly FilterOption[] = Object.freeze([
    { value: "review", label: "Review", empty: "Nothing needs review." },
    { value: "unread", label: "Unread", empty: "No unread items." },
    { value: "actions", label: "Open actions", empty: "No open actions." },
    { value: "saved", label: "Saved", empty: "No saved items." },
    { value: "archived", label: "Archived", empty: "No archived items." },
    { value: "snoozed", label: "Snoozed", empty: "No snoozed items." },
    { value: "all", label: "All", empty: "No Inbox items." },
]);

const KINDS = new Set<InboxRow["kind"]>(["reply", "highlight", "request"]);
const ACTIONS = new Set<NonNullable<InboxRow["action"]>>(["manual", "permission", "form"]);
export const PREVIEW_MAX_LENGTH = 90;

function cleanPreview(value: unknown): string | undefined {
    return typeof value === "string" ? extractPreview(value) : undefined;
}

export function isFilter(value: unknown): value is Filter {
    return typeof value === "string" && FILTERS.some((option) => option.value === value);
}

export function filterInfo(filter: Filter): FilterOption {
    return FILTERS.find((option) => option.value === filter) ?? FILTERS[0];
}

export function filterLabel(filter: Filter): string {
    return filterInfo(filter).label;
}

export function filterEmpty(filter: Filter): string {
    return filterInfo(filter).empty;
}

function finite(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Keep only display metadata from the server's View. Extra fields, including
 * any private snippet a misbehaving or newer server might attach, are dropped.
 */
export function sanitizeRow(raw: unknown): InboxRow | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    const id = text(value.id);
    const source = text(value.source);
    if (!id || !source) return undefined;
    if (!finite(value.revision) || !finite(value.at) || !finite(value.snooze)) return undefined;
    if (typeof value.kind !== "string" || !KINDS.has(value.kind as InboxRow["kind"])) return undefined;
    if (typeof value.unread !== "boolean" || typeof value.saved !== "boolean" || typeof value.archived !== "boolean")
        return undefined;

    let edit: number | undefined;
    if (value.edit !== undefined) {
        if (!finite(value.edit)) return undefined;
        edit = value.edit;
    }
    let resolved: boolean | undefined;
    if (value.resolved !== undefined) {
        if (typeof value.resolved !== "boolean") return undefined;
        resolved = value.resolved;
    }

    let message: string | undefined;
    if (value.message !== undefined) {
        if (typeof value.message !== "string") return undefined;
        message = text(value.message);
    }
    let action: InboxRow["action"];
    if (value.action !== undefined) {
        if (typeof value.action !== "string" || !ACTIONS.has(value.action as NonNullable<InboxRow["action"]>))
            return undefined;
        action = value.action as NonNullable<InboxRow["action"]>;
    }
    let group: string | undefined;
    if (value.group !== undefined) {
        if (typeof value.group !== "string") return undefined;
        group = text(value.group);
    }
    let preview: string | undefined;
    if (value.preview !== undefined) {
        if (typeof value.preview !== "string") return undefined;
        preview = cleanPreview(value.preview);
    }

    const row: InboxRow = {
        id,
        revision: value.revision,
        source,
        at: value.at,
        kind: value.kind as InboxRow["kind"],
        unread: value.unread,
        saved: value.saved,
        archived: value.archived,
        snooze: value.snooze,
    };
    if (edit !== undefined) row.edit = edit;
    if (resolved !== undefined) row.resolved = resolved;
    if (message) row.message = message;
    if (message && row.kind === "reply" && text(value.turnAnchor)) row.turnAnchor = text(value.turnAnchor);
    if (action) row.action = action;
    if (group) row.group = group;
    if (preview) row.preview = preview;
    return row;
}

const PREFERENCE_SOURCES = new Set<PreferenceSource>(["ui", "options", "default"]);
const SUBSCRIPTION_OPS = new Set<SubscriptionOp>(["enable", "disable", "autoOn", "autoOff"]);

function preferenceSource(value: unknown): PreferenceSource | undefined {
    return typeof value === "string" && PREFERENCE_SOURCES.has(value as PreferenceSource)
        ? (value as PreferenceSource)
        : undefined;
}

function stringList(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const result: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== "string" || !item.length) return undefined;
        if (seen.has(item)) continue;
        seen.add(item);
        result.push(item);
    }
    return result;
}

export function sanitizePreferences(raw: unknown): InboxPreferences | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    if (typeof value.defaultFilter !== "string" || !isFilter(value.defaultFilter)) return undefined;
    if (!finite(value.snoozeMinutes) || value.snoozeMinutes <= 0) return undefined;
    if (!value.sources || typeof value.sources !== "object" || Array.isArray(value.sources)) return undefined;
    const sources = value.sources as Record<string, unknown>;
    const defaultFilter = preferenceSource(sources.defaultFilter);
    const snoozeMinutes = preferenceSource(sources.snoozeMinutes);
    const revision = text(value.revision);
    if (!defaultFilter || !snoozeMinutes || !revision) return undefined;
    if (value.previewReplies !== undefined && typeof value.previewReplies !== "boolean") return undefined;
    const previewSource = value.previewReplies === undefined ? undefined : preferenceSource(sources.previewReplies);
    if (value.previewReplies !== undefined && !previewSource) return undefined;
    return {
        defaultFilter: value.defaultFilter,
        snoozeMinutes: value.snoozeMinutes,
        sources: { defaultFilter, snoozeMinutes, ...(previewSource ? { previewReplies: previewSource } : {}) },
        revision,
        ...(value.previewReplies !== undefined ? { previewReplies: value.previewReplies } : {}),
    };
}

export function sanitizeSubscriptions(raw: unknown): InboxSubscriptions | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    const revision = text(value.revision);
    const sessions = stringList(value.sessions);
    const excluded = stringList(value.excluded);
    if (!revision || !sessions || !excluded || typeof value.autoSubscribe !== "boolean") return undefined;
    return { revision, sessions, excluded, autoSubscribe: value.autoSubscribe };
}

export function sanitizeNames(raw: unknown): Record<string, string> | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const result: Record<string, string> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!id || typeof value !== "string") return undefined;
        const name = value.trim();
        if (!name || name.length > 120) return undefined;
        result[id] = name;
    }
    return result;
}

export function sanitizeView(raw: unknown): InboxView | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    if (typeof value.enabled !== "boolean" || typeof value.gap !== "boolean") return undefined;
    if (value.unavailable !== undefined && typeof value.unavailable !== "boolean") return undefined;
    if (value.writable !== undefined && typeof value.writable !== "boolean") return undefined;
    if (value.preferences !== undefined) {
        if (!sanitizePreferences(value.preferences)) return undefined;
    }
    if (value.subscriptions !== undefined) {
        if (!sanitizeSubscriptions(value.subscriptions)) return undefined;
    }
    const names = value.names === undefined ? undefined : sanitizeNames(value.names);
    if (value.names !== undefined && !names) return undefined;
    if (!Array.isArray(value.rows)) return undefined;

    const rows: InboxRow[] = [];
    const seen = new Set<string>();
    for (const entry of value.rows) {
        const row = sanitizeRow(entry);
        if (!row) return undefined;
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
    }
    const view: InboxView = { enabled: value.enabled, gap: value.gap, rows };
    if (value.unavailable === true) view.unavailable = true;
    if (value.writable !== undefined) view.writable = value.writable;
    if (value.preferences !== undefined) view.preferences = sanitizePreferences(value.preferences);
    if (value.subscriptions !== undefined) view.subscriptions = sanitizeSubscriptions(value.subscriptions);
    if (names && Object.keys(names).length) view.names = names;
    return view;
}

export function kindLabel(kind: InboxRow["kind"]): string {
    if (kind === "reply") return "Reply";
    if (kind === "highlight") return "Highlight";
    return "Request";
}

export function actionLabel(action: NonNullable<InboxRow["action"]>): string {
    if (action === "manual") return "Manual follow-up";
    if (action === "permission") return "Permission request";
    return "Form request";
}

export function rowBadges(row: InboxRow): RowBadge[] {
    const badges: RowBadge[] = [
        row.unread ? { label: "Unread", variant: "accent" } : { label: "Read", variant: "subtle" },
    ];
    if (row.saved) badges.push({ label: "Saved", variant: "success" });
    if (row.archived) badges.push({ label: "Archived", variant: "neutral" });
    if (row.snooze > 0) badges.push({ label: "Snoozed", variant: "warning" });
    if (row.resolved === true) badges.push({ label: "Resolved", variant: "neutral" });
    return badges;
}

export type RowReadState = "unread" | "read";
export type RowFollowUpState = "none" | "open" | "decision" | "resolved";
export type RowCategory = "decision" | "manual" | "update";
export type RowEmphasis = "strong" | "normal" | "muted";

export type RowPresentation = {
    category: RowCategory;
    readState: RowReadState;
    readLabel: "Unread" | "Read";
    resolved: boolean;
    followUpState: RowFollowUpState;
    followUpLabel?: string;
    decision?: "permission" | "form";
    primaryLabel: string;
    emphasis: RowEmphasis;
    muted: boolean;
    badges: RowBadge[];
    preview?: string;
};

/**
 * Deterministic row styling and labeling, independent of DOM. Decisions stay
 * open and distinct from read state; manual follow-ups distinguish open from
 * resolved; read and resolved remain independent booleans.
 */
export function rowPresentation(row: InboxRow): RowPresentation {
    const readState: RowReadState = row.unread ? "unread" : "read";
    const readLabel: "Unread" | "Read" = row.unread ? "Unread" : "Read";
    const resolved = row.resolved === true;
    const decision = row.action === "permission" || row.action === "form" ? row.action : undefined;

    let category: RowCategory = "update";
    let followUpState: RowFollowUpState = "none";
    let followUpLabel: string | undefined;
    let primaryLabel: string = readLabel;

    if (decision) {
        category = "decision";
        followUpState = "decision";
        followUpLabel = actionLabel(decision);
        primaryLabel = followUpLabel;
    } else if (row.action === "manual" && !resolved) {
        category = "manual";
        followUpState = "open";
        followUpLabel = "Open follow-up";
        primaryLabel = followUpLabel;
    } else if (resolved) {
        category = row.action === "manual" ? "manual" : "update";
        followUpState = "resolved";
        followUpLabel = "Resolved";
        primaryLabel = followUpLabel;
    }

    const needsAction = followUpState === "decision" || followUpState === "open";
    const emphasis: RowEmphasis = row.unread || needsAction ? "strong" : "muted";
    const presentation: RowPresentation = {
        category,
        readState,
        readLabel,
        resolved,
        followUpState,
        primaryLabel,
        emphasis,
        muted: emphasis === "muted",
        badges: rowBadges(row),
    };
    if (followUpLabel) presentation.followUpLabel = followUpLabel;
    if (decision) presentation.decision = decision;
    if (row.preview) presentation.preview = row.preview;
    return presentation;
}

export type RowDisplayContext = {
    session?: string;
    time?: string;
    relativeTime?: string;
    preview?: string;
};

export function rowAccessibleLabel(row: InboxRow, context: RowDisplayContext = {}): string {
    const presentation = rowPresentation(row);
    const parts: string[] = [kindLabel(row.kind)];
    if (row.action) parts.push(actionLabel(row.action));
    for (const badge of presentation.badges) parts.push(badge.label);
    parts.push(context.session ?? "conversation");
    if (context.relativeTime) parts.push(context.relativeTime);
    if (context.time) parts.push(context.time);
    const preview = context.preview ?? row.preview;
    if (preview) parts.push(preview);
    return parts.join(" · ");
}

/** Alias used by aria-label builders that want the full composed label. */
export function rowAriaLabel(row: InboxRow, context: RowDisplayContext = {}): string {
    return rowAccessibleLabel(row, context);
}

export function rowDisplayTimestamp(
    row: InboxRow,
    now: number,
    locale?: string | readonly string[],
    timeZone?: string,
): { relative: string; absolute: string } {
    return formatTimestamp(row.at, now, locale, timeZone);
}

export function firstUnread(rows: readonly InboxRow[]): InboxRow | undefined {
    return rows.find((row) => row.unread);
}

export function nextUnread(rows: readonly InboxRow[], currentId?: string): InboxRow | undefined {
    if (rows.length === 0) return undefined;
    const index = currentId ? rows.findIndex((row) => row.id === currentId) : -1;
    const start = index >= 0 ? index + 1 : 0;
    for (let offset = 0; offset < rows.length; offset++) {
        const row = rows[(start + offset) % rows.length];
        if (row.unread) return row;
    }
    return undefined;
}

/**
 * Use the host's visible timeline anchor as a cursor without treating
 * visibility as a read receipt.
 */
export function cursorForAnchor(
    rows: readonly InboxRow[],
    anchor: string | null | undefined,
    sessionID: string,
): string | undefined {
    if (!anchor) return undefined;
    return rows.find((row) => row.source === sessionID && row.message === anchor)?.id;
}

export function validEdit(edit: unknown): edit is number {
    return typeof edit === "number" && Number.isInteger(edit) && edit >= 0;
}

export function rowWritable(view: InboxView | undefined, row: InboxRow): boolean {
    return Boolean(view && view.enabled && view.unavailable !== true && view.writable === true && validEdit(row.edit));
}

export function actionAllowed(row: InboxRow, op: ChangeOp): boolean {
    switch (op) {
        case "read":
            return row.unread;
        case "unread":
            return !row.unread;
        case "save":
            return !row.saved;
        case "unsave":
            return row.saved;
        case "snooze":
            return row.snooze <= 0;
        case "unsnooze":
            return row.snooze > 0;
        case "archive":
            return !row.archived;
        case "restore":
            return row.archived;
        case "resolve":
            return row.action === "manual" && row.resolved !== true;
        case "reopen":
            return row.resolved === true && !row.action;
    }
}

export type ActionShortcut = "U" | "S" | "H" | "A" | "R";
export type ActionGroup = "status" | "organize" | "follow-up";
export type ActionMetadata = {
    op: ChangeOp;
    label: string;
    shortcut: ActionShortcut;
    group: ActionGroup;
    destructive: boolean;
};

/** Metadata shared by overflow menus, keyboard hints and accessible labels. */
export const ACTION_METADATA: Readonly<Record<ChangeOp, ActionMetadata>> = Object.freeze({
    read: { op: "read", label: "Mark read", shortcut: "U", group: "status", destructive: false },
    unread: { op: "unread", label: "Mark unread", shortcut: "U", group: "status", destructive: false },
    save: { op: "save", label: "Save", shortcut: "S", group: "organize", destructive: false },
    unsave: { op: "unsave", label: "Unsave", shortcut: "S", group: "organize", destructive: false },
    snooze: { op: "snooze", label: "Snooze", shortcut: "H", group: "organize", destructive: false },
    unsnooze: { op: "unsnooze", label: "Unsnooze", shortcut: "H", group: "organize", destructive: false },
    archive: { op: "archive", label: "Archive", shortcut: "A", group: "organize", destructive: false },
    restore: { op: "restore", label: "Restore", shortcut: "A", group: "organize", destructive: false },
    resolve: {
        op: "resolve",
        label: "Resolve follow-up",
        shortcut: "R",
        group: "follow-up",
        destructive: false,
    },
    reopen: {
        op: "reopen",
        label: "Reopen follow-up",
        shortcut: "R",
        group: "follow-up",
        destructive: false,
    },
});

export function actionMetadata(op: ChangeOp): ActionMetadata {
    return ACTION_METADATA[op];
}

export function rowActions(row: InboxRow): { op: ChangeOp; label: string }[] {
    const actions: { op: ChangeOp; label: string }[] = [
        { op: row.unread ? "read" : "unread", label: ACTION_METADATA[row.unread ? "read" : "unread"].label },
        { op: row.saved ? "unsave" : "save", label: ACTION_METADATA[row.saved ? "unsave" : "save"].label },
        {
            op: row.snooze > 0 ? "unsnooze" : "snooze",
            label: ACTION_METADATA[row.snooze > 0 ? "unsnooze" : "snooze"].label,
        },
        {
            op: row.archived ? "restore" : "archive",
            label: ACTION_METADATA[row.archived ? "restore" : "archive"].label,
        },
    ];
    if (actionAllowed(row, "resolve")) actions.push({ op: "resolve", label: ACTION_METADATA.resolve.label });
    if (actionAllowed(row, "reopen")) actions.push({ op: "reopen", label: ACTION_METADATA.reopen.label });
    return actions;
}

export type OverflowAction = ActionMetadata & { accessibleLabel: string };

/** Action metadata for an overflow menu, with row-specific accessible labels. */
export function overflowActions(row: InboxRow, context: RowDisplayContext = {}): OverflowAction[] {
    const accessible = rowAccessibleLabel(row, context);
    return rowActions(row).map((action) => {
        const metadata = ACTION_METADATA[action.op];
        return { ...metadata, accessibleLabel: `${metadata.label}: ${accessible}` };
    });
}

export function buildChange(
    sessionID: string,
    row: InboxRow,
    op: ChangeOp,
    now: number = Date.now(),
    snoozeMinutes: number = SNOOZE_DEFAULT_MINUTES,
): ChangeInput | undefined {
    if (!sessionID || !validEdit(row.edit) || !Number.isFinite(row.revision) || !actionAllowed(row, op))
        return undefined;
    if (op === "snooze" && (!Number.isFinite(snoozeMinutes) || snoozeMinutes <= 0)) return undefined;
    const input: ChangeInput = {
        sessionID,
        id: row.id,
        revision: row.revision,
        edit: row.edit,
        op,
    };
    if (op === "snooze") input.until = now + snoozeMinutes * 60_000;
    return input;
}

export function buildPreferencesInput(
    sessionID: string,
    revision: string,
    key: PreferencesInput["key"],
    value?: string | number | boolean,
): PreferencesInput | undefined {
    if (!sessionID || !revision) return undefined;
    if (key === "all") {
        if (value !== undefined) return undefined;
        return { sessionID, revision, key };
    }
    if (key === "defaultFilter") {
        if (value === undefined) return { sessionID, revision, key };
        if (typeof value !== "string" || !isFilter(value)) return undefined;
        return { sessionID, revision, key, value };
    }
    if (key === "snoozeMinutes") {
        if (value === undefined) return { sessionID, revision, key };
        if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            !(SNOOZE_MINUTES as readonly number[]).includes(value)
        )
            return undefined;
        return { sessionID, revision, key, value };
    }
    if (key === "previewReplies") {
        if (value === undefined) return { sessionID, revision, key };
        if (typeof value !== "boolean") return undefined;
        return { sessionID, revision, key, value };
    }
    return undefined;
}

export function isSubscriptionOp(value: unknown): value is SubscriptionOp {
    return typeof value === "string" && SUBSCRIPTION_OPS.has(value as SubscriptionOp);
}

export function buildSubscriptionInput(
    sessionID: string,
    revision: string,
    op: SubscriptionOp,
    target?: string,
): SubscriptionInput | undefined {
    if (!sessionID || !revision || !isSubscriptionOp(op)) return undefined;
    if (target !== undefined && !target.length) return undefined;
    const input: SubscriptionInput = { sessionID, revision, op };
    if ((op === "enable" || op === "disable") && target && target !== sessionID) input.target = target;
    return input;
}

export type TabFilter = Exclude<Filter, "actions">;
export type TabPlacement = "primary" | "secondary";
export type TabDefinition = {
    filter: TabFilter;
    label: string;
    empty: string;
    placement: TabPlacement;
};

/** Primary tabs shown in the tab bar; decisions and unread fold into Needs attention. */
export const PRIMARY_TABS: readonly TabDefinition[] = Object.freeze([
    { filter: "review", label: "Needs attention", empty: "Nothing needs attention.", placement: "primary" },
    { filter: "unread", label: "Unread", empty: "No unread items.", placement: "primary" },
    { filter: "saved", label: "Saved", empty: "No saved items.", placement: "primary" },
    { filter: "all", label: "All", empty: "No Inbox items.", placement: "primary" },
]);

/** Secondary tabs for less frequent views (Snoozed and Archived). */
export const SECONDARY_TABS: readonly TabDefinition[] = Object.freeze([
    { filter: "snoozed", label: "Snoozed", empty: "No snoozed items.", placement: "secondary" },
    { filter: "archived", label: "Archived", empty: "No archived items.", placement: "secondary" },
]);

export const TABS: readonly TabDefinition[] = Object.freeze([...PRIMARY_TABS, ...SECONDARY_TABS]);

export function isTabFilter(filter: Filter): filter is TabFilter {
    return TABS.some((tab) => tab.filter === filter);
}

export function tabInfo(filter: Filter): TabDefinition | undefined {
    return TABS.find((tab) => tab.filter === filter);
}

/** Mirrors the server's filter predicates so local tab counts match loaded rows. */
export function rowMatchesFilter(row: InboxRow, filter: Filter, now: number = Date.now()): boolean {
    const snoozed = row.snooze > now;
    switch (filter) {
        case "all":
            return true;
        case "review":
            return (
                !row.archived &&
                !snoozed &&
                !(row.resolved === true && !row.action) &&
                (row.unread || row.action !== undefined)
            );
        case "unread":
            return !row.archived && !snoozed && row.unread;
        case "actions":
            return !row.archived && !snoozed && row.action !== undefined;
        case "saved":
            return row.saved;
        case "archived":
            return row.archived;
        case "snoozed":
            return !row.archived && snoozed;
        default:
            return false;
    }
}

export function rowsForFilter(rows: readonly InboxRow[], filter: Filter, now: number = Date.now()): InboxRow[] {
    return rows.filter((row) => rowMatchesFilter(row, filter, now));
}

export type InboxCounts = Record<Filter, number>;

export function inboxCounts(rows: readonly InboxRow[], now: number = Date.now()): InboxCounts {
    const counts: InboxCounts = { review: 0, unread: 0, actions: 0, saved: 0, archived: 0, snoozed: 0, all: 0 };
    for (const row of rows) {
        for (const filter of ["review", "unread", "actions", "saved", "archived", "snoozed", "all"] as const) {
            if (rowMatchesFilter(row, filter, now)) counts[filter]++;
        }
    }
    return counts;
}

export function tabCounts(rows: readonly InboxRow[], now: number = Date.now()): Record<TabFilter, number> {
    const counts = inboxCounts(rows, now);
    return {
        review: counts.review,
        unread: counts.unread,
        saved: counts.saved,
        all: counts.all,
        snoozed: counts.snoozed,
        archived: counts.archived,
    };
}

export type InboxTab = TabDefinition & { count: number };

/** Needs attention, Unread, Saved, All, Snoozed and Archived with live counts. */
export function visibleTabs(rows: readonly InboxRow[], now: number = Date.now()): InboxTab[] {
    const counts = tabCounts(rows, now);
    return TABS.map((tab) => ({ ...tab, count: counts[tab.filter] }));
}

export function tabAccessibleLabel(tab: Pick<TabDefinition, "label"> & { count: number }, selected = false): string {
    return `${tab.label}, ${itemCount(tab.count)}${selected ? ", selected" : ""}`;
}

export type RowGroupID = "attention" | "today" | "yesterday" | "earlier";
export type RowGroup = {
    id: RowGroupID;
    label: string;
    pinned: boolean;
    count: number;
    rows: InboxRow[];
};
export type RowGroupOptions = { includeEmpty?: boolean; timeZone?: string };

export function rowNeedsAttention(row: InboxRow, now: number = Date.now()): boolean {
    const snoozed = row.snooze > now;
    return (
        !row.archived && !snoozed && !(row.resolved === true && !row.action) && (row.unread || row.action !== undefined)
    );
}

const ROW_GROUPS: readonly { id: RowGroupID; label: string; pinned: boolean }[] = Object.freeze([
    { id: "attention", label: "Needs attention", pinned: true },
    { id: "today", label: "Today", pinned: false },
    { id: "yesterday", label: "Yesterday", pinned: false },
    { id: "earlier", label: "Earlier", pinned: false },
]);

/**
 * Pinned Needs attention rows come first, then remaining rows by local calendar
 * day (Today, Yesterday, Earlier). Empty groups are omitted unless requested.
 */
export function groupRows(
    rows: readonly InboxRow[],
    now: number = Date.now(),
    options: RowGroupOptions = {},
): RowGroup[] {
    const buckets: Record<RowGroupID, InboxRow[]> = { attention: [], today: [], yesterday: [], earlier: [] };
    for (const row of rows) {
        if (rowNeedsAttention(row, now)) {
            buckets.attention.push(row);
            continue;
        }
        const offset = calendarDayOffset(row.at, now, options.timeZone);
        if (offset !== undefined && offset <= 0) buckets.today.push(row);
        else if (offset === 1) buckets.yesterday.push(row);
        else buckets.earlier.push(row);
    }
    const groups: RowGroup[] = [];
    for (const definition of ROW_GROUPS) {
        const grouped = buckets[definition.id];
        if (!options.includeEmpty && grouped.length === 0) continue;
        groups.push({ ...definition, count: grouped.length, rows: grouped });
    }
    return groups;
}

export function groupAccessibleLabel(group: Pick<RowGroup, "label" | "count">): string {
    return `${group.label}, ${itemCount(group.count)}`;
}

export type RovingMove = "next" | "prev" | "first" | "last" | "home" | "end";
export type RovingOptions = { wrap?: boolean };

export function activeRovingIndex(current: number, count: number): number {
    if (!Number.isFinite(count) || count <= 0) return -1;
    const size = Math.floor(count);
    return Number.isInteger(current) && current >= 0 && current < size ? current : 0;
}

export function moveRovingIndex(current: number, count: number, move: RovingMove, options: RovingOptions = {}): number {
    if (!Number.isFinite(count) || count <= 0) return -1;
    const size = Math.floor(count);
    if (move === "first" || move === "home") return 0;
    if (move === "last" || move === "end") return size - 1;
    const valid = Number.isInteger(current) && current >= 0 && current < size;
    if (!valid) return move === "prev" ? size - 1 : 0;
    if (move === "next") {
        if (current + 1 < size) return current + 1;
        return options.wrap ? 0 : size - 1;
    }
    if (current - 1 >= 0) return current - 1;
    return options.wrap ? size - 1 : 0;
}

/** Exactly one item has tabIndex 0 in a roving tabindex list. */
export function rovingTabIndex(index: number, activeIndex: number): 0 | -1 {
    return Number.isInteger(index) && index >= 0 && index === activeIndex ? 0 : -1;
}

export function moveRovingSelection(
    ids: readonly string[],
    activeId: string | undefined,
    move: RovingMove,
    options: RovingOptions = {},
): string | undefined {
    if (ids.length === 0) return undefined;
    const index = activeId === undefined ? -1 : ids.indexOf(activeId);
    const next = moveRovingIndex(index, ids.length, move, options);
    return next >= 0 ? ids[next] : undefined;
}

export type KeyboardInput =
    | string
    | { key?: unknown; ctrlKey?: unknown; metaKey?: unknown; altKey?: unknown; shiftKey?: unknown };
export type KeyboardToggle = "read" | "saved" | "snooze" | "archive" | "followup";
export type KeyboardIntent =
    | { kind: "move"; move: RovingMove }
    | { kind: "open" }
    | { kind: "toggle"; target: KeyboardToggle };

function keyboardKey(input: KeyboardInput): string | undefined {
    if (typeof input === "string") return input;
    if (!input || typeof input !== "object") return undefined;
    if (input.ctrlKey === true || input.metaKey === true || input.altKey === true) return undefined;
    return typeof input.key === "string" ? input.key : undefined;
}

/** Maps arrows/J/K/Enter/U/S/H/A/R without assuming a DOM event type. */
export function keyboardIntent(input: KeyboardInput): KeyboardIntent | undefined {
    const raw = keyboardKey(input);
    if (!raw) return undefined;
    if (raw === "ArrowDown") return { kind: "move", move: "next" };
    if (raw === "ArrowUp") return { kind: "move", move: "prev" };
    if (raw === "Home") return { kind: "move", move: "first" };
    if (raw === "End") return { kind: "move", move: "last" };
    if (raw === "Enter") return { kind: "open" };
    if (raw.length !== 1) return undefined;
    switch (raw.toLowerCase()) {
        case "j":
            return { kind: "move", move: "next" };
        case "k":
            return { kind: "move", move: "prev" };
        case "u":
            return { kind: "toggle", target: "read" };
        case "s":
            return { kind: "toggle", target: "saved" };
        case "h":
            return { kind: "toggle", target: "snooze" };
        case "a":
            return { kind: "toggle", target: "archive" };
        case "r":
            return { kind: "toggle", target: "followup" };
        default:
            return undefined;
    }
}

export type KeyboardAction =
    | { kind: "move"; move: RovingMove }
    | { kind: "open" }
    | {
          kind: "action";
          op: ChangeOp;
          label: string;
          shortcut: ActionShortcut;
          metadata: ActionMetadata;
      };

/**
 * Resolves a keyboard intent against the selected row. Decisions and other
 * unavailable operations return undefined rather than silently doing nothing
 * or approving work.
 */
export function resolveKeyboardAction(input: KeyboardInput, row?: InboxRow): KeyboardAction | undefined {
    const intent = keyboardIntent(input);
    if (!intent) return undefined;
    if (intent.kind === "move") return intent;
    if (intent.kind === "open") return row ? intent : undefined;
    if (!row) return undefined;
    let op: ChangeOp | undefined;
    switch (intent.target) {
        case "read":
            op = row.unread ? "read" : "unread";
            break;
        case "saved":
            op = row.saved ? "unsave" : "save";
            break;
        case "snooze":
            op = row.snooze > 0 ? "unsnooze" : "snooze";
            break;
        case "archive":
            op = row.archived ? "restore" : "archive";
            break;
        case "followup":
            if (actionAllowed(row, "resolve")) op = "resolve";
            else if (actionAllowed(row, "reopen")) op = "reopen";
            break;
    }
    if (!op || !actionAllowed(row, op)) return undefined;
    const metadata = ACTION_METADATA[op];
    return { kind: "action", op, label: metadata.label, shortcut: metadata.shortcut, metadata };
}
