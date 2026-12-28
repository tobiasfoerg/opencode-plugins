import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import type { BulkInput, Filter, Query } from "./types.ts";
import { formatLocalTime, itemCount, sessionLabel } from "./format.ts";
import { connect, safePreview, unavailable } from "./gui-client.ts";
import {
    FILTERS,
    SNOOZE_DEFAULT_MINUTES,
    SNOOZE_MINUTES,
    actionAllowed,
    actionLabel,
    buildChange,
    buildPreferencesInput,
    buildSubscriptionInput,
    cursorForAnchor,
    filterEmpty,
    filterLabel,
    firstUnread,
    isFilter,
    kindLabel,
    nextUnread,
    rowAccessibleLabel,
    rowActions,
    rowBadges,
    rowMatchesFilter,
    rowNeedsAttention,
    rowWritable,
    validEdit,
    type ChangeInput,
    type ChangeOp,
    type InboxRow,
    type InboxSubscriptions,
    type InboxView,
    type PreferencesInput,
    type SubscriptionOp,
} from "./gui-rows.ts";
import { jumpToRow, navigationMessage } from "./gui-nav.ts";
import { listScroll } from "./gui-scroll.ts";

const panelId = "inbox";
const settingsId = "inbox";
const offline = "The server connection is offline. Reconnect and reload Inbox.";
const SIDEBAR_ATTENTION_LIMIT = 3;
const SIDEBAR_ROW = 28;
const SIDEBAR_GAP = 3;
const SIDEBAR_HEAD = 32 + 8 + SIDEBAR_ROW;
const SIDEBAR_BODY = SIDEBAR_ATTENTION_LIMIT * (SIDEBAR_ROW + SIDEBAR_GAP);
const SIDEBAR_LABEL_FONT = Object.freeze({ size: 13, weight: 440, lineHeight: 16, tracking: -0.04 });
const SIDEBAR_META_FONT = Object.freeze({ size: 11, weight: 440, lineHeight: 16 });
const primaryFilters = ["review", "unread", "saved", "all"] as const;
type PrimaryFilter = (typeof primaryFilters)[number];
const overflowFilters = ["actions", "snoozed", "archived"] as const;
const rowKeys = [
    "Home",
    "End",
    "ArrowDown",
    "ArrowUp",
    "j",
    "J",
    "k",
    "K",
    "u",
    "U",
    "s",
    "S",
    "h",
    "H",
    "a",
    "A",
    "r",
    "R",
    "m",
    "M",
];

type ActiveContext = {
    key: string;
    target: string;
    sessionID: string;
    directory: string;
    filter: Filter | undefined;
};
type SidebarContext = { key: string; target: string; sessionID: string; directory: string };
type RowGroupKey = "attention" | "today" | "yesterday" | "earlier";
type RowGroup = { key: RowGroupKey; label: string; rows: InboxRow[] };

function primaryFilter(filter: Filter): filter is PrimaryFilter {
    return (primaryFilters as readonly Filter[]).includes(filter);
}

function overflowFilter(filter: Filter): boolean {
    return (overflowFilters as readonly Filter[]).includes(filter);
}

function viewLabel(filter: Filter): string {
    if (filter === "review") return "Needs attention";
    return filterLabel(filter);
}

function previewOf(row: InboxRow): string | undefined {
    const value = (row as InboxRow & { preview?: unknown }).preview;
    return typeof value === "string" ? safePreview(value) : undefined;
}

function rowTitle(row: InboxRow): string {
    return previewOf(row) ?? kindLabel(row.kind);
}

function rowKindText(row: InboxRow): string {
    return row.action ? actionLabel(row.action) : kindLabel(row.kind);
}

function inverseOp(op: ChangeOp): ChangeOp | undefined {
    switch (op) {
        case "read":
            return "unread";
        case "unread":
            return "read";
        case "save":
            return "unsave";
        case "unsave":
            return "save";
        case "snooze":
            return "unsnooze";
        case "unsnooze":
            return "snooze";
        case "archive":
            return "restore";
        case "restore":
            return "archive";
        case "resolve":
            return "reopen";
        case "reopen":
            return "resolve";
        default:
            return undefined;
    }
}

function opShortcut(op: ChangeOp): string {
    switch (op) {
        case "read":
        case "unread":
            return "U";
        case "save":
        case "unsave":
            return "S";
        case "snooze":
        case "unsnooze":
            return "H";
        case "archive":
        case "restore":
            return "A";
        case "resolve":
        case "reopen":
            return "R";
        default:
            return "";
    }
}

function startOfLocalDay(ms: number): number {
    const date = new Date(ms);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

function localDayDistance(now: number, then: number): number {
    return Math.round((startOfLocalDay(now) - startOfLocalDay(then)) / 86_400_000);
}

function countForFilter(rows: readonly InboxRow[], filter: Filter, now: number): number {
    return rows.filter((row) => rowMatchesFilter(row, filter, now)).length;
}

function computeCounts(rows: readonly InboxRow[], now = Date.now()): Partial<Record<Filter, number>> {
    const result: Partial<Record<Filter, number>> = {};
    for (const option of FILTERS) result[option.value] = countForFilter(rows, option.value, now);
    return result;
}

function groupRows(rows: readonly InboxRow[], oldest: boolean, now = Date.now()): RowGroup[] {
    const attention: InboxRow[] = [];
    const today: InboxRow[] = [];
    const yesterday: InboxRow[] = [];
    const earlier: InboxRow[] = [];
    for (const item of rows) {
        if (rowNeedsAttention(item, now)) {
            attention.push(item);
            continue;
        }
        const days = localDayDistance(now, item.at);
        if (days <= 0) today.push(item);
        else if (days === 1) yesterday.push(item);
        else earlier.push(item);
    }
    const groups: RowGroup[] = [];
    if (today.length) groups.push({ key: "today", label: "Today", rows: today });
    if (yesterday.length) groups.push({ key: "yesterday", label: "Yesterday", rows: yesterday });
    if (earlier.length) groups.push({ key: "earlier", label: "Earlier", rows: earlier });
    if (oldest) groups.reverse();
    if (attention.length) groups.unshift({ key: "attention", label: "Needs attention", rows: attention });
    for (const group of groups) {
        group.rows.sort((a, b) => {
            if (group.key === "attention" && !!a.action !== !!b.action) return a.action ? -1 : 1;
            return oldest ? a.at - b.at : b.at - a.at;
        });
    }
    return groups;
}

export default plugin.defineWindow((ctx) => {
    const {
        App,
        Store,
        Server,
        Servers,
        Sessions,
        Layout,
        Toast,
        Dialog,
        Timeline,
        Tabs,
        Menu,
        I18n,
        current,
        list,
        change,
        bulk,
        undoBulk,
        preferences,
        subscription,
    } = connect(ctx);
    const changed = ctx.CreateSignal();
    const scrolled = ctx.CreateSignal();
    const scroll = listScroll(
        () => scrolled.Fire(),
        (id) => Layout.Focus(`open-${id}`),
    );

    let active: ActiveContext | undefined;
    let view: InboxView | undefined;
    let catalog: InboxRow[] = [];
    let counts: Partial<Record<Filter, number>> = {};
    let filter: Filter | undefined;
    let loading = false;
    let writing = false;
    let deferredRefresh = false;
    let error = "";
    let notice = "";
    let noticeIsError = false;
    let request = 0;
    let cursorId = "";
    let selectedId = "";
    let oldest = false;
    let anchor: string | null = null;
    let sidebar: SidebarContext | undefined;
    let sidebarUnread = 0;
    let sidebarFailed = false;
    let sidebarGeneration = 0;
    let sidebarAttention: InboxRow[] = [];
    let sidebarAttentionCount = 0;
    let sidebarView: InboxView | undefined;
    let sidebarAttentionExpanded = true;
    let sidebarNames: Record<string, string> | undefined;
    let sidebarRequest = 0;
    let allSnapshot: { key: string; result: InboxView } | undefined;
    let allInFlight: { key: string; promise: Promise<InboxView> } | undefined;
    let gapExpanded = false;
    let pendingJump:
        | { source: string; target: string; directory: string; until: number; check: () => void }
        | undefined;

    // The only shared UI state. Read synchronously before the first render so
    // restoring a folded section never shifts the actions below it.
    let disclosure: StoreValue<boolean> | undefined;
    function setExpanded(expanded: boolean) {
        if (expanded === sidebarAttentionExpanded) return;
        sidebarAttentionExpanded = expanded;
        sidebarGeneration++;
        pendingJump = undefined;
        changed.Fire();
    }
    try {
        disclosure = Store?.Value("sidebarAttentionExpanded", true);
        sidebarAttentionExpanded = disclosure?.Get() !== false;
        disclosure?.Changed.Connect((value) => {
            if (typeof value === "boolean") setExpanded(value);
        });
    } catch {
        disclosure = undefined;
    }

    function clearListCache() {
        allSnapshot = undefined;
        allInFlight = undefined;
    }

    function hideSidebarDetails(failed = false) {
        sidebarRequest++;
        clearListCache();
        sidebarFailed = failed;
        sidebarUnread = 0;
        sidebarAttention = [];
        sidebarNames = undefined;
        sidebarAttentionCount = 0;
        sidebarView = undefined;
    }

    function fetchAll(context: SidebarContext): Promise<InboxView> {
        if (allSnapshot?.key === context.key) return Promise.resolve(allSnapshot.result);
        if (allInFlight?.key === context.key) return allInFlight.promise;
        const promise = list({ sessionID: context.sessionID, filter: "all" }, context.target, context.directory).then(
            (result) => {
                if (allInFlight?.promise !== promise) return result;
                allInFlight = undefined;
                if (result.enabled && result.unavailable !== true) allSnapshot = { key: context.key, result };
                return result;
            },
            (error) => {
                if (allInFlight?.promise === promise) allInFlight = undefined;
                throw error;
            },
        );
        allInFlight = { key: context.key, promise };
        return promise;
    }

    function applySidebarView(context: SidebarContext, result: InboxView): boolean {
        if (!sidebar || sidebar.key !== context.key) return false;
        if (result.unavailable === true) {
            hideSidebarDetails(true);
            return true;
        }
        sidebarRequest++;
        sidebarFailed = false;
        sidebarView = result;
        if (!result.enabled) {
            sidebarUnread = 0;
            sidebarAttention = [];
            sidebarAttentionCount = 0;
            sidebarNames = undefined;
            return true;
        }
        const now = Date.now();
        const attention = groupRows(
            result.rows.filter((row) => rowNeedsAttention(row, now)),
            false,
            now,
        ).flatMap((group) => group.rows);
        sidebarUnread = result.rows.filter((row) => rowMatchesFilter(row, "unread", now)).length;
        sidebarAttention = attention.slice(0, SIDEBAR_ATTENTION_LIMIT);
        sidebarAttentionCount = attention.length;
        sidebarNames = result.names;
        return true;
    }

    function localTime(ms: number): string {
        if (I18n && typeof I18n.Date === "function") {
            try {
                const value = I18n.Date(ms, "monthDayYearTime");
                if (typeof value === "string" && value) return value;
            } catch {
                // Fall back to the window runtime's own localized formatter.
            }
        }
        return formatLocalTime(ms);
    }

    function relative(value: number, unit: "second" | "minute" | "hour" | "day" | "week" | "month" | "year"): string {
        if (I18n && typeof I18n.RelativeTime === "function") {
            try {
                const text = I18n.RelativeTime(value, unit);
                if (typeof text === "string" && text) return text;
            } catch {
                // Fall back to Intl below.
            }
        }
        try {
            const tag = I18n && typeof I18n.Locale === "function" ? I18n.Locale()?.tag : undefined;
            return new Intl.RelativeTimeFormat(tag, { numeric: "auto", style: "short" }).format(value, unit);
        } catch {
            return value === 0
                ? "now"
                : `${Math.abs(value)} ${unit}${Math.abs(value) === 1 ? "" : "s"} ${value < 0 ? "ago" : "from now"}`;
        }
    }

    function relativeDay(days: number): string | undefined {
        if (I18n && typeof I18n.RelativeDay === "function") {
            try {
                const text = I18n.RelativeDay(days);
                if (typeof text === "string" && text) return text;
            } catch {
                // Fall through to RelativeTime.
            }
        }
        return undefined;
    }

    function shortDate(ms: number): string {
        if (I18n && typeof I18n.Date === "function") {
            try {
                const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();
                const value = I18n.Date(ms, sameYear ? "monthDay" : "monthDayYear");
                if (typeof value === "string" && value) return value;
            } catch {
                // Fall back to local formatter.
            }
        }
        return formatLocalTime(ms);
    }

    function relativeTime(ms: number, compact = false): string {
        if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
        const now = Date.now();
        if (ms > now + 60_000) {
            const ahead = ms - now;
            if (ahead < 3_600_000) return relative(Math.max(1, Math.ceil(ahead / 60_000)), "minute");
            if (ahead < 86_400_000) return relative(Math.max(1, Math.ceil(ahead / 3_600_000)), "hour");
            return relative(Math.max(1, Math.ceil(ahead / 86_400_000)), "day");
        }
        const diff = Math.max(0, now - ms);
        if (diff < 60_000) return compact ? "Now" : relative(0, "second");
        if (diff < 3_600_000) {
            const minutes = Math.floor(diff / 60_000);
            return compact ? `${minutes}m` : relative(-minutes, "minute");
        }
        const days = localDayDistance(now, ms);
        if (days <= 0) {
            const hours = Math.floor(diff / 3_600_000);
            return compact ? `${hours}h` : relative(-hours, "hour");
        }
        if (compact && days < 7) return `${days}d`;
        if (days === 1) return relativeDay(-1) ?? relative(-1, "day");
        if (days < 7) return relative(-days, "day");
        return shortDate(ms);
    }

    function conversation(id: string, fallback = "another conversation"): string {
        return sessionLabel(view?.names, id, active?.sessionID ?? "", fallback);
    }

    function dropCached() {
        request++;
        view = undefined;
        catalog = [];
        counts = {};
        loading = false;
        writing = false;
        deferredRefresh = false;
        notice = "";
        noticeIsError = false;
    }

    function validRows(): InboxRow[] {
        if (!view || !view.enabled || view.unavailable === true) return [];
        return view.rows;
    }

    function load(preserveNotice = false, done?: (loaded: InboxView | undefined) => void) {
        if (!active) return;
        if (pendingJump && pendingJump.source !== active.sessionID) pendingJump = undefined;
        const context = active;
        if (current() !== context.target) {
            clearListCache();
            dropCached();
            error = "";
            changed.Fire();
            return;
        }
        const kept = preserveNotice ? { notice, noticeIsError } : undefined;
        const token = ++request;
        deferredRefresh = false;
        view = undefined;
        catalog = [];
        counts = {};
        loading = true;
        error = "";
        notice = kept?.notice ?? "";
        noticeIsError = kept?.noticeIsError ?? false;
        changed.Fire();
        const query: Query = { sessionID: context.sessionID };
        if (context.filter !== undefined) query.filter = context.filter;
        const selectedFilter = context.filter ?? "review";
        const fetchCounts = selectedFilter !== "all";
        task.spawn(async () => {
            const stale = () =>
                deferredRefresh || token !== request || active !== context || current() !== context.target;
            try {
                const result =
                    context.filter === "all"
                        ? await fetchAll(context)
                        : await list(query, context.target, context.directory);
                if (stale()) return;
                view = result;
                loading = false;
                if (!result.rows.some((row) => row.id === selectedId)) selectedId = "";
                if (!result.rows.some((row) => row.id === cursorId)) cursorId = "";
                if (result.enabled && result.unavailable !== true) {
                    if (!fetchCounts) {
                        catalog = result.rows.slice();
                        counts = computeCounts(catalog);
                        applySidebarView(context, { ...result, rows: catalog });
                    } else {
                        counts = { [selectedFilter]: result.rows.length };
                        changed.Fire();
                        try {
                            const countResult = await fetchAll(context);
                            if (stale()) return;
                            if (countResult.enabled && countResult.unavailable !== true) {
                                catalog = countResult.rows.slice();
                                counts = computeCounts(catalog);
                                applySidebarView(context, { ...countResult, rows: catalog });
                            } else {
                                applySidebarView(context, countResult);
                            }
                        } catch {
                            if (!stale() && sidebar?.key === context.key) hideSidebarDetails(true);
                        }
                    }
                } else {
                    applySidebarView(context, result);
                }
                if (stale()) return;
                changed.Fire();
                done?.(view);
            } catch (e) {
                if (stale()) return;
                if (sidebar?.key === context.key) hideSidebarDetails(true);
                view = undefined;
                catalog = [];
                counts = {};
                error = e instanceof Error ? e.message : unavailable;
                loading = false;
                changed.Fire();
                done?.(undefined);
            }
        });
    }

    function sync(target: string, sessionID: string, directory: string) {
        const key = `${target}\u0000${sessionID}\u0000${directory}`;
        if (active && active.key === key) return;
        dropCached();
        if (sidebar?.key !== key) clearListCache();
        error = "";
        cursorId = "";
        selectedId = "";
        gapExpanded = false;
        scroll.reset();
        try {
            anchor = Timeline?.ActiveMessage?.() ?? null;
        } catch {
            anchor = null;
        }
        active = { key, target, sessionID, directory, filter };
        if (target === current()) load();
        else changed.Fire();
    }

    function invalidate(reload: boolean) {
        if (!active) return;
        clearListCache();
        dropCached();
        error = "";
        if (reload && current() === active.target) load();
        else changed.Fire();
    }

    function refreshSidebar(context: SidebarContext) {
        // While the panel is active for this exact context, its reload fetches
        // the authoritative all-rows view and publishes both surfaces together.
        if (active?.key === context.key && (loading || writing)) return;
        const token = ++sidebarRequest;
        task.spawn(async () => {
            try {
                const result = await fetchAll(context);
                if (token !== sidebarRequest || sidebar?.key !== context.key) return;
                if (applySidebarView(context, result)) changed.Fire();
            } catch {
                if (token !== sidebarRequest || sidebar?.key !== context.key) return;
                hideSidebarDetails(true);
                changed.Fire();
            }
        });
    }

    function refreshRoutedSidebar(context: ActiveContext) {
        if (sidebar && sidebar.target === context.target && sidebar.key !== context.key) refreshSidebar(sidebar);
    }

    // 2.6.7 passes raw ServerKey strings to App.Route and sidebar slots.
    // Sessions, Servers, RPC and Server.OnEvent use the plugin-facing key.
    function hostScope(scope: SidebarSlotProps, target: string, directory: string) {
        return (
            !!target &&
            !!directory &&
            scope.directory === directory &&
            (scope.server === target || (target === "local" && scope.server === "sidecar"))
        );
    }

    function confirmedRoute(props?: SidebarSlotProps) {
        const session = Sessions.Routed();
        const route = App?.Route?.();
        if (!session?.id || !session.serverId || !session.directory || session.serverId !== current()) return;
        if (route?.kind !== "session" || route.sessionId !== session.id) return;
        if (!hostScope(route, session.serverId, session.directory)) return;
        if (props && !hostScope(props, session.serverId, session.directory)) return;
        return session;
    }

    function stillRouted(context: SidebarContext) {
        const route = confirmedRoute();
        return (
            sidebar === context &&
            route?.id === context.sessionID &&
            route.serverId === context.target &&
            (route.directory ?? "") === context.directory
        );
    }

    function syncSidebar(target: string, sessionID: string, directory: string) {
        const key = sessionID ? `${target}\u0000${sessionID}\u0000${directory}` : "";
        if ((sidebar?.key ?? "") === key) return;
        sidebarGeneration++;
        sidebarRequest++;
        if (active?.key !== key) clearListCache();
        sidebarFailed = false;
        sidebarUnread = 0;
        sidebarAttention = [];
        sidebarAttentionCount = 0;
        sidebarNames = undefined;
        sidebarView = undefined;
        sidebar = key ? { key, target, sessionID, directory } : undefined;
        if (!sidebar) return;
        if (allSnapshot?.key === key) applySidebarView(sidebar, allSnapshot.result);
        else if (active?.key === key && (error || view?.unavailable)) sidebarFailed = true;
        else if (active?.key === key && view?.enabled === false) applySidebarView(sidebar, view);
        else refreshSidebar(sidebar);
    }

    function resetSidebar() {
        if (!sidebar && sidebarUnread === 0 && sidebarAttention.length === 0) return;
        syncSidebar("", "", "");
        changed.Fire();
    }

    function clearActive() {
        request++;
        active = undefined;
        view = undefined;
        catalog = [];
        counts = {};
        loading = false;
        clearListCache();
        error = "";
        notice = "";
        noticeIsError = false;
        cursorId = "";
        selectedId = "";
        writing = false;
        deferredRefresh = false;
        changed.Fire();
    }

    try {
        anchor = Timeline?.ActiveMessage?.() ?? null;
    } catch {
        anchor = null;
    }
    Timeline?.ActiveMessageChanged?.Connect((messageId) => {
        anchor = messageId ?? null;
        pendingJump?.check();
        if (active && view && view.enabled && view.unavailable !== true) {
            const matched = view.rows.find((row) => row.source === active!.sessionID && row.message === anchor);
            if (matched) cursorId = matched.id;
        }
        changed.Fire();
    });
    Timeline?.Changed?.Connect(() => changed.Fire());

    Server.OnEvent<unknown>("rpc.inbox.", { server: "*" }).Connect((event) => {
        if (!event || event.type !== "rpc.inbox.changed") return;
        const sender = event.serverId;
        if (!sender || (event.server !== undefined && event.server !== sender)) return;
        if (pendingJump?.target === sender) pendingJump = undefined;
        if (sidebar && sender === sidebar.target) {
            // A change can be a revocation or a preview opt-out.
            hideSidebarDetails();
            changed.Fire();
        }
        if (active && sender === active.target) {
            // A mutation's own changed event can arrive before its RPC reply.
            // Keep that reply eligible to show Undo; its completion reloads.
            clearListCache();
            if (writing) {
                deferredRefresh = true;
                view = undefined;
                catalog = [];
                counts = {};
                changed.Fire();
            } else invalidate(current() === active.target);
        }
        if (sidebar && sender === sidebar.target) {
            refreshSidebar(sidebar);
        }
    });

    (Server as unknown as { Connected?: Signal<[boolean]> }).Connected?.Connect((up) => {
        if (!up) {
            pendingJump = undefined;
            hideSidebarDetails(true);
            changed.Fire();
            if (!active) return;
            dropCached();
            error = offline;
            changed.Fire();
            return;
        }
        if (active && !view && !loading && !writing) load();
        if (sidebar) refreshSidebar(sidebar);
    });

    App?.RouteChanged?.Connect((route) => {
        if (
            pendingJump &&
            (route.kind !== "session" ||
                route.sessionId !== pendingJump.source ||
                !hostScope(route, pendingJump.target, pendingJump.directory))
        )
            pendingJump = undefined;
        if (
            sidebar &&
            (route.kind !== "session" ||
                route.sessionId !== sidebar.sessionID ||
                !hostScope(route, sidebar.target, sidebar.directory))
        )
            resetSidebar();
    });

    Sessions.RoutedChanged?.Connect((session) => {
        if (pendingJump) {
            if (
                !session ||
                session.id !== pendingJump.source ||
                session.serverId !== pendingJump.target ||
                (session.directory ?? "") !== pendingJump.directory
            )
                pendingJump = undefined;
            else pendingJump.check();
        }
        if (
            session &&
            sidebar &&
            sidebar.sessionID === session.id &&
            sidebar.target === session.serverId &&
            sidebar.directory === (session.directory ?? "") &&
            (!active || active.key === sidebar.key)
        )
            return;
        resetSidebar();
        if (!active) return;
        if (
            session &&
            session.id === active.sessionID &&
            session.serverId === active.target &&
            (session.directory ?? "") === active.directory
        )
            return;
        anchor = null;
        clearActive();
    });

    Servers.Changed?.Connect(() => {
        const target = current();
        if (pendingJump?.target !== target) pendingJump = undefined;
        if (sidebar && sidebar.target !== target) resetSidebar();
        if (!active || target === active.target) return;
        clearActive();
    });

    function setFilter(next: Filter) {
        if (next === filter || writing) return;
        pendingJump = undefined;
        filter = next;
        scroll.reset();
        selectedId = "";
        cursorId = "";
        if (!active) {
            changed.Fire();
            return;
        }
        active = { ...active, filter };
        dropCached();
        error = "";
        load();
    }

    function orderedRows(): InboxRow[] {
        return groupRows(validRows(), oldest).flatMap((group) => group.rows);
    }

    function selectedRow(): InboxRow | undefined {
        const rows = orderedRows();
        return rows.find((row) => row.id === selectedId) ?? rows.find((row) => row.id === cursorId) ?? rows[0];
    }

    function selectRow(id: string, focus = false) {
        pendingJump = undefined;
        selectedId = id;
        cursorId = id;
        scroll.reveal(id, focus);
        if (focus) {
            try {
                const layout = Layout as unknown as { Focus?: (key: string) => void } | undefined;
                if (layout && typeof layout.Focus === "function") layout.Focus(`open-${id}`);
            } catch {
                // Selection still moves even when focus transfer is unavailable.
            }
        }
        changed.Fire();
    }

    function moveFrom(rowId: string, delta: number) {
        const rows = orderedRows();
        if (!rows.length) return;
        const currentIndex = rows.findIndex((row) => row.id === rowId);
        const base =
            currentIndex >= 0
                ? currentIndex
                : selectedRow()
                  ? rows.findIndex((row) => row.id === selectedRow()!.id)
                  : -1;
        let next = base + delta;
        if (next < 0) next = 0;
        if (next >= rows.length) next = rows.length - 1;
        if (next === base) {
            selectRow(rows[next].id, true);
            return;
        }
        selectRow(rows[next].id, true);
    }

    function navigate(row: InboxRow) {
        if (!active || !validRows().includes(row)) return;
        pendingJump = undefined;
        if (current() !== active.target) {
            notice = "The active server changed. Reload Inbox before opening a source.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        cursorId = row.id;
        selectedId = row.id;
        scroll.reveal(row.id);
        const outcome = jumpToRow(row, { target: active.target, timeline: Timeline, tabs: Tabs });
        const message = navigationMessage(outcome, (source) =>
            sessionLabel(view?.names, source, active?.sessionID ?? "", "the source conversation"),
        );
        notice = message.text;
        noticeIsError = message.error;
        if (outcome.kind === "failed") Toast.Error(message.text);
        else if (outcome.kind === "session" && outcome.exactUnavailable) Toast.Info(message.text);
        changed.Fire();
        return outcome;
    }

    // The host can accept a jump and later abandon it while paging. Wait for
    // the exact routed anchor. A session fallback cannot prove a message jump.
    function afterOpen(context: SidebarContext, row: InboxRow, outcome: ReturnType<typeof jumpToRow>, run: () => void) {
        if (outcome.kind === "failed" || (outcome.kind === "session" && outcome.exactUnavailable)) return;
        const { target, directory, sessionID } = context;
        const { source, message, turnAnchor } = row;
        const input = buildChange(sessionID, row, "read");
        if (!input || writing) return;
        const until = Date.now() + 8000;
        const check = () => {
            if (pendingJump?.check !== check) return;
            try {
                if (Date.now() > until || current() !== target || writing) {
                    pendingJump = undefined;
                    return;
                }
                const route = confirmedRoute();
                if (route?.id !== source || route.serverId !== target || (route.directory ?? "") !== directory) return;
                const shown = message ? Timeline?.ActiveMessage() : undefined;
                if (message && shown !== message && !(turnAnchor && shown === turnAnchor)) return;
                pendingJump = undefined;
                if (source === sessionID) {
                    run();
                    return;
                }
                // Opening a linked highlight can legitimately replace its
                // coordinator view. Only the expected route may complete it.
                task.spawn(async () => {
                    const destination = confirmedRoute();
                    if (
                        destination?.serverId !== target ||
                        destination.id !== source ||
                        (destination.directory ?? "") !== directory
                    )
                        return;
                    try {
                        const applied = await change(input, target, directory);
                        if (!applied && current() === target) Toast.Info("This Inbox item could not be marked read.");
                    } catch {
                        if (current() === target) Toast.Error(unavailable);
                    }
                    clearListCache();
                });
            } catch {
                pendingJump = undefined;
            }
        };
        pendingJump = { source, target, directory, until, check };
        check();
    }

    function goFirst() {
        const row = firstUnread(orderedRows());
        if (!row) {
            notice = "No unread items in this view.";
            noticeIsError = false;
            changed.Fire();
            return;
        }
        navigate(row);
    }

    function goNext() {
        const rows = orderedRows();
        const cursor = rows.some((row) => row.id === cursorId)
            ? cursorId
            : cursorForAnchor(rows, anchor, active?.sessionID || "");
        const row = nextUnread(rows, cursor);
        if (!row) {
            notice = "No unread items in this view.";
            noticeIsError = false;
            changed.Fire();
            return;
        }
        navigate(row);
    }

    function offerUndo(context: SidebarContext, row: InboxRow, op: ChangeOp) {
        const inverse = inverseOp(op);
        if (!inverse || !validEdit(row.edit)) return;
        const { id, revision, edit } = row;
        const undo: ChangeInput = { sessionID: context.sessionID, id, revision, edit: edit + 1, op: inverse };
        if (!validEdit(undo.edit)) return;
        if (inverse === "snooze") undo.until = row.snooze;
        if (!Toast || typeof Toast.Show !== "function") return;
        Toast.Show({
            title: "Inbox updated",
            variant: "success",
            actions: [
                {
                    label: "Undo",
                    run: () => {
                        if (!active && context === sidebar && inverse === "unread") {
                            if (
                                !sidebarView &&
                                !sidebarFailed &&
                                allInFlight?.key === context.key &&
                                stillRouted(context) &&
                                !writing
                            ) {
                                hideSidebarDetails();
                                sendSidebarReceipt(context, undo);
                                return;
                            }
                            const now = sidebarView?.rows.find((item) => item.id === id);
                            if (
                                !now ||
                                now.revision !== revision ||
                                now.edit !== undo.edit ||
                                !rowWritable(sidebarView, now)
                            ) {
                                Toast.Info("Undo is no longer available for this item.");
                                return;
                            }
                            sidebarReceipt(now, context, "unread");
                            return;
                        }
                        if (!active || active.key !== context.key || current() !== context.target) {
                            notice = "The active view changed. Undo is no longer available.";
                            noticeIsError = true;
                            changed.Fire();
                            return;
                        }
                        const currentView = view;
                        if (writing) return;
                        if (
                            currentView
                                ? !currentView.enabled || currentView.unavailable || !currentView.writable
                                : !loading
                        ) {
                            notice = "This Inbox view is read-only. Undo is unavailable.";
                            noticeIsError = true;
                            changed.Fire();
                            return;
                        }
                        const now =
                            currentView?.rows.find((item) => item.id === id) ?? catalog.find((item) => item.id === id);
                        // The filtered response can omit a just-edited row while
                        // its full catalog is still loading. Never ignore a known
                        // conflict, or restart a snooze that has already expired.
                        const pending = loading || allInFlight?.key === context.key;
                        if (
                            (now
                                ? now.revision !== revision || now.edit !== undo.edit || !actionAllowed(now, inverse)
                                : !pending) ||
                            (inverse === "snooze" && (!undo.until || undo.until <= Date.now()))
                        ) {
                            notice = "Undo is no longer available for this item.";
                            noticeIsError = false;
                            changed.Fire();
                            return;
                        }
                        // Supersede both reads. The server rechecks the exact
                        // revision and post-edit counter under lock.
                        request++;
                        loading = false;
                        sendChange(active, undo, now);
                    },
                },
            ],
        });
    }

    function mutate(row: InboxRow, op: ChangeOp) {
        if (!active || writing) return;
        const context = active;
        if (current() !== context.target) {
            notice = "The active server changed. Reload Inbox before changing an item.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const currentView = view;
        if (!currentView || !currentView.enabled || currentView.unavailable === true || currentView.writable !== true) {
            notice = "This Inbox view is read-only. Personal changes are unavailable.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const currentRow =
            currentView.rows.find((item) => item.id === row.id) ?? catalog.find((item) => item.id === row.id);
        if (!currentRow || currentRow.revision !== row.revision || currentRow.edit !== row.edit) {
            notice = "This item changed since it was shown. Reloaded the latest state.";
            noticeIsError = false;
            refreshRoutedSidebar(context);
            load(true);
            return;
        }
        if (!validEdit(currentRow.edit) || !actionAllowed(currentRow, op)) {
            notice = "That change is not available for this item.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const input = buildChange(
            context.sessionID,
            currentRow,
            op,
            Date.now(),
            currentView.preferences?.snoozeMinutes ?? SNOOZE_DEFAULT_MINUTES,
        );
        if (!input) {
            notice = "That change is not available for this item.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        sendChange(context, input, currentRow);
    }

    function sendChange(context: ActiveContext, input: ChangeInput, currentRow?: InboxRow) {
        const ticket = request;
        clearListCache();
        writing = true;
        notice = "Saving Inbox change…";
        noticeIsError = false;
        changed.Fire();
        task.spawn(async () => {
            if (context !== active || current() !== context.target || request !== ticket || deferredRefresh) {
                if (context === active && request === ticket) {
                    writing = false;
                    load();
                }
                return;
            }
            try {
                const applied = await change(input, context.target, context.directory);
                if (context !== active || current() !== context.target || request !== ticket) return;
                writing = false;
                notice = applied
                    ? "Inbox updated."
                    : "The change was not applied because Inbox changed or the item is no longer editable. Reloaded the latest state.";
                noticeIsError = !applied;
                if (applied && currentRow) offerUndo(context, currentRow, input.op);
                deferredRefresh = false;
                clearListCache();
                refreshRoutedSidebar(context);
                load(true);
            } catch (e) {
                if (context !== active || current() !== context.target || request !== ticket) return;
                writing = false;
                notice = e instanceof Error ? e.message : unavailable;
                noticeIsError = true;
                clearListCache();
                refreshRoutedSidebar(context);
                if (deferredRefresh || !view) load(true);
                else changed.Fire();
            }
        });
    }

    function quickAction(row: InboxRow, op: ChangeOp) {
        selectRow(row.id, false);
        mutate(row, op);
    }

    function offerBulkUndo(scope: SidebarContext, batch: BulkInput) {
        const items = batch.items.map(({ id, revision, edit }) => ({ id, revision, edit: edit + 1 }));
        const count = itemCount(items.length);
        Toast.Show({
            title: `Marked ${count} as ${batch.op}`,
            variant: "success",
            actions: [
                {
                    label: "Undo",
                    run: () => {
                        const context = active;
                        if (
                            !context ||
                            context.key !== scope.key ||
                            current() !== scope.target ||
                            writing ||
                            (!loading && (!view?.writable || !view.enabled || view.unavailable))
                        ) {
                            Toast.Info("Undo is unavailable in this view.");
                            return;
                        }
                        // The success toast can be clicked while its post-write
                        // refresh is still pending. Supersede that read; the server
                        // rechecks the original receipt and every edit under lock.
                        const ticket = ++request;
                        loading = false;
                        const currentScope = () =>
                            active === context && current() === context.target && request === ticket;
                        writing = true;
                        changed.Fire();
                        task.spawn(async () => {
                            if (!currentScope()) return;
                            try {
                                const applied = await undoBulk({ ...batch, items }, context.target, context.directory);
                                if (!currentScope()) return;
                                notice = applied
                                    ? `Undid the change to ${count}.`
                                    : "Undo expired or an item changed. Nothing undone.";
                                noticeIsError = !applied;
                            } catch {
                                if (!currentScope()) return;
                                notice = "Could not confirm Undo. Check the refreshed list.";
                                noticeIsError = true;
                            }
                            writing = false;
                            selectedId = cursorId = "";
                            anchor = null;
                            scroll.reset();
                            hideSidebarDetails();
                            refreshRoutedSidebar(context);
                            load(true);
                        });
                    },
                },
            ],
        });
    }

    function markAll(displayed: InboxView, filter: Filter, op: BulkInput["op"]) {
        const context = active;
        if (
            !context ||
            view !== displayed ||
            !displayed.enabled ||
            displayed.unavailable ||
            !displayed.writable ||
            writing ||
            loading ||
            current() !== context.target ||
            !Dialog
        )
            return;
        const items: BulkInput["items"] = [];
        for (const row of displayed.rows) {
            if (row.unread !== (op === "read") || row.edit === undefined) continue;
            if (!validEdit(row.edit) || !rowWritable(displayed, row)) return;
            items.push({ id: row.id, revision: row.revision, edit: row.edit });
        }
        if (!items.length) return;
        const ticket = request;
        const currentScope = () => context === active && request === ticket && current() === context.target;
        const count = itemCount(items.length);
        writing = true;
        changed.Fire();
        task.spawn(async () => {
            try {
                const confirmed = await Dialog.ConfirmAsync({
                    title: `Mark ${count} as ${op}?`,
                    body: `This changes every editable ${op === "read" ? "unread" : "read"} item in “${viewLabel(filter)}” for this conversation, including items offscreen. Read-only items stay unchanged. Decisions stay open. Saved items stay saved.`,
                    confirmLabel: `Mark ${count} as ${op}`,
                });
                if (!currentScope()) return;
                if (!confirmed) {
                    writing = false;
                    if (deferredRefresh) load();
                    else changed.Fire();
                    return;
                }
                const batch = { sessionID: context.sessionID, filter, op, items };
                const applied =
                    view === displayed && !deferredRefresh && (await bulk(batch, context.target, context.directory));
                if (!currentScope()) return;
                notice = applied
                    ? `Marked ${count} as ${op}.`
                    : "Inbox changed. Nothing applied. Review the refreshed list and try again.";
                noticeIsError = !applied;
                if (applied) offerBulkUndo(context, batch);
                selectedId = cursorId = "";
                anchor = null;
                scroll.reset();
            } catch {
                if (!currentScope()) return;
                notice = "Could not confirm the change. Check the refreshed list before retrying.";
                noticeIsError = true;
            }
            writing = false;
            hideSidebarDetails();
            refreshRoutedSidebar(context);
            load(true);
        });
    }

    function quickOp(row: InboxRow, key: string): ChangeOp | undefined {
        switch (key) {
            case "u":
                return row.unread ? "read" : "unread";
            case "s":
                return row.saved ? "unsave" : "save";
            case "h":
                return row.snooze > 0 ? "unsnooze" : "snooze";
            case "a":
                return row.archived ? "restore" : "archive";
            case "r":
                if (actionAllowed(row, "resolve")) return "resolve";
                if (actionAllowed(row, "reopen")) return "reopen";
                return undefined;
            default:
                return undefined;
        }
    }

    async function openRowMenu(row: InboxRow, x?: number, y?: number): Promise<void> {
        if (!active || writing || !validRows().includes(row)) return;
        const context = active;
        const currentView = view;
        if (!currentView || !currentView.enabled || currentView.unavailable === true || currentView.writable !== true)
            return;
        if (!rowWritable(currentView, row)) return;
        selectRow(row.id, false);
        const actions = rowActions(row);
        if (!actions.length) return;
        if (!Menu || typeof Menu.OpenAsync !== "function") {
            notice = "The item actions menu is unavailable in this version of OpenCode.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const sourceLabel = conversation(row.source);
        const title = rowTitle(row);
        const items: MenuEntry[] = actions.map((action) => ({
            id: action.op,
            title: action.label,
            shortcut: opShortcut(action.op),
            enabled: !writing,
        }));
        const spec: MenuOpenSpec = {
            items,
            label: `Actions for ${title} in ${sourceLabel}`,
            align: "end",
            side: "bottom",
        };
        if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
            spec.x = x;
            spec.y = y;
        } else {
            spec.anchorKey = `menu-${row.id}`;
        }
        let picked: string | null | undefined;
        try {
            picked = await Menu.OpenAsync(spec);
        } catch {
            notice = "Could not open the item actions menu.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        if (!picked) return;
        const chosen = actions.find((action) => action.op === picked);
        if (!chosen) return;
        if (context !== active || current() !== context.target) return;
        const nowView = view;
        if (!nowView || !nowView.enabled || nowView.unavailable === true || nowView.writable !== true) return;
        mutate(row, chosen.op);
    }

    async function openViewsMenu(): Promise<void> {
        if (!Menu || typeof Menu.OpenAsync !== "function") {
            notice = "The view menu is unavailable in this version of OpenCode.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const selected = active?.filter ?? view?.preferences?.defaultFilter ?? "review";
        const detail = (value: Filter): string | undefined => {
            const count = counts[value];
            return count && count > 0 ? String(count) : undefined;
        };
        const items: MenuEntry[] = overflowFilters.map((value) => {
            const entry: MenuEntry = {
                id: value,
                title: viewLabel(value),
                checked: selected === value,
            };
            const text = detail(value);
            if (text) entry.detail = text;
            return entry;
        });
        let picked: string | null | undefined;
        try {
            picked = await Menu.OpenAsync({
                anchorKey: "views-more",
                items,
                label: "More Inbox views",
                align: "end",
                side: "bottom",
            });
        } catch {
            notice = "Could not open the views menu.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        if (typeof picked !== "string" || !isFilter(picked)) return;
        if (overflowFilter(picked)) setFilter(picked);
    }

    function mutatePreferences(
        key: PreferencesInput["key"],
        value: string | number | boolean | undefined,
        displayedRevision: string,
    ) {
        if (!active || writing) return;
        const context = active;
        if (current() !== context.target) {
            notice = "The active server changed. Reload Inbox before changing preferences.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const currentView = view;
        if (
            !currentView ||
            currentView.unavailable === true ||
            currentView.writable !== true ||
            !currentView.preferences
        ) {
            notice =
                "Inbox preferences are read-only. Saving them requires a writable trusted single-owner connection.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        if (currentView.preferences.revision !== displayedRevision) {
            notice = "Inbox preferences changed since they were shown. Reloaded the latest state.";
            noticeIsError = false;
            load(true);
            return;
        }
        const input = buildPreferencesInput(context.sessionID, currentView.preferences.revision, key, value);
        if (!input) {
            notice = "That Inbox preference value is not available.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const ticket = request;
        clearListCache();
        writing = true;
        notice = "Saving Inbox preference…";
        noticeIsError = false;
        changed.Fire();
        task.spawn(async () => {
            try {
                const applied = await preferences(input, context.target, context.directory);
                if (context !== active || current() !== context.target || request !== ticket) return;
                writing = false;
                notice = applied
                    ? "Inbox preferences updated."
                    : "The preference was not applied because Inbox changed or is no longer writable. Reloaded the latest state.";
                noticeIsError = !applied;
                deferredRefresh = false;
                clearListCache();
                refreshRoutedSidebar(context);
                load(true);
            } catch (e) {
                if (context !== active || current() !== context.target || request !== ticket) return;
                writing = false;
                notice = e instanceof Error ? e.message : unavailable;
                noticeIsError = true;
                clearListCache();
                if (deferredRefresh) load(true);
                else changed.Fire();
            }
        });
    }

    function subscriptionConfirmation(
        op: SubscriptionOp,
        target: string,
        names: Record<string, string> | undefined,
        currentID: string,
    ) {
        const where = sessionLabel(names, target, currentID, "the selected conversation");
        if (op === "enable") {
            return {
                title: "Enable Inbox subscription?",
                body: `Collect new replies from ${where} in Inbox? Earlier replies will not be imported.`,
                confirmLabel: "Enable subscription",
            };
        }
        if (op === "disable") {
            return {
                title: "Disable Inbox subscription?",
                body: `Stop collecting replies from ${where} and remove its collected replies from Inbox? The original conversation stays intact.`,
                confirmLabel: "Disable subscription",
                destructive: true,
            };
        }
        if (op === "autoOn") {
            return {
                title: "Auto-subscribe future sessions?",
                body: "Collect new top-level sessions in this location while Inbox is running? Existing sessions, forks and child sessions are excluded.",
                confirmLabel: "Enable auto-subscribe",
            };
        }
        return {
            title: "Stop auto-subscribing future sessions?",
            body: "New sessions will no longer be subscribed automatically. Existing subscriptions and Inbox items are unchanged.",
            confirmLabel: "Disable auto-subscribe",
        };
    }

    function mutateSubscription(op: SubscriptionOp, target: string | undefined, displayedRevision: string) {
        if (!active || writing) return;
        const context = active;
        if (current() !== context.target) {
            notice = "The active server changed. Reload Inbox before changing subscriptions.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const currentView = view;
        if (
            !currentView ||
            currentView.unavailable === true ||
            currentView.writable !== true ||
            !currentView.subscriptions
        ) {
            notice =
                "Subscription settings are read-only. Changing them requires a writable trusted single-owner connection with subscriptions available.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const targetID = target ?? context.sessionID;
        if (currentView.subscriptions.revision !== displayedRevision) {
            notice = "Inbox subscriptions changed since they were shown. Reloaded the latest state.";
            noticeIsError = false;
            load(true);
            return;
        }
        const input = buildSubscriptionInput(context.sessionID, currentView.subscriptions.revision, op, targetID);
        if (!input) {
            notice = "That subscription change is not available.";
            noticeIsError = true;
            changed.Fire();
            return;
        }
        const ticket = request;
        clearListCache();
        writing = true;
        changed.Fire();
        task.spawn(async () => {
            try {
                const confirmed = Dialog
                    ? await Dialog.ConfirmAsync(
                          subscriptionConfirmation(op, targetID, currentView.names, context.sessionID),
                      )
                    : false;
                if (!confirmed) {
                    if (context === active && current() === context.target && request === ticket) {
                        writing = false;
                        if (deferredRefresh) load();
                        else changed.Fire();
                    }
                    return;
                }
                if (context !== active || current() !== context.target || request !== ticket) return;
                const after = view;
                if (
                    !after ||
                    after.unavailable === true ||
                    after.writable !== true ||
                    !after.subscriptions ||
                    after.subscriptions.revision !== displayedRevision
                ) {
                    writing = false;
                    notice = "Inbox subscriptions changed while confirming. Reloaded the latest state.";
                    noticeIsError = false;
                    load(true);
                    return;
                }
                const applied = await subscription(input, context.target, context.directory);
                if (context !== active || current() !== context.target || request !== ticket) return;
                writing = false;
                notice = applied
                    ? "Inbox subscriptions updated."
                    : "The subscription change was not applied because Inbox changed or is no longer writable. Reloaded the latest state.";
                noticeIsError = !applied;
                deferredRefresh = false;
                clearListCache();
                refreshRoutedSidebar(context);
                load(true);
            } catch (e) {
                if (context !== active || current() !== context.target || request !== ticket) return;
                writing = false;
                notice = e instanceof Error ? e.message : unavailable;
                noticeIsError = true;
                clearListCache();
                if (deferredRefresh) load(true);
                else changed.Fire();
            }
        });
    }

    function openPanel() {
        Layout.OpenPanel(panelId);
    }

    function openSettings() {
        try {
            const layout = Layout as unknown as { OpenSettings?: (pageId?: string) => void };
            if (layout && typeof layout.OpenSettings === "function") {
                layout.OpenSettings(settingsId);
                return;
            }
        } catch {
            // Report below.
        }
        notice = "Inbox settings are unavailable in this version of OpenCode.";
        noticeIsError = true;
        changed.Fire();
    }

    function commandJump(next: "first" | "next") {
        if (!active) {
            openPanel();
            Toast.Info("Open Inbox and wait for items to load before using unread navigation.");
            return;
        }
        if (next === "first") goFirst();
        else goNext();
    }

    function rowAccessible(row: InboxRow, sourceLabel: string, fullTime: string): string {
        const preview = previewOf(row);
        // Shared helper already appends row.preview; suppress its copy so
        // assistive technology announces the outcome once, first.
        const base = rowAccessibleLabel(row, { session: sourceLabel, time: fullTime, preview: "" });
        return preview ? `${preview} · ${base}` : base;
    }

    function gapBanner(v: View): UiNode {
        const children: UiNode[] = [
            ui.row({ key: "gap-head", w: "full", gap: 6, align: "center" }, [
                ui.text("Catch-up may be incomplete", {
                    key: "gap-title",
                    weight: "semibold",
                    color: "status-warning",
                    size: 12,
                    grow: 1,
                    wrap: true,
                }),
                ui.button({
                    key: "gap-toggle",
                    text: gapExpanded ? "Hide details" : "Details",
                    label: gapExpanded ? "Hide catch-up details" : "Show catch-up details",
                    size: "small",
                    variant: "ghost",
                    onPress: v.Handler(() => {
                        gapExpanded = !gapExpanded;
                        changed.Fire();
                    }),
                }),
            ]),
        ];
        if (gapExpanded) {
            children.push(
                ui.text(
                    "Some updates may have been missed. Review source conversations directly; treat these items as partial.",
                    {
                        key: "gap-details",
                        size: 12,
                        wrap: true,
                    },
                ),
            );
        }
        return ui.frame(
            {
                key: "gap",
                w: "full",
                px: 8,
                py: 2,
                radius: 5,
                fill: "status-warning-bg",
                gap: 2,
                role: "status",
                label: "Catch-up may be incomplete",
            },
            children,
        );
    }

    function emptyState(selected: Filter): UiNode {
        const empty = filterEmpty(selected);
        return ui.frame(
            {
                key: "empty",
                w: "full",
                px: 12,
                py: 14,
                radius: 8,
                fill: "surface-1",
                gap: 4,
                role: "status",
                label: empty,
            },
            [
                ui.text(empty, { weight: "semibold", wrap: true }),
                ui.text(`No items are shown under ${viewLabel(selected)}.`, {
                    key: "empty-note",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
            ],
        );
    }

    function rowKeyHandler(v: View, row: InboxRow) {
        const context = active;
        return v.Handler((raw: unknown) => {
            if (!context || active !== context) return;
            const event = (raw ?? {}) as UiEvent;
            const name = String(event.keyName ?? "");
            const lower = name.toLowerCase();
            if (lower === "home" || lower === "end") {
                const rows = orderedRows();
                if (rows.length) selectRow(rows[lower === "home" ? 0 : rows.length - 1].id, true);
                return;
            }
            if (lower === "arrowdown" || lower === "j") {
                moveFrom(row.id, 1);
                return;
            }
            if (lower === "arrowup" || lower === "k") {
                moveFrom(row.id, -1);
                return;
            }
            if (lower === "m") {
                void openRowMenu(row);
                return;
            }
            const op = quickOp(row, lower);
            if (op) quickAction(row, op);
        });
    }

    function rowNode(v: View, currentView: InboxView, row: InboxRow, selected: boolean): UiNode {
        const renderedContext = active;
        const activate = () => {
            if (!renderedContext || active !== renderedContext || view !== currentView) return;
            const outcome = navigate(row);
            if (
                outcome &&
                outcome.kind !== "failed" &&
                active === renderedContext &&
                view === currentView &&
                (renderedContext.filter ?? currentView.preferences?.defaultFilter ?? "review") === "review" &&
                row.unread &&
                rowWritable(currentView, row)
            )
                afterOpen(renderedContext, row, outcome, () => {
                    if (active === renderedContext && view === currentView) mutate(row, "read");
                });
        };
        const sourceLabel = conversation(row.source);
        const fullTime = localTime(row.at);
        const timeText = relativeTime(row.at);
        const title = rowTitle(row);
        const metadata = `${sourceLabel} · ${rowKindText(row)}`;
        const accessible = rowAccessible(row, sourceLabel, fullTime);
        const writable = rowWritable(currentView, row);
        const statusBadges = rowBadges(row).filter((badge) => badge.label !== "Unread" && badge.label !== "Read");
        const children: UiNode[] = [
            ui.box({
                key: "dot",
                w: 8,
                h: 8,
                radius: 4,
                shrink: false,
                fill: row.unread ? "accent" : undefined,
                border: row.unread ? undefined : "border-base",
                borderWidth: row.unread ? undefined : 1,
            }),
            ui.col({ key: "content", grow: 1, minW: 0, shrink: true, gap: 2 }, [
                ui.row({ key: "title-row", w: "full", gap: 8, align: "center" }, [
                    ui.text(title, {
                        key: "title",
                        size: 13,
                        lineHeight: 17,
                        minW: 0,
                        weight: row.unread ? "semibold" : "regular",
                        color: row.unread ? "text-strong" : "text-base",
                        noWrap: true,
                        truncate: true,
                        grow: 1,
                        shrink: true,
                    }),
                    ui.text(timeText, {
                        key: "time",
                        size: 11,
                        color: "text-weak",
                        noWrap: true,
                        tabular: true,
                        shrink: false,
                        help: `Received ${fullTime}`,
                    }),
                ]),
                ui.row({ key: "meta-row", w: "full", gap: 4, align: "center", wrap: true }, [
                    ui.text(metadata, {
                        key: "meta",
                        size: 12,
                        lineHeight: 16,
                        minW: 0,
                        color: "text-weak",
                        noWrap: true,
                        truncate: true,
                        grow: 1,
                        shrink: true,
                    }),
                    ...statusBadges.map((badge) =>
                        ui.badge({
                            key: `badge-${badge.label.toLowerCase()}`,
                            text: badge.label,
                            variant: badge.variant,
                        }),
                    ),
                ]),
            ]),
        ];
        const open = ui.frame(
            {
                key: `open-${row.id}`,
                role: "button",
                label: accessible,
                help: `Received ${fullTime}`,
                grow: 1,
                minW: 0,
                shrink: true,
                direction: "row",
                align: "center",
                gap: 8,
                px: 8,
                py: 6,
                radius: 6,
                focusable: true,
                selected,
                hover: "surface-hover",
                press: "surface-press",
                cursor: "pointer",
                keys: ["Enter"],
                onKey: v.Handler((raw: unknown) => {
                    const event = (raw ?? {}) as UiEvent;
                    if (String(event.keyName ?? "").toLowerCase() === "enter") activate();
                }),
                onPress: v.Handler(activate),
                onContextMenu: writable
                    ? v.Handler((raw: unknown) => {
                          const event = (raw ?? {}) as UiEvent;
                          void openRowMenu(row, event.x, event.y);
                      })
                    : undefined,
            },
            children,
        );
        const menu = writable
            ? ui.iconButton({
                  key: `menu-${row.id}`,
                  icon: "outline-dots",
                  variant: "ghost",
                  size: "small",
                  label: `Actions for ${title} in ${sourceLabel}`,
                  help: "More actions",
                  disabled: writing,
                  onPress: v.Handler(() => openRowMenu(row)),
              })
            : false;
        return ui.frame(
            {
                key: `row-${row.id}`,
                role: "listitem",
                label: accessible,
                w: "full",
                minH: 50,
                shrink: false,
                direction: "row",
                align: "center",
                gap: 2,
                pl: 2,
                pr: 2,
                borderSides: [0, 0, 1, 0],
                border: "border-weak",
                keys: rowKeys,
                onKey: rowKeyHandler(v, row),
                onContextMenu: writable
                    ? v.Handler((raw: unknown) => {
                          const event = (raw ?? {}) as UiEvent;
                          void openRowMenu(row, event.x, event.y);
                      })
                    : undefined,
            },
            [open, menu],
        );
    }

    function preferencesSection(v: View, currentView: InboxView): UiNode | undefined {
        const prefs = currentView.preferences;
        if (!prefs) return undefined;
        const writable = currentView.writable === true;
        const children: UiNode[] = [
            ui.text("Inbox preferences", {
                key: "preferences-heading",
                role: "heading",
                weight: "semibold",
                wrap: true,
            }),
            ui.text(`Default filter: ${filterLabel(prefs.defaultFilter)} (source: ${prefs.sources.defaultFilter})`, {
                key: "pref-default-filter-value",
                size: 12,
                wrap: true,
            }),
            ui.text(`Snooze duration: ${prefs.snoozeMinutes} minutes (source: ${prefs.sources.snoozeMinutes})`, {
                key: "pref-snooze-value",
                size: 12,
                wrap: true,
            }),
            ui.text(
                `Reply previews: ${prefs.previewReplies !== false ? "On" : "Off"} (source: ${prefs.sources.previewReplies ?? "default"})`,
                { key: "pref-preview-value", size: 12, wrap: true },
            ),
            ui.text("Preferences apply to this Inbox only. Saving them never enrolls sessions or sources in capture.", {
                key: "pref-note",
                size: 12,
                color: "text-weak",
                wrap: true,
            }),
        ];
        if (!writable) {
            children.push(
                ui.text(
                    "Preferences are read-only; changing them requires a writable trusted single-owner Inbox connection.",
                    { key: "pref-readonly", size: 12, color: "text-weak", wrap: true },
                ),
            );
        } else {
            const choices = (SNOOZE_MINUTES as readonly number[]).includes(prefs.snoozeMinutes)
                ? [...SNOOZE_MINUTES]
                : [...SNOOZE_MINUTES, prefs.snoozeMinutes];
            children.push(
                ui.row({ key: "pref-default-filter-row", w: "full", gap: 6, align: "center", wrap: true }, [
                    ui.select({
                        key: "pref-default-filter",
                        label: "Default filter",
                        value: prefs.defaultFilter,
                        placeholder: "Default filter",
                        w: "full",
                        maxW: 240,
                        options: FILTERS.map((option) => ({ value: option.value, label: option.label })),
                        disabled: writing,
                        onChange: v.Handler((event: UiEvent) => {
                            if (typeof event.value !== "string" || !isFilter(event.value)) return;
                            mutatePreferences("defaultFilter", event.value, prefs.revision);
                        }),
                    }),
                    ui.button({
                        key: "pref-reset-default-filter",
                        text: "Reset default filter",
                        label: "Reset default filter preference",
                        size: "small",
                        variant: "neutral",
                        disabled: writing,
                        onPress: v.Handler(() => mutatePreferences("defaultFilter", undefined, prefs.revision)),
                    }),
                ]),
                ui.row({ key: "pref-snooze-row", w: "full", gap: 6, align: "center", wrap: true }, [
                    ui.select({
                        key: "pref-snooze",
                        label: "Snooze duration",
                        value: String(prefs.snoozeMinutes),
                        placeholder: "Snooze duration",
                        w: "full",
                        maxW: 240,
                        options: choices.map((minutes) => ({
                            value: String(minutes),
                            label: `${minutes} minutes`,
                        })),
                        disabled: writing,
                        onChange: v.Handler((event: UiEvent) => {
                            if (typeof event.value !== "string") return;
                            const minutes = Number(event.value);
                            if (!Number.isInteger(minutes) || minutes <= 0) return;
                            mutatePreferences("snoozeMinutes", minutes, prefs.revision);
                        }),
                    }),
                    ui.button({
                        key: "pref-reset-snooze",
                        text: "Reset snooze duration",
                        label: "Reset snooze duration preference",
                        size: "small",
                        variant: "neutral",
                        disabled: writing,
                        onPress: v.Handler(() => mutatePreferences("snoozeMinutes", undefined, prefs.revision)),
                    }),
                ]),
                ui.text("Privacy: reply previews", {
                    key: "pref-privacy-heading",
                    role: "heading",
                    size: 12,
                    weight: "semibold",
                    wrap: true,
                }),
                ui.text(
                    "Show a short excerpt of new final replies. Stored only in this Inbox; no AI summary. Turning off deletes stored previews.",
                    {
                        key: "pref-privacy-note",
                        size: 12,
                        color: "text-weak",
                        wrap: true,
                    },
                ),
                ui.row({ key: "pref-preview-row", w: "full", gap: 8, align: "center", wrap: true }, [
                    ui.switch({
                        key: "pref-preview-replies",
                        checked: prefs.previewReplies !== false,
                        role: "switch",
                        label: "Reply previews",
                        disabled: writing,
                        onChange: v.Handler((event: UiEvent) => {
                            if (typeof event.checked !== "boolean") return;
                            mutatePreferences("previewReplies", event.checked, prefs.revision);
                        }),
                    }),
                    ui.text("Reply previews", { size: 12, wrap: true }),
                    ui.button({
                        key: "pref-reset-preview",
                        text: "Reset reply previews",
                        label: "Reset reply previews preference",
                        size: "small",
                        variant: "neutral",
                        disabled: writing,
                        onPress: v.Handler(() => mutatePreferences("previewReplies", undefined, prefs.revision)),
                    }),
                ]),
                ui.button({
                    key: "pref-reset-all",
                    text: "Reset all preferences",
                    label: "Reset all Inbox preferences",
                    size: "small",
                    variant: "neutral",
                    disabled: writing,
                    onPress: v.Handler(() => mutatePreferences("all", undefined, prefs.revision)),
                }),
            );
        }
        return ui.frame(
            {
                key: "preferences",
                w: "full",
                px: 12,
                py: 12,
                radius: 8,
                fill: "surface-1",
                gap: 6,
                role: "group",
                label: "Inbox preferences",
            },
            children,
        );
    }

    function subscriptionSection(v: View, currentView: InboxView): UiNode | undefined {
        const sub: InboxSubscriptions | undefined = currentView.subscriptions;
        if (!sub) return undefined;
        const writable = currentView.writable === true;
        const sessionID = active?.sessionID ?? "";
        const subscribed = Boolean(sessionID && sub.sessions.includes(sessionID));
        const excluded = Boolean(sessionID && sub.excluded.includes(sessionID));
        const children: UiNode[] = [
            ui.text("Inbox subscriptions", {
                key: "subscriptions-heading",
                role: "heading",
                weight: "semibold",
                wrap: true,
            }),
            ui.text(`Auto-subscribe future sessions only: ${sub.autoSubscribe ? "On" : "Off"}`, {
                key: "auto-subscribe-state",
                size: 12,
                color: "text-weak",
                wrap: true,
            }),
            ui.text(
                "Subscriptions collect new replies. Changes require confirmation and never mark items read or approve work.",
                { key: "subscription-note", size: 12, color: "text-weak", wrap: true },
            ),
        ];
        if (!writable) {
            children.push(
                ui.text(
                    "Subscription settings are read-only; changing them requires a writable trusted single-owner connection.",
                    { key: "subscription-readonly", size: 12, color: "text-weak", wrap: true },
                ),
            );
        } else {
            children.push(
                ui.row({ key: "auto-subscribe-row", w: "full", gap: 8, align: "center", wrap: true }, [
                    ui.switch({
                        key: "auto-subscribe",
                        checked: sub.autoSubscribe,
                        role: "switch",
                        label: "Auto-subscribe future sessions only",
                        disabled: writing,
                        onChange: v.Handler((event: UiEvent) => {
                            if (typeof event.checked !== "boolean") return;
                            mutateSubscription(event.checked ? "autoOn" : "autoOff", undefined, sub.revision);
                        }),
                    }),
                    ui.text("Auto-subscribe future sessions only", { size: 12, wrap: true }),
                ]),
            );
        }
        const currentLabel = sessionLabel(currentView.names, sessionID, sessionID);
        children.push(
            ui.text(
                subscribed
                    ? `Catch-up is on for ${currentLabel}.`
                    : excluded
                      ? `Catch-up is off for ${currentLabel} (excluded).`
                      : `Catch-up is off for ${currentLabel}.`,
                { key: "subscription-current", size: 12, wrap: true },
            ),
        );
        if (writable && sessionID) {
            children.push(
                subscribed
                    ? ui.button({
                          key: "subscription-disable-current",
                          text: "Disable catch-up",
                          label: `Disable Inbox catch-up for ${currentLabel}`,
                          size: "small",
                          variant: "neutral",
                          disabled: writing,
                          onPress: v.Handler(() => mutateSubscription("disable", sessionID, sub.revision)),
                      })
                    : ui.button({
                          key: "subscription-enable-current",
                          text: "Enable catch-up",
                          label: `Enable Inbox catch-up for ${currentLabel}`,
                          size: "small",
                          variant: "neutral",
                          disabled: writing,
                          onPress: v.Handler(() => mutateSubscription("enable", sessionID, sub.revision)),
                      }),
            );
        }
        children.push(
            ui.text("Enabled conversations", {
                key: "subscriptions-enabled-heading",
                weight: "semibold",
                size: 12,
                wrap: true,
            }),
        );
        if (sub.sessions.length === 0) {
            children.push(
                ui.text("No enabled conversations.", {
                    key: "subscriptions-enabled-empty",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
            );
        } else {
            children.push(
                ui.col(
                    { key: "subscriptions-enabled", w: "full", gap: 4, role: "list", label: "Enabled conversations" },
                    sub.sessions.map((id, index) => {
                        const label = sessionLabel(currentView.names, id, sessionID, `Conversation ${index + 1}`);
                        return ui.row(
                            { key: `enabled-${id}`, w: "full", gap: 6, align: "center", wrap: true, role: "listitem" },
                            [
                                ui.text(label, { key: "session-name", size: 12, wrap: true }),
                                ...(writable
                                    ? [
                                          ui.button({
                                              key: `disable-${id}`,
                                              text: "Disable",
                                              label: `Disable Inbox catch-up for ${label}`,
                                              size: "small",
                                              variant: "neutral",
                                              disabled: writing,
                                              onPress: v.Handler(() => mutateSubscription("disable", id, sub.revision)),
                                          }),
                                      ]
                                    : []),
                            ],
                        );
                    }),
                ),
            );
        }
        children.push(
            ui.text("Excluded conversations", {
                key: "subscriptions-excluded-heading",
                weight: "semibold",
                size: 12,
                wrap: true,
            }),
        );
        if (sub.excluded.length === 0) {
            children.push(
                ui.text("No excluded conversations.", {
                    key: "subscriptions-excluded-empty",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
            );
        } else {
            children.push(
                ui.col(
                    { key: "subscriptions-excluded", w: "full", gap: 4, role: "list", label: "Excluded conversations" },
                    sub.excluded.map((id, index) => {
                        const label = sessionLabel(currentView.names, id, sessionID, `Conversation ${index + 1}`);
                        return ui.row(
                            { key: `excluded-${id}`, w: "full", gap: 6, align: "center", wrap: true, role: "listitem" },
                            [
                                ui.text(label, { key: "session-name", size: 12, wrap: true }),
                                ...(writable
                                    ? [
                                          ui.button({
                                              key: `enable-${id}`,
                                              text: "Re-enable",
                                              label: `Re-enable Inbox catch-up for ${label}`,
                                              size: "small",
                                              variant: "neutral",
                                              disabled: writing,
                                              onPress: v.Handler(() => mutateSubscription("enable", id, sub.revision)),
                                          }),
                                      ]
                                    : []),
                            ],
                        );
                    }),
                ),
            );
        }
        return ui.frame(
            {
                key: "subscriptions",
                w: "full",
                px: 12,
                py: 12,
                radius: 8,
                fill: "surface-1",
                gap: 6,
                role: "group",
                label: "Inbox subscriptions",
            },
            children,
        );
    }

    function viewTabs(v: View, selected: Filter, filterDisabled: boolean): UiNode {
        const items = primaryFilters.map((value) => {
            const count = counts[value];
            const badge = value === selected && count ? String(count) : undefined;
            const item: UiTabItem = {
                id: value,
                label: viewLabel(value),
                disabled: filterDisabled,
            };
            if (badge) item.badge = badge;
            return item;
        });
        return ui.tabs({
            key: "view-tabs",
            label: "Inbox views",
            variant: "underline",
            size: "small",
            value: primaryFilter(selected) ? selected : "",
            items,
            onChange: v.Handler((event: UiEvent) => {
                if (typeof event.value !== "string" || !isFilter(event.value)) return;
                if (!primaryFilter(event.value)) return;
                setFilter(event.value);
            }),
        });
    }

    function page(v: View, width: number): UiNode {
        const selected = active?.filter ?? view?.preferences?.defaultFilter ?? "review";
        const ready = Boolean(view && view.enabled && view.unavailable !== true);
        const rows = ready && view ? view.rows : [];
        const unread = rows.filter((row) => row.unread);
        const filterDisabled =
            loading || writing || Boolean(error) || !view || !view.enabled || view.unavailable === true;
        const reloadText = loading ? "Loading…" : error ? "Retry" : "Refresh";
        const items: UiNode[] = [];

        const navDisabled = loading || writing || !active || !ready || unread.length === 0;
        const narrow = width < 360;
        items.push(
            ui.row({ key: "toolbar", w: "full", gap: 2, align: "center", wrap: true }, [
                width >= 340 &&
                    ui.button({
                        key: "first-unread",
                        text: "First unread",
                        label: "First unread item",
                        size: "small",
                        variant: "ghost",
                        disabled: navDisabled,
                        onPress: v.Handler(goFirst),
                    }),
                ui.button({
                    key: "next-unread",
                    text: "Next unread",
                    label: "Next unread item",
                    size: "small",
                    variant: "ghost",
                    disabled: navDisabled,
                    onPress: v.Handler(goNext),
                }),
                ui.spacer({ grow: 1 }),
                ui.button({
                    key: "reload",
                    text: reloadText,
                    label: error ? "Retry loading Inbox" : "Refresh Inbox",
                    icon: error ? undefined : "refresh",
                    size: "small",
                    variant: "ghost",
                    disabled: loading || writing || !active,
                    onPress: v.Handler(() => {
                        if (!loading && !writing && active) {
                            hideSidebarDetails();
                            load();
                        }
                    }),
                }),
                ui.iconButton({
                    key: "open-settings",
                    icon: "settings-gear",
                    label: "Inbox settings",
                    help: "Inbox settings",
                    variant: "ghost",
                    size: "small",
                    disabled: !active,
                    onPress: v.Handler(openSettings),
                }),
            ]),
        );

        const overflowActive = overflowFilter(selected);
        if (narrow) {
            items.push(
                ui.select({
                    key: "view-picker",
                    label: "Inbox views",
                    value: selected,
                    w: "full",
                    options: FILTERS.map(({ value }) => ({
                        value,
                        label: `${viewLabel(value)} (${counts[value] ?? 0})`,
                    })),
                    disabled: filterDisabled,
                    onChange: v.Handler((event: UiEvent) => {
                        if (isFilter(event.value)) setFilter(event.value);
                    }),
                }),
            );
        } else
            items.push(
                ui.row({ key: "filters", w: "full", gap: 2, align: "center", wrap: true }, [
                    viewTabs(v, selected, filterDisabled),
                    ui.button({
                        key: "views-more",
                        text: overflowActive ? `${viewLabel(selected)} (${rows.length})` : "More",
                        icon: "chevron-down",
                        label: overflowActive ? `More views: ${viewLabel(selected)} active` : "More Inbox views",
                        size: "small",
                        variant: "ghost",
                        pressed: overflowActive,
                        disabled: filterDisabled,
                        onPress: v.Handler(() => openViewsMenu()),
                    }),
                ]),
            );

        if (ready && view) {
            const displayed = view;
            const controls = [
                ui.button({
                    key: "sort",
                    text: oldest ? "Oldest first" : "Newest first",
                    label: oldest ? "Oldest first. Sort newest first" : "Newest first. Sort oldest first",
                    help: "Reverse date order within groups. Open decisions stay first.",
                    size: "small",
                    variant: "ghost",
                    disabled: filterDisabled,
                    onPress: v.Handler(() => {
                        if (view !== displayed || writing) return;
                        pendingJump = undefined;
                        oldest = !oldest;
                        scroll.reset();
                        cursorId = selectedId = "";
                        anchor = null;
                        changed.Fire();
                    }),
                }),
            ];
            if (displayed.writable) {
                for (const op of ["read", "unread"] as const) {
                    const targets = rows.filter((row) => row.unread === (op === "read") && row.edit !== undefined);
                    controls.push(
                        ui.button({
                            key: `mark-all-${op}`,
                            text: `Mark all ${op}`,
                            label: `Mark all as ${op} in ${viewLabel(selected)}: ${itemCount(targets.length)}`,
                            help: `Mark ${itemCount(targets.length)} as ${op} in this view, including offscreen items`,
                            size: "small",
                            variant: "ghost",
                            disabled:
                                filterDisabled ||
                                !Dialog ||
                                !targets.length ||
                                targets.some((row) => !rowWritable(displayed, row)),
                            onPress: v.Handler(() => markAll(displayed, selected, op)),
                        }),
                    );
                }
            }
            items.push(ui.row({ key: "list-controls", w: "full", gap: 2, align: "center", wrap: true }, controls));
        }

        if (error) {
            items.push(
                ui.frame(
                    {
                        key: "error",
                        w: "full",
                        px: 10,
                        py: 10,
                        radius: 8,
                        fill: "status-danger-bg",
                        gap: 4,
                        role: "alert",
                        label: "Could not load Inbox",
                    },
                    [
                        ui.text("Could not load Inbox", { weight: "semibold", color: "status-danger", wrap: true }),
                        ui.text(error, { key: "error-message", color: "status-danger", wrap: true }),
                        ui.text("Nothing was marked read. Retry when the server is reachable.", {
                            size: 12,
                            color: "text-weak",
                            wrap: true,
                        }),
                    ],
                ),
            );
        }
        if (notice) {
            items.push(
                ui.text(notice, {
                    key: "notice",
                    role: noticeIsError ? "alert" : "status",
                    color: noticeIsError ? "status-danger" : "text-weak",
                    wrap: true,
                }),
            );
        }

        if (!view) {
            if (loading) {
                items.push(
                    ui.text("Loading Inbox…", { key: "loading", role: "status", color: "text-weak", wrap: true }),
                );
            }
            return ui.frame(
                { key: "inbox-page", w: "full", gap: 12, direction: "col", role: "region", label: "Inbox" },
                items,
            );
        }

        if (view.unavailable === true) {
            items.push(
                ui.frame(
                    {
                        key: "unavailable",
                        w: "full",
                        px: 12,
                        py: 12,
                        radius: 8,
                        fill: "status-warning-bg",
                        gap: 6,
                        role: "alert",
                        label: "Inbox is unavailable",
                    },
                    [
                        ui.text("Inbox is unavailable", { weight: "semibold", color: "status-warning", wrap: true }),
                        ui.text(
                            "Inbox could not check all authorized sources. No items are shown until a reload succeeds.",
                            {
                                size: 12,
                                wrap: true,
                            },
                        ),
                        ui.text("Nothing was marked read.", { size: 12, color: "text-weak", wrap: true }),
                    ],
                ),
            );
            return ui.frame(
                { key: "inbox-page", w: "full", gap: 12, direction: "col", role: "region", label: "Inbox" },
                items,
            );
        }

        if (!view.enabled) {
            items.push(
                ui.frame(
                    {
                        key: "settings",
                        w: "full",
                        px: 12,
                        py: 12,
                        radius: 8,
                        fill: "surface-1",
                        gap: 6,
                        role: "status",
                        label: "Inbox is off for this conversation",
                    },
                    [
                        ui.text("Inbox is off for this conversation", { weight: "semibold", wrap: true }),
                        ui.text(
                            "The operator can enable catch-up for this conversation by listing it under OPENCODE_INBOX_POLICY sessions on this server. This panel cannot change scopes or enroll conversations silently.",
                            {
                                size: 12,
                                color: "text-weak",
                                wrap: true,
                            },
                        ),
                        ...(view.preferences || view.subscriptions
                            ? [
                                  ui.text("Preferences and subscriptions are available in Inbox settings.", {
                                      key: "settings-link-note",
                                      size: 12,
                                      color: "text-weak",
                                      wrap: true,
                                  }),
                              ]
                            : []),
                    ],
                ),
            );
            if (view.preferences || view.subscriptions) {
                items.push(
                    ui.button({
                        key: "disabled-open-settings",
                        text: "Open Inbox settings",
                        label: "Open Inbox settings",
                        size: "small",
                        variant: "neutral",
                        onPress: v.Handler(openSettings),
                    }),
                );
            }
            return ui.frame(
                { key: "inbox-page", w: "full", gap: 12, direction: "col", role: "region", label: "Inbox" },
                items,
            );
        }

        if (view.gap) items.push(gapBanner(v));
        if (rows.length === 0) {
            items.push(emptyState(selected));
        } else {
            const snapshot = view;
            const groups = groupRows(rows, oldest);
            const entries: (InboxRow | RowGroup)[] = [];
            for (const group of groups) {
                if (groups.length > 1) entries.push(group);
                for (const row of group.rows) entries.push(row);
            }
            const selection = selectedId || cursorId || groups[0].rows[0].id;
            const index = entries.findIndex((entry) => "id" in entry && entry.id === selection);
            const key = (entry: InboxRow | RowGroup) => ("id" in entry ? `row-${entry.id}` : `group-${entry.key}`);
            const direction = oldest;
            items.push(
                scroll.render(
                    v,
                    {
                        key: `inbox-list-${selected}-${oldest ? "asc" : "desc"}`,
                        count: entries.length,
                        estimatedRowHeight: 50,
                        version: changed.Version(),
                        rowKey: (i) => key(entries[i]),
                        renderRow: (i) => {
                            const entry = entries[i];
                            if ("id" in entry) return rowNode(v, snapshot, entry, i === index);
                            return ui.row(
                                {
                                    key: key(entry),
                                    w: "full",
                                    gap: 6,
                                    align: "center",
                                    px: 8,
                                    h: 28,
                                    role: "heading",
                                    label: entry.label,
                                },
                                [
                                    ui.text(entry.label, {
                                        key: "group-label",
                                        size: 12,
                                        weight: "medium",
                                        color: "text-weak",
                                    }),
                                    entry.key === "attention" &&
                                        ui.text(String(entry.rows.length), {
                                            key: "group-count",
                                            size: 12,
                                            color: "text-weak",
                                        }),
                                ],
                            );
                        },
                    },
                    index,
                    () => view === snapshot && oldest === direction,
                ),
            );
        }
        items.push(
            ui.text(
                view.writable === true
                    ? selected === "review"
                        ? "Opening a Needs attention row marks it read. Decisions stay open."
                        : "Personal changes affect this Inbox only."
                    : "Read-only review. Opening an Inbox item never marks it read. Personal changes are unavailable.",
                {
                    key: "readonly",
                    size: 11,
                    help: "J/K or arrows move · Enter opens · U read · S save · H snooze · A archive · R resolve · M actions",
                    color: "text-weak",
                    wrap: true,
                },
            ),
        );
        if (ready && view.writable === true && rows.some((item) => !rowWritable(view, item))) {
            items.push(
                ui.text("Some items are read-only; their edit token is unavailable or invalid.", {
                    key: "items-readonly",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
            );
        }
        return ui.frame(
            {
                key: "inbox-page",
                w: "full",
                h: "full",
                minH: 0,
                gap: 4,
                direction: "col",
                role: "region",
                label: "Inbox",
            },
            items,
        );
    }

    function settingsPage(v: View): UiNode {
        const items: UiNode[] = [
            ui.text("Inbox settings", {
                key: "settings-heading",
                role: "heading",
                weight: "semibold",
                size: 16,
                wrap: true,
            }),
            ui.text("Preferences and conversation subscriptions for Inbox. Opening this page never marks items read.", {
                key: "settings-note",
                size: 12,
                color: "text-weak",
                wrap: true,
            }),
        ];
        if (error) {
            items.push(
                ui.text(error, {
                    key: "settings-error",
                    role: "alert",
                    color: "status-danger",
                    wrap: true,
                }),
            );
        }
        if (notice) {
            items.push(
                ui.text(notice, {
                    key: "settings-notice",
                    role: noticeIsError ? "alert" : "status",
                    color: noticeIsError ? "status-danger" : "text-weak",
                    wrap: true,
                }),
            );
        }
        const routed = Sessions.Routed();
        if (!routed) {
            items.push(
                ui.text("Open a conversation to load Inbox settings.", {
                    key: "settings-empty",
                    role: "status",
                    color: "text-weak",
                    wrap: true,
                }),
            );
            return ui.frame(
                {
                    key: "inbox-settings-page",
                    w: "full",
                    gap: 12,
                    direction: "col",
                    role: "region",
                    label: "Inbox settings",
                },
                items,
            );
        }
        if (!view) {
            if (loading) {
                items.push(
                    ui.text("Loading Inbox settings…", {
                        key: "settings-loading",
                        role: "status",
                        color: "text-weak",
                        wrap: true,
                    }),
                );
            }
            return ui.frame(
                {
                    key: "inbox-settings-page",
                    w: "full",
                    gap: 12,
                    direction: "col",
                    role: "region",
                    label: "Inbox settings",
                },
                items,
            );
        }
        if (view.unavailable === true) {
            items.push(
                ui.frame(
                    {
                        key: "settings-unavailable",
                        w: "full",
                        px: 12,
                        py: 12,
                        radius: 8,
                        fill: "status-warning-bg",
                        gap: 6,
                        role: "alert",
                        label: "Inbox is unavailable",
                    },
                    [
                        ui.text("Inbox is unavailable", { weight: "semibold", color: "status-warning", wrap: true }),
                        ui.text("Settings cannot be checked until a reload succeeds. Nothing was marked read.", {
                            size: 12,
                            wrap: true,
                        }),
                    ],
                ),
            );
            return ui.frame(
                {
                    key: "inbox-settings-page",
                    w: "full",
                    gap: 12,
                    direction: "col",
                    role: "region",
                    label: "Inbox settings",
                },
                items,
            );
        }
        const prefs = preferencesSection(v, view);
        if (prefs) items.push(prefs);
        const subs = subscriptionSection(v, view);
        if (subs) items.push(subs);
        if (!prefs && !subs) {
            items.push(
                ui.text("This Inbox connection has no preference or subscription settings available.", {
                    key: "settings-no-controls",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
            );
        }
        items.push(
            ui.text(
                view.writable === true
                    ? "Settings changes affect this Inbox only. Subscription changes require confirmation."
                    : "Settings are read-only for this connection or conversation.",
                { key: "settings-readonly", size: 12, color: "text-weak", wrap: true },
            ),
        );
        return ui.frame(
            {
                key: "inbox-settings-page",
                w: "full",
                gap: 12,
                direction: "col",
                role: "region",
                label: "Inbox settings",
            },
            items,
        );
    }

    function panelIsActive(sessionID: string): boolean {
        if (!sessionID) return false;
        try {
            const layout = Layout as unknown as { PanelState?: (id: string, sessionId?: string) => string } | undefined;
            if (layout && typeof layout.PanelState === "function") {
                const state = layout.PanelState(panelId, sessionID);
                return state === "selected" || state === "visible";
            }
        } catch {
            // Treat an unavailable panel state as inactive.
        }
        return false;
    }

    function openSidebarRow(row: InboxRow, generation: number) {
        if (!sidebarAttentionExpanded || !sidebarAttention.includes(row)) return;
        const context = sidebar;
        if (!context || generation !== sidebarGeneration || !stillRouted(context)) return;
        pendingJump = undefined;
        const outcome = jumpToRow(row, { target: context.target, timeline: Timeline, tabs: Tabs });
        const message = navigationMessage(outcome, (source) =>
            sessionLabel(sidebarNames, source, context.sessionID, "the source conversation"),
        );
        if (outcome.kind === "failed") {
            if (Toast && typeof Toast.Error === "function") Toast.Error(message.text);
            openPanel();
            return;
        }
        if (outcome.kind === "session" && outcome.exactUnavailable && Toast && typeof Toast.Info === "function") {
            Toast.Info(message.text);
        }
        if (row.unread && sidebar === context && sidebarAttention.includes(row) && rowWritable(sidebarView, row))
            afterOpen(context, row, outcome, () => {
                if (sidebar === context && sidebarAttentionExpanded && sidebarAttention.includes(row))
                    sidebarReceipt(row, context, "read");
            });
    }

    function sidebarReceipt(row: InboxRow, context: SidebarContext, op: "read" | "unread") {
        if (!stillRouted(context) || writing || !rowWritable(sidebarView, row)) return;
        if (active?.key === context.key) {
            mutate(row, op);
            return;
        }
        const input = buildChange(context.sessionID, row, op);
        if (!input) return;
        sendSidebarReceipt(context, input, row);
    }

    function sendSidebarReceipt(context: SidebarContext, input: ChangeInput, row?: InboxRow) {
        const token = sidebarRequest;
        task.spawn(async () => {
            if (!stillRouted(context) || token !== sidebarRequest) return;
            try {
                const applied = await change(input, context.target, context.directory);
                if (sidebar !== context || current() !== context.target) return;
                if (!applied) Toast.Info(`Could not mark this item ${input.op}. Refreshing Inbox.`);
                else if (row && input.op === "read") offerUndo(context, row, input.op);
            } catch (e) {
                if (sidebar !== context || current() !== context.target) return;
                Toast.Error(e instanceof Error ? e.message : unavailable);
            }
            hideSidebarDetails();
            changed.Fire();
            if (active?.key === context.key && !writing) load();
            else refreshSidebar(context);
        });
    }

    function sidebarUrgentRow(v: View, row: InboxRow): UiNode {
        const sourceLabel = sessionLabel(sidebarNames, row.source, sidebar?.sessionID ?? "", "source conversation");
        const fullTime = localTime(row.at);
        const timeText = relativeTime(row.at, true);
        const text = previewOf(row) ?? rowKindText(row);
        const accessible = rowAccessible(row, sourceLabel, fullTime);
        const indicator = row.action !== undefined ? "status-warning" : "accent";
        const generation = sidebarGeneration;
        const activate = () => openSidebarRow(row, generation);
        return ui.box(
            { key: `inbox-urgent-item-${row.id}`, role: "listitem", w: "full", h: SIDEBAR_ROW, shrink: false },
            [
                ui.frame(
                    {
                        key: `open-inbox-urgent-${row.id}`,
                        role: "button",
                        label: accessible,
                        help: `${text} · Received ${fullTime}`,
                        focusable: true,
                        w: "full",
                        h: SIDEBAR_ROW,
                        pl: 8,
                        pr: 8,
                        gap: 8,
                        direction: "row",
                        align: "center",
                        radius: 6,
                        hover: "surface-hover",
                        press: "surface-press",
                        cursor: "pointer",
                        hoverGroup: true,
                        keys: ["Enter"],
                        onKey: v.Handler((raw: unknown) => {
                            const event = (raw ?? {}) as UiEvent;
                            if (String(event.keyName ?? "").toLowerCase() === "enter") activate();
                        }),
                        onPress: v.Handler(activate),
                    },
                    [
                        ui.box({ key: "sidebar-urgent-lead", w: 16, h: 16, center: true, shrink: false }, [
                            ui.box({
                                key: "sidebar-urgent-dot",
                                w: 7,
                                h: 7,
                                radius: 3.5,
                                fill: indicator,
                            }),
                        ]),
                        ui.text(text, {
                            key: "sidebar-urgent-title",
                            ...SIDEBAR_LABEL_FONT,
                            color: "text-muted",
                            hoverGroupColor: "text-strong",
                            noWrap: true,
                            truncate: true,
                            grow: 1,
                            shrink: true,
                            dir: "auto",
                        }),
                        ui.text(timeText, {
                            key: "sidebar-urgent-time",
                            ...SIDEBAR_META_FONT,
                            color: "text-faint",
                            noWrap: true,
                            tabular: true,
                            shrink: false,
                        }),
                    ],
                ),
            ],
        );
    }

    function sidebarNode(
        v: View,
        active: boolean,
        count: number,
        attention: readonly InboxRow[],
        attentionCount: number,
    ): UiNode {
        const context = sidebar;
        const generation = sidebarGeneration;
        const expanded = sidebarAttentionExpanded;
        const known = sidebarView?.enabled === true;
        const status = !context
            ? "Open a conversation"
            : sidebarFailed
              ? "Inbox unavailable"
              : !sidebarView
                ? "Loading…"
                : !known
                  ? "Inbox is off here"
                  : "All caught up";
        const label = !context
            ? "Inbox. Open a conversation first."
            : count > 0
              ? `Inbox, ${count} unread. Open Inbox.`
              : "Open Inbox";
        const open = () => {
            if (context && stillRouted(context)) openPanel();
        };
        const children: UiNode[] = [
            ui.icon("notifications", { key: "sidebar-icon", size: 16, color: active ? "icon-strong" : "icon-base" }),
            ui.text("Inbox", {
                key: "sidebar-label",
                size: 13,
                weight: active ? "semibold" : "medium",
                color: "text-strong",
                noWrap: true,
            }),
            ui.spacer({ key: "sidebar-spacer", grow: 1 }),
        ];
        if (count > 0) {
            children.push(
                ui.badge({
                    key: "inbox-sidebar-pill",
                    text: String(count),
                    variant: "accent",
                }),
            );
        }
        const main = ui.frame(
            {
                key: "open-inbox-sidebar",
                role: "button",
                label,
                help: !context ? status : active ? "Inbox is open" : "Open Inbox",
                focusable: !!context,
                w: "full",
                h: 32,
                shrink: false,
                px: 8,
                radius: 6,
                direction: "row",
                align: "center",
                gap: 8,
                selected: active,
                hover: "surface-hover",
                press: "surface-press",
                cursor: context ? "pointer" : "default",
                disabled: !context,
                keys: ["Enter"],
                onKey: v.Handler((raw: unknown) => {
                    const event = (raw ?? {}) as UiEvent;
                    if (String(event.keyName ?? "").toLowerCase() === "enter") open();
                }),
                onPress: v.Handler(open),
            },
            children,
        );
        const nodes: UiNode[] = [main];
        const capped = attentionCount > attention.length;
        const headerLabel =
            `Needs attention, ${known ? itemCount(attentionCount) : status}, ${expanded ? "expanded" : "collapsed"}` +
            (capped && expanded ? `, showing top ${attention.length}` : "");
        const toggleAttention = () => {
            if (generation !== sidebarGeneration || (context && !stillRouted(context))) return;
            setExpanded(!expanded);
            try {
                disclosure?.Set(!expanded);
            } catch {
                // This window still remembers the choice without storage.
            }
        };
        nodes.push(
            ui.frame(
                {
                    key: "inbox-urgent-header",
                    direction: "row",
                    hoverGroup: true,
                    role: "button",
                    focusable: true,
                    hover: "surface-hover",
                    press: "surface-press",
                    cursor: "pointer",
                    keys: ["Enter", " "],
                    onKey: v.Handler((raw: unknown) => {
                        const event = (raw ?? {}) as UiEvent;
                        const key = String(event.keyName ?? "").toLowerCase();
                        if (key === "enter" || key === " ") toggleAttention();
                    }),
                    onPress: v.Handler(toggleAttention),
                    w: "full",
                    h: SIDEBAR_ROW,
                    shrink: false,
                    mt: 8,
                    pl: 8,
                    pr: 4,
                    gap: 4,
                    radius: 6,
                    align: "center",
                    label: headerLabel,
                    help: !expanded
                        ? "Expand Needs attention"
                        : capped
                          ? `Showing the top ${attention.length} of ${attentionCount}. Open Inbox to review all.`
                          : "Collapse Needs attention",
                },
                [
                    ui.icon(expanded ? "chevron-down" : "chevron-right", {
                        key: "inbox-urgent-chevron",
                        size: 12,
                        color: "icon-weaker",
                    }),
                    ui.text("Needs attention", {
                        key: "inbox-urgent-title",
                        ...SIDEBAR_LABEL_FONT,
                        color: "text-faint",
                        hoverGroupColor: "text-muted",
                        noWrap: true,
                        truncate: true,
                        grow: 1,
                        shrink: true,
                    }),
                    known &&
                        ui.badge({
                            key: "inbox-urgent-count",
                            text: String(attentionCount),
                            variant: "subtle",
                            shrink: false,
                        }),
                ],
            ),
        );
        if (expanded) {
            nodes.push(
                ui.col(
                    {
                        key: "inbox-urgent-rows",
                        w: "full",
                        h: SIDEBAR_BODY - SIDEBAR_GAP,
                        shrink: false,
                        mt: SIDEBAR_GAP,
                        gap: SIDEBAR_GAP,
                        role: attention.length ? "list" : "status",
                        label: attention.length ? "Top needs attention items" : status,
                    },
                    attention.length
                        ? attention.map((row) => sidebarUrgentRow(v, row))
                        : [
                              ui.text(status, {
                                  key: "inbox-urgent-status",
                                  ...SIDEBAR_META_FONT,
                                  color: "text-faint",
                                  ml: 24,
                                  mt: 6,
                                  noWrap: true,
                                  truncate: true,
                              }),
                          ],
                ),
            );
        }
        // Sessions mode puts New session/Home/Search/Automations directly
        // below this section. Only a disclosure action may move those rows.
        return ui.col(
            { key: "inbox-sidebar", w: "full", gap: 0, shrink: false, h: SIDEBAR_HEAD + (expanded ? SIDEBAR_BODY : 0) },
            nodes,
        );
    }

    ctx.AddPanel({
        id: panelId,
        title: "Inbox",
        description: "Unread replies and authorized highlights",
        icon: "notifications",
        order: 50,
        onFocus() {
            changed.Fire();
        },
        render(v, props) {
            const target = current();
            const routed = confirmedRoute();
            if (!routed || routed.id !== props.sessionId || (props.directory && props.directory !== routed.directory)) {
                if (active) clearActive();
                return ui.text("Open a conversation to load Inbox.", {
                    key: "inbox-no-route",
                    role: "status",
                    wrap: true,
                });
            }
            const directory = routed.directory ?? "";
            sync(target, props.sessionId, directory);
            return v.Memo(
                "inbox",
                `${target}|${props.sessionId}|${directory}|${filter}|${viewportKey(props)}|${changed.Version()}|${scrolled.Version()}`,
                () => page(v, props.width),
            );
        },
        onClose() {
            if (pendingJump && pendingJump.source !== Sessions.Routed()?.id) pendingJump = undefined;
            request++;
            active = undefined;
            view = undefined;
            catalog = [];
            counts = {};
            loading = false;
            writing = false;
            deferredRefresh = false;
            clearListCache();
            error = "";
            notice = "";
            noticeIsError = false;
            cursorId = "";
            selectedId = "";
            anchor = null;
            if (sidebar && !sidebarView) refreshSidebar(sidebar);
            changed.Fire();
        },
    });

    function viewportKey(props: { width?: number; height?: number; placement?: string; compact?: boolean }): string {
        return `${props.placement ?? ""}|${props.compact ? 1 : 0}|${props.width ?? 0}|${props.height ?? 0}`;
    }

    if (typeof ctx.AddSetting === "function") {
        ctx.AddSetting({
            id: "inbox",
            title: "Inbox",
            description: "Review preferences, reply preview privacy, and conversation subscriptions",
            keywords: "inbox notifications replies preview privacy subscriptions snooze",
            render(v) {
                return ui.button({
                    key: "inbox-settings-open",
                    text: "Open Inbox settings",
                    label: "Open Inbox settings",
                    size: "small",
                    variant: "neutral",
                    onPress: v.Handler(openSettings),
                });
            },
        });
    }

    ctx.AddSettingsPage({
        id: settingsId,
        title: "Inbox",
        description: "Preferences, reply preview privacy and conversation subscriptions",
        icon: "notifications",
        render(v) {
            const target = current();
            const routed = Sessions.Routed();
            if (target && routed?.serverId === target && routed.id && routed.directory)
                sync(target, routed.id, routed.directory);
            else if (active) clearActive();
            return v.Memo(
                "inbox-settings",
                `${target}|${routed?.id ?? ""}|${routed?.directory ?? ""}|${changed.Version()}`,
                () => settingsPage(v),
            );
        },
    });

    ctx.AddSlot?.({
        id: "sidebar",
        at: "sidebar.section",
        order: 50,
        render(v, props) {
            const routed = props && confirmedRoute(props);
            const target = current();
            const sessionID = routed?.id ?? "";
            const directory = routed?.directory ?? "";
            syncSidebar(target, sessionID, directory);
            const isActive = panelIsActive(sessionID);
            const attentionKey = sidebarAttention
                .map((row) => `${row.id}:${row.revision}:${row.unread ? 1 : 0}:${row.action ?? ""}`)
                .join(",");
            return v.Memo(
                "inbox-sidebar",
                `${sidebarGeneration}|${sidebarRequest}|${sidebarUnread}|${sidebarAttentionCount}|${attentionKey}|${isActive ? 1 : 0}|${changed.Version()}`,
                () => sidebarNode(v, isActive, sidebarUnread, sidebarAttention, sidebarAttentionCount),
            );
        },
    });

    ctx.AddCommand({
        id: "show",
        title: "Inbox: Show panel",
        description: "Browse Inbox. Opening a Needs attention row marks that revision read on trusted services.",
        keywords: "inbox unread replies highlights review",
        requiresSession: true,
        run: openPanel,
    });
    ctx.AddCommand({
        id: "settings",
        title: "Inbox: Settings",
        description: "Manage Inbox preferences and conversation subscriptions.",
        keywords: "inbox settings preferences subscriptions snooze",
        requiresSession: true,
        run: openSettings,
    });
    ctx.AddCommand({
        id: "first-unread",
        title: "Inbox: First unread",
        description: "Jump to the first unread item in the open Inbox panel.",
        requiresSession: true,
        run: () => commandJump("first"),
    });
    ctx.AddCommand({
        id: "next-unread",
        title: "Inbox: Next unread",
        description: "Jump to the next unread item in the open Inbox panel.",
        requiresSession: true,
        run: () => commandJump("next"),
    });

    ctx.AddMenuItem({
        menu: "session.row",
        id: "toggle-subscription",
        title: "Inbox: Enable or disable subscription",
        icon: "notifications",
        order: 50,
        when: () => Boolean(view?.subscriptions),
        enabled: () =>
            Boolean(active && view?.subscriptions && view.writable === true && view.unavailable !== true && !writing),
        run: (sessionId) => {
            if (!active || writing) return;
            const sub = view?.subscriptions;
            if (!sub || view?.writable !== true || view.unavailable === true) return;
            const target = sessionId || active.sessionID;
            const op: SubscriptionOp = sub.sessions.includes(target) ? "disable" : "enable";
            mutateSubscription(op, target, sub.revision);
        },
    });
});
