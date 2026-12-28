import { randomUUID } from "node:crypto";
import { MIN_AGE, type Suggestion, type Undo } from "./cleanup.ts";
import type { Plugin } from "@opencode/plugin";
import { formatLocalTime, formatRelativeTime as compactTime, formatSnooze, itemCount, sessionLabel } from "./format.ts";
import { extractPreview } from "./preview.ts";
import type { Change, Filter, Preferences, Query, Review, Row, Subscriptions, View } from "./types.ts";

type Forms = Plugin.Context["session"]["form"];
type CreateInput = Parameters<Forms["create"]>[0];
type FormField = CreateInput["fields"][number];
type FormID = NonNullable<CreateInput["id"]>;

type ChoiceOption = { value: string; label: string; description?: string };
type ActionOp = Change["op"];
type SubscriptionOp = "enable" | "disable";
export type CommandDisplay = {
    /** Complete timestamp override for deterministic tests or custom clients. */
    time?: (ms: number) => string;
    /** Host locale used for default absolute and relative timestamps. */
    locale?: string | readonly string[];
    /** Host IANA time zone used for default absolute timestamps. */
    timeZone?: string;
    /** Clock override. Defaults to Date.now. */
    now?: () => number;
    /** Relative timestamp override used with the default absolute formatter. */
    relative?: (ms: number, now: number) => string;
};
type Shown = { revision: number; edit?: number; hasPreview: boolean };
type Target = Shown & { id: string; position: number; readOnOpen: boolean };
type ReturnPage = { filter: Filter; after?: Boundary };
type Boundary = { direction: "previous" | "next"; id: string };
type Draft =
    | { kind: "status" }
    | { kind: "filter" }
    | { kind: "older"; suggestions: Suggestion[]; page: ReturnPage }
    | {
          kind: "select";
          filter: Filter;
          options: Map<string, Target>;
          links: Map<string, Boundary>;
          page: ReturnPage;
          shortcut?: { value: string; undo?: Undo };
      }
    | {
          kind: "action";
          page: ReturnPage;
          remaining: Target[];
          hasPreview: boolean;
          filter?: Filter;
          itemID: string;
          revision: number;
          edit: number;
          snoozeMinutes: number;
          allowed: Set<ActionOp>;
          writable: boolean;
      }
    | {
          kind: "confirm";
          page: ReturnPage;
          hasPreview: boolean;
          filter?: Filter;
          itemID: string;
          revision: number;
          edit: number;
          snoozeMinutes: number;
          action: ActionOp;
      }
    | { kind: "subscription"; op: SubscriptionOp; revision: string };
type Descriptor = Draft & {
    id: string;
    sessionID: string;
    expiresAt: number;
    handled: boolean;
    timer?: NodeJS.Timeout;
};

export const INBOX_FORM_TTL_MS = 5 * 60 * 1000;
export const INBOX_SNOOZE_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DEFAULT_SNOOZE_MINUTES = 60;
export const INBOX_MAX_OPTIONS = 20;
const PAGE_SIZE = INBOX_MAX_OPTIONS - 2;
export const INBOX_FORM_PREFIX = "frm_inbox_";
const OWN_KIND = "inbox";
const SECOND_MS = 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;
const UNAVAILABLE = "Inbox is unavailable. Try again.";
const BUSY = "A pending request is active in this conversation. Finish or dismiss it before opening Inbox.";
const DISABLED = "Inbox is not enabled for this conversation.";
const EMPTY = "No items in this Inbox view.";
const USAGE =
    "Use /inbox, /inbox older, /inbox filter [view], /inbox first [view], /inbox next [view], /inbox enable, or /inbox disable.";
const FILTERS: readonly Filter[] = ["review", "unread", "actions", "saved", "archived", "snoozed", "all"];
const FILTER_LABELS: Record<Filter, string> = {
    review: "Review",
    unread: "Unread",
    actions: "Open actions",
    saved: "Saved",
    archived: "Archived",
    snoozed: "Snoozed",
    all: "All",
};

/** Format a localized relative timestamp against a supplied clock. */
export function formatRelativeTime(ms: number, now: number, locale?: string | readonly string[]): string {
    if (typeof ms !== "number" || !Number.isFinite(ms) || typeof now !== "number" || !Number.isFinite(now)) return "";
    const diff = ms - now;
    const magnitude = Math.abs(diff);
    let value: number;
    let unit: Intl.RelativeTimeFormatUnit;
    if (magnitude < MINUTE_MS) {
        value = Math.round(diff / SECOND_MS);
        unit = "second";
    } else if (magnitude < HOUR_MS) {
        value = Math.round(diff / MINUTE_MS);
        unit = "minute";
    } else if (magnitude < DAY_MS) {
        value = Math.round(diff / HOUR_MS);
        unit = "hour";
    } else if (magnitude < MONTH_MS) {
        value = Math.round(diff / DAY_MS);
        unit = "day";
    } else if (magnitude < YEAR_MS) {
        value = Math.round(diff / MONTH_MS);
        unit = "month";
    } else {
        value = Math.round(diff / YEAR_MS);
        unit = "year";
    }
    if (value === 0) value = 0;
    try {
        return new Intl.RelativeTimeFormat(locale as string | string[] | undefined, { numeric: "auto" }).format(
            value,
            unit,
        );
    } catch {
        try {
            return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(value, unit);
        } catch {
            return "";
        }
    }
}

class InboxError extends Error {
    override name = "InboxError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return isRecord(value) ? (value as Record<string, unknown>) : undefined;
}

function isFilter(value: string): value is Filter {
    return (FILTERS as readonly string[]).includes(value);
}

function parseFilter(value: string): Filter {
    if (!isFilter(value)) throw new InboxError(USAGE);
    return value;
}

function validEdit(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
}

function parsePreferences(value: unknown): Preferences | undefined {
    if (!isRecord(value)) return undefined;
    if (typeof value.defaultFilter !== "string" || !isFilter(value.defaultFilter)) return undefined;
    if (typeof value.snoozeMinutes !== "number" || !Number.isFinite(value.snoozeMinutes)) return undefined;
    if (value.snoozeMinutes <= 0) return undefined;
    if (typeof value.revision !== "string") return undefined;
    return value as unknown as Preferences;
}

function parseSubscriptions(value: unknown): Subscriptions | undefined {
    if (!isRecord(value) || typeof value.revision !== "string") return undefined;
    if (!Array.isArray(value.sessions) || !value.sessions.every((entry) => typeof entry === "string")) return undefined;
    if (!Array.isArray(value.excluded) || !value.excluded.every((entry) => typeof entry === "string")) return undefined;
    if (typeof value.autoSubscribe !== "boolean") return undefined;
    return value as unknown as Subscriptions;
}

function snoozeMinutesOf(preferences?: Preferences): number {
    const minutes = preferences?.snoozeMinutes;
    return typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_SNOOZE_MINUTES;
}

function parseNames(value: unknown): Record<string, string> | undefined {
    if (!isRecord(value)) return undefined;
    // Null prototype avoids special keys such as __proto__ becoming inherited names.
    const result = Object.create(null) as Record<string, string>;
    for (const [id, raw] of Object.entries(value)) {
        if (!id || typeof raw !== "string") continue;
        const title = raw.trim();
        if (!title) continue;
        result[id] = title;
    }
    return Object.keys(result).length ? result : undefined;
}

function viewQuery(sessionID: string, filter?: Filter): Query {
    return filter === undefined ? { sessionID } : { sessionID, filter };
}

function actionControls(row: Row, snoozeMinutes: number): Array<{ op: ActionOp; label: string; description?: string }> {
    const controls: Array<{ op: ActionOp; label: string; description?: string }> = [
        row.unread ? { op: "read", label: "Mark read" } : { op: "unread", label: "Mark unread" },
        row.saved ? { op: "unsave", label: "Unsave" } : { op: "save", label: "Save" },
        typeof row.snooze === "number" && row.snooze > 0
            ? { op: "unsnooze", label: "Unsnooze" }
            : { op: "snooze", label: `Snooze for ${formatSnooze(snoozeMinutes)}` },
        row.archived
            ? { op: "restore", label: "Restore from archive" }
            : { op: "archive", label: "Archive", description: "Hide this item from Review." },
    ];
    if (row.action === "manual") {
        controls.push({
            op: "resolve",
            label: "Resolve follow-up",
            description: "Close this manual follow-up.",
        });
    }
    if (row.resolved === true && !row.action) {
        controls.push({ op: "reopen", label: "Reopen follow-up", description: "Reopen this manual follow-up." });
    }
    return controls;
}

function kindName(row: Row): string {
    switch (row.kind) {
        case "reply":
            return "Reply";
        case "highlight":
            return "Highlight";
        case "request":
            return "Request";
        default:
            return "Item";
    }
}

function primaryName(row: Row): string {
    if (row.action === "manual" || (row.resolved === true && !row.action)) return "Manual follow-up";
    if (row.action === "permission") return "Permission request";
    if (row.action === "form") return "Form request";
    return kindName(row);
}

function stateName(row: Row): string {
    const parts: string[] = [row.unread ? "Unread" : "Read"];
    if (row.saved) parts.push("Saved");
    if (row.resolved) parts.push("Resolved");
    if (row.archived) parts.push("Archived");
    if (typeof row.snooze === "number" && row.snooze > 0) parts.push("Snoozed");
    return parts.join(" · ");
}

/** Only the authoritative, optional preview supplied on this view row is shown. */
function rowPreview(row: Row): string | undefined {
    const raw = (row as Row & { preview?: unknown }).preview;
    return typeof raw === "string" ? extractPreview(raw) : undefined;
}

function rowTitle(row: Row): string {
    return rowPreview(row) ?? primaryName(row);
}

// Removing a preview doesn't change the item's revision or edit counter.
// Track its presence without retaining a second copy of the excerpt.
function stillShown(row: Row, shown: Shown) {
    return row.revision === shown.revision && row.edit === shown.edit && (!shown.hasPreview || !!rowPreview(row));
}

/**
 * Friendly conversation context for visible rows. Duplicate authoritative names
 * get a neutral ordinal so distinct conversations stay distinguishable without
 * exposing any session ID.
 */
function contextLabels(
    rows: readonly Row[],
    names: Record<string, string> | undefined,
    currentID: string,
): Map<string, string> {
    const sources: string[] = [];
    const base = new Map<string, string>();
    for (const row of rows) {
        if (base.has(row.source)) continue;
        sources.push(row.source);
        base.set(row.source, sessionLabel(names, row.source, currentID));
    }
    const totals = new Map<string, number>();
    for (const source of sources) {
        const label = base.get(source) as string;
        totals.set(label, (totals.get(label) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    const result = new Map<string, string>();
    for (const source of sources) {
        const label = base.get(source) as string;
        const total = totals.get(label) ?? 1;
        if (total > 1) {
            const index = (seen.get(label) ?? 0) + 1;
            seen.set(label, index);
            result.set(source, `${label} (${index} of ${total})`);
        } else {
            result.set(source, label);
        }
    }
    return result;
}

function contextFor(
    rows: readonly Row[],
    names: Record<string, string> | undefined,
    currentID: string,
    source: string,
): string {
    const contexts = contextLabels(rows, names, currentID);
    if (contexts.has(source)) return contexts.get(source) as string;
    return sessionLabel(names, source, currentID);
}

function actionDone(op: ActionOp): string {
    switch (op) {
        case "read":
            return "Marked read.";
        case "unread":
            return "Marked unread.";
        case "resolve":
            return "Follow-up resolved.";
        case "reopen":
            return "Follow-up reopened.";
        case "save":
            return "Saved.";
        case "unsave":
            return "Removed from Saved.";
        case "archive":
            return "Archived.";
        case "restore":
            return "Restored.";
        case "snooze":
            return "Snoozed.";
        case "unsnooze":
            return "Unsnoozed.";
    }
}

function choiceField(key: string, description: string, options: ChoiceOption[]): FormField {
    // The iOS dock shows a non-question field's title *instead of* its description.
    return { key, type: "string", required: true, description, options };
}

function answerString(answer: unknown, key: string): string | undefined {
    if (!isRecord(answer) || !Object.hasOwn(answer, key) || Object.keys(answer).length !== 1) return undefined;
    const value = answer[key];
    return typeof value === "string" ? value : undefined;
}

export async function registerCommands(
    ctx: Plugin.Context,
    review: Review,
    signal: AbortSignal,
    display: CommandDisplay = {},
) {
    if (signal.aborted) return;

    const locale = display.locale;
    const timeZone = display.timeZone;
    const clock = display.now ?? (() => Date.now());
    const customTime = display.time;
    const absoluteTime = (ms: number) => (customTime ? customTime(ms) : formatLocalTime(ms, locale, timeZone));
    const time = (ms: number, current: number = clock()) => {
        const absolute = absoluteTime(ms);
        if (customTime) return absolute;
        const relative = display.relative ? display.relative(ms, current) : formatRelativeTime(ms, current, locale);
        return relative ? `${absolute} (${relative})` : absolute;
    };
    const forms = ctx.session.form;
    const pending = new Map<string, Descriptor>();
    // Keep the most recent receipt through failed refreshes and dismissal.
    // The store independently checks the exact post-archive versions and TTL.
    const undoBySession = new Map<string, { undo: Undo; expiresAt: number }>();
    const cursors = new Map<string, string>();
    const locks = new Map<string, Promise<void>>();
    let generation = 0;
    let disposed = false;
    let disposeCommand: (() => Promise<void> | void) | undefined;
    let disposing: Promise<void> | undefined;

    function clearTimer(entry: Descriptor) {
        if (!entry.timer) return;
        clearTimeout(entry.timer);
        entry.timer = undefined;
    }

    function isOwnForm(form: unknown): boolean {
        if (!isRecord(form)) return false;
        const metadata = form.metadata;
        return (
            isRecord(metadata) &&
            metadata.kind === OWN_KIND &&
            typeof form.id === "string" &&
            form.id.startsWith(INBOX_FORM_PREFIX)
        );
    }

    async function cancelForm(sessionID: string, formID: string) {
        try {
            await forms.cancel({ sessionID, formID: formID as FormID });
        } catch {
            // The form may already be settled, expired, or unreachable.
        }
    }

    function detach(id: string): Descriptor | undefined {
        const entry = pending.get(id);
        if (!entry) return undefined;
        entry.handled = true;
        pending.delete(id);
        clearTimer(entry);
        return entry;
    }

    function arm(entry: Descriptor) {
        clearTimer(entry);
        const schedule = () => {
            if (entry.handled || pending.get(entry.id) !== entry) return;
            const remaining = entry.expiresAt - Date.now();
            if (remaining > 0) {
                entry.timer = setTimeout(schedule, remaining);
                entry.timer.unref?.();
                return;
            }
            entry.handled = true;
            pending.delete(entry.id);
            clearTimer(entry);
            void cancelForm(entry.sessionID, entry.id);
        };
        entry.timer = setTimeout(schedule, Math.max(0, entry.expiresAt - Date.now()));
        entry.timer.unref?.();
    }

    async function lock<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
        const previous = locks.get(sessionID) ?? Promise.resolve();
        const run = previous.then(work, work);
        const settled = run.then(
            () => {},
            () => {},
        );
        locks.set(sessionID, settled);
        void settled.then(() => {
            if (locks.get(sessionID) === settled) locks.delete(sessionID);
        });
        return run;
    }

    // Genuine permissions and unmanaged pending forms at any point while a
    // standalone Inbox form is open. Inbox only ever cancels its own bound form.
    async function cancelOwn(sessionID: string) {
        const entries = [...pending.values()].filter((entry) => entry.sessionID === sessionID);
        for (const entry of entries) detach(entry.id);
        await Promise.all(entries.map((entry) => cancelForm(sessionID, entry.id)));
    }

    // Only this instance's bound Inbox forms can be replaced. A listed form
    // without our in-memory binding is never cancelled just because it carries
    // Inbox-like metadata or a prefix. Any genuine permission or unmanaged form
    // blocks opening Inbox in that session.
    async function prepare(sessionID: string, replaceOwn: boolean): Promise<boolean> {
        let listed: unknown;
        try {
            listed = await forms.list({ sessionID });
        } catch {
            throw new InboxError(UNAVAILABLE);
        }
        if (!Array.isArray(listed)) throw new InboxError(UNAVAILABLE);

        let permissions: unknown;
        try {
            permissions = await ctx.permission.list({
                sessionID: sessionID as Parameters<Plugin.Context["permission"]["list"]>[0]["sessionID"],
            });
        } catch {
            throw new InboxError(UNAVAILABLE);
        }
        if (!Array.isArray(permissions)) throw new InboxError(UNAVAILABLE);
        if (permissions.length > 0) throw new InboxError(BUSY);

        for (const form of listed) {
            const id = isRecord(form) && typeof form.id === "string" ? form.id : "";
            const entry = id ? pending.get(id) : undefined;
            if (!entry || entry.sessionID !== sessionID || !isOwnForm(form)) throw new InboxError(BUSY);
        }

        if (!replaceOwn) {
            if (listed.length > 0) return false;
            if ([...pending.values()].some((entry) => entry.sessionID === sessionID && !entry.handled)) return false;
            return true;
        }

        await cancelOwn(sessionID);
        return true;
    }

    async function stillVisible(sessionID: string, entry: Draft) {
        if (entry.kind === "filter" || entry.kind === "subscription" || entry.kind === "status") return true;
        if (entry.kind === "older")
            return (await review.cleanup?.valid(sessionID, entry.suggestions).catch(() => false)) === true;
        const view = await review.list(viewQuery(sessionID, entry.filter)).catch(() => undefined);
        if (!view?.enabled || view.unavailable) return false;
        if (entry.kind === "select") {
            const visible = new Map(view.rows.map((row) => [row.id, row]));
            return [...entry.options].every(([id, shown]) => {
                const row = visible.get(id);
                return row && stillShown(row, shown);
            });
        }
        const row = view.rows.find((row) => row.id === entry.itemID);
        if (!row || row.revision !== entry.revision || (entry.hasPreview && !rowPreview(row))) return false;
        if (
            entry.kind === "action" &&
            entry.remaining.length &&
            !view.rows.some((r) => r.id === entry.remaining[0].id)
        ) {
            // A filtered-out neighbour must not strand Mark unread. Withdraw
            // the form if its Next label names a source that is no longer visible.
            if (entry.filter === "all") return false;
            const all = await review.list({ sessionID, filter: "all" }).catch(() => undefined);
            if (!all?.enabled || all.unavailable || !all.rows.some((r) => r.id === entry.remaining[0].id)) return false;
        }
        if (entry.kind === "action" && !entry.writable) return true;
        return view.writable === true && row.edit === entry.edit;
    }

    async function openForm(
        sessionID: string,
        title: string,
        field: FormField,
        draft: Draft,
        replaceOwn: boolean,
        snapshot?: number,
        afterOpen?: (entry: Descriptor) => Promise<boolean>,
    ): Promise<boolean> {
        const id = `${INBOX_FORM_PREFIX}${randomUUID()}`;
        const ready = await prepare(sessionID, replaceOwn);
        if (!ready || disposed || signal.aborted) return false;
        // Never publish a stale excerpt, even briefly: the host may retain
        // terminal form details after cancellation.
        // Changes are broadcast across sessions. Retry brief bursts of
        // unrelated writes, but fail closed if we can't get a stable view.
        let checked = snapshot;
        // A private policy file or source access can change during prepare()
        // without a storage event. Always check before publishing excerpts.
        if (draft.kind === "older") checked = -1;
        for (let attempt = 0; checked !== undefined && generation !== checked; attempt++) {
            if (attempt === 3) throw new InboxError(UNAVAILABLE);
            checked = generation;
            if (!(await stillVisible(sessionID, draft))) throw new InboxError(UNAVAILABLE);
            if (disposed || signal.aborted) return false;
        }

        const entry: Descriptor = {
            ...draft,
            id,
            sessionID,
            expiresAt: Date.now() + INBOX_FORM_TTL_MS,
            handled: false,
        };
        pending.set(id, entry);
        arm(entry);
        try {
            await forms.create({
                id: id as FormID,
                sessionID,
                title,
                metadata: { kind: OWN_KIND },
                fields: [field],
            });
        } catch {
            if (pending.get(id) === entry) pending.delete(id);
            clearTimer(entry);
            if (disposed || signal.aborted) return false;
            throw new InboxError("Inbox could not open a form. Try again.");
        }
        if (disposed || signal.aborted || entry.handled || pending.get(id) !== entry) {
            if (pending.get(id) === entry) {
                entry.handled = true;
                pending.delete(id);
                clearTimer(entry);
            }
            await cancelForm(sessionID, id);
            return false;
        }
        if (afterOpen) {
            let accepted = false;
            try {
                accepted = await afterOpen(entry);
            } finally {
                if (!accepted && detach(id)) await cancelForm(sessionID, id);
            }
            return accepted;
        }
        return true;
    }

    async function fetchView(
        sessionID: string,
        filter?: Filter,
        requireEnabled = true,
    ): Promise<{
        snapshot: number;
        enabled: boolean;
        rows: Row[];
        gap: boolean;
        writable: boolean;
        names?: Record<string, string>;
        subscriptions?: Subscriptions;
        preferences?: Preferences;
    }> {
        const snapshot = generation;
        let view: View | undefined;
        try {
            view = await review.list(viewQuery(sessionID, filter));
        } catch {
            throw new InboxError(UNAVAILABLE);
        }
        if (!view || view.unavailable === true || !Array.isArray(view.rows)) throw new InboxError(UNAVAILABLE);
        if (requireEnabled && view.enabled !== true) throw new InboxError(DISABLED);
        const seen = new Set<string>();
        const rows: Row[] = [];
        for (const row of view.rows) {
            if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
            seen.add(row.id);
            rows.push(row);
        }
        return {
            snapshot,
            enabled: view.enabled === true,
            rows,
            gap: view.gap === true,
            writable: view.writable === true,
            names: parseNames(view.names),
            subscriptions: parseSubscriptions(view.subscriptions),
            preferences: parsePreferences(view.preferences),
        };
    }

    function target(row: Row, position: number, writable: boolean): Target {
        return {
            id: row.id,
            position,
            revision: row.revision,
            edit: row.edit,
            hasPreview: !!rowPreview(row),
            readOnOpen: writable && !!review.change && validEdit(row.edit) && row.unread,
        };
    }

    function selectionOptions(
        sessionID: string,
        rows: Row[],
        start: number,
        end: number,
        writable: boolean,
        names?: Record<string, string>,
    ) {
        const options: ChoiceOption[] = [];
        const allowed = new Map<string, Target>();
        const links = new Map<string, Boundary>();
        const current = clock();
        const contexts = contextLabels(rows, names, sessionID);
        for (const row of rows.slice(start, end)) {
            const shown = target(row, start + options.length + 1, writable);
            const context = contexts.get(row.source) ?? sessionLabel(names, row.source, sessionID);
            const state = writable && !validEdit(row.edit) ? `${stateName(row)} · Read-only` : stateName(row);
            const when = customTime ? customTime(row.at) : compactTime(row.at, current, locale, timeZone);
            options.push({
                value: row.id,
                label: `${shown.position}. ${rowTitle(row)}`,
                description: `${state} · ${context} · ${when}`,
            });
            allowed.set(row.id, shown);
        }
        function link(direction: Boundary["direction"], id: string, label: string) {
            let value = `page:${direction}`;
            while (allowed.has(value)) value = `:${value}`;
            links.set(value, { direction, id });
            options.push({ value, label });
        }
        if (start > 0) link("previous", rows[start].id, "Previous page");
        if (end < rows.length) link("next", rows[end - 1].id, "Next page");
        return { options, allowed, links };
    }

    async function openFilterForm(sessionID: string, replaceOwn: boolean): Promise<boolean> {
        const field = choiceField(
            "filter",
            "Choose a view",
            FILTERS.map((value) => ({ value, label: FILTER_LABELS[value] })),
        );
        return openForm(sessionID, "Inbox · Filter", field, { kind: "filter" }, replaceOwn);
    }

    // A thrown command error becomes HTTP 500 on mobile. Show expected states
    // in a standalone form with no action binding or transcript delivery.
    function status(sessionID: string, title: string, description: string, replaceOwn = true) {
        return openForm(
            sessionID,
            title,
            choiceField("status", description, [{ value: "done", label: "Done" }]),
            { kind: "status" },
            replaceOwn,
        );
    }

    async function openSubscriptionForm(sessionID: string, op: SubscriptionOp, replaceOwn: boolean): Promise<boolean> {
        const state = await fetchView(sessionID, undefined, false);
        if (disposed || signal.aborted) return false;
        const enabling = op === "enable";
        const subscribed = state.subscriptions?.sessions.includes(sessionID) ?? state.enabled;
        if (subscribed === enabling)
            return enabling
                ? status(sessionID, "Inbox is already enabled.", "Use /inbox to review new items.", replaceOwn)
                : status(sessionID, "Inbox is already disabled.", "Collection is off here.", replaceOwn);
        if (!state.writable || !state.subscriptions || typeof review.subscription !== "function") {
            return status(
                sessionID,
                "Inbox subscriptions are managed by the server.",
                enabling ? DISABLED : "Inbox remains enabled.",
                replaceOwn,
            );
        }
        const where = sessionLabel(state.names, sessionID, sessionID);
        const field = choiceField(
            "confirm",
            enabling
                ? `Enable catch-up for ${where}? Inbox will collect new replies from this conversation.`
                : `Stop collecting replies from ${where} and remove them from Inbox? The original conversation stays intact.`,
            [
                { value: op, label: enabling ? "Enable catch-up" : "Disable and remove replies" },
                { value: "cancel", label: "Cancel" },
            ],
        );
        return openForm(
            sessionID,
            enabling ? "Inbox · Enable catch-up" : "Inbox · Disable catch-up",
            field,
            { kind: "subscription", op, revision: state.subscriptions.revision },
            replaceOwn,
        );
    }

    async function openSelection(
        sessionID: string,
        filter: Filter | undefined,
        replaceOwn: boolean,
        position?: Boundary,
        feedback?: string,
    ): Promise<boolean> {
        const { enabled, rows, gap, preferences, names, snapshot, writable } = await fetchView(
            sessionID,
            filter,
            false,
        );
        if (disposed || signal.aborted) return false;
        const receipt = undoBySession.get(sessionID);
        if (receipt && (Date.now() >= receipt.expiresAt || !enabled || !writable || !preferences?.previewReplies))
            undoBySession.delete(sessionID);
        const undo = undoBySession.get(sessionID)?.undo;
        // Returning from detail with nothing left needs no Done-only form.
        if (feedback !== undefined && enabled && !rows.length && !undo) return false;
        if (!enabled) return status(sessionID, DISABLED, "Collection is off here.", replaceOwn);
        if (!rows.length && !undo)
            return status(
                sessionID,
                EMPTY,
                gap ? "Capture may be incomplete." : "Use /inbox all to check other views.",
                replaceOwn,
            );
        const shownFilter = filter ?? preferences?.defaultFilter ?? "review";
        const offer =
            undo ||
            (review.cleanup &&
                writable &&
                preferences?.previewReplies &&
                rows.some(
                    (row) =>
                        row.kind === "reply" &&
                        row.preview &&
                        !row.archived &&
                        !row.saved &&
                        !row.snooze &&
                        !row.group &&
                        !row.action &&
                        validEdit(row.edit) &&
                        (!row.unread || row.edit === 0) &&
                        clock() - row.at >= MIN_AGE,
                ));
        const capacity = INBOX_MAX_OPTIONS - (offer ? 1 : 0);
        const pageSize = capacity - 2;
        let start = 0;
        let end = rows.length;
        let detail = gap ? " Capture may be incomplete." : "";
        if (rows.length > capacity) {
            // Navigate relative to an item the user actually saw. New arrivals
            // above it must not push an unseen row past the page boundary.
            if (position) {
                const index = rows.findIndex((row) => row.id === position.id);
                if (index < 0 || (position.direction === "next" ? index === rows.length - 1 : index === 0)) {
                    detail += " List changed. First page.";
                } else if (position.direction === "previous") {
                    end = index;
                    start = Math.max(0, end - pageSize);
                } else {
                    start = index + 1;
                }
            }
            end = Math.min(end, start + pageSize);
            detail += ` ${start + 1}–${end} of ${rows.length}.`;
        }
        const { options, allowed, links } = selectionOptions(sessionID, rows, start, end, writable, names);
        let shortcut;
        if (offer) {
            let value = undo ? "cleanup:undo" : "cleanup:older";
            while (allowed.has(value)) value = `:${value}`;
            shortcut = { value, undo };
            options.unshift({ value, label: undo ? "Undo archive" : "Review older replies" });
            if (!rows.length) options.push({ value: "done", label: "Done" });
        }
        const page: ReturnPage = {
            filter: shownFilter,
            after: start ? { direction: "next", id: rows[start - 1].id } : undefined,
        };
        const prompt = !rows.length
            ? "This view is empty."
            : [...allowed.values()].some((t) => t.readOnOpen)
              ? "Open to mark read."
              : writable && review.change && [...allowed.values()].some((t) => validEdit(t.edit))
                ? "Open an item."
                : "Read-only.";
        const field = choiceField("item", `${feedback ? `${feedback} ` : ""}${prompt}${detail}`, options);
        return openForm(
            sessionID,
            `Inbox · ${FILTER_LABELS[shownFilter]} · ${itemCount(rows.length)}`,
            field,
            { kind: "select", filter: shownFilter, options: allowed, links, page, shortcut },
            replaceOwn,
            snapshot,
        );
    }

    async function openOlder(sessionID: string, page?: ReturnPage) {
        if (!(await prepare(sessionID, !page))) return;
        const state = await fetchView(sessionID, page?.filter, false);
        if (!state.enabled || !state.writable || !review.cleanup)
            return status(
                sessionID,
                "Review older replies",
                "Local cleanup is off here. Use /inbox all to review manually.",
                false,
            );
        if (!state.preferences?.previewReplies)
            return status(
                sessionID,
                "Review older replies",
                "Reply previews are off. Use /inbox all to review manually.",
                false,
            );
        const suggestions = await review.cleanup.suggest(sessionID).catch(() => undefined);
        if (!suggestions)
            return status(
                sessionID,
                "Review older replies",
                "Local review unavailable. Use /inbox all to review manually.",
                false,
            );
        if (!suggestions.length)
            return status(
                sessionID,
                "No archive suggestions",
                "No clear matches in replies at least 14 days old.",
                false,
            );
        const field: FormField = {
            type: "multiselect",
            key: "archive",
            required: true,
            minItems: 1,
            maxItems: suggestions.length,
            description: "Archive selected on submit. Read states stay the same.",
            options: suggestions.map((row, index) => ({
                value: String(index + 1),
                label: `${index + 1}. ${row.preview}`,
                description: `${row.unread ? "Unread" : "Read"} · ${absoluteTime(row.at)}${row.laterReply ? " · Newer reply" : ""}`,
            })),
        };
        return openForm(
            sessionID,
            "Inbox · Review older replies",
            field,
            { kind: "older", suggestions, page: page ?? { filter: state.preferences.defaultFilter } },
            false,
            state.snapshot,
        );
    }

    async function openActionForm(
        view: Awaited<ReturnType<typeof fetchView>>,
        sessionID: string,
        filter: Filter | undefined,
        row: Row,
        replaceOwn: boolean,
        page: ReturnPage,
        remaining: Target[],
        openedFrom?: Descriptor,
    ): Promise<boolean> {
        const { rows, writable: viewWritable, preferences, names, snapshot, gap } = view;
        const edit = validEdit(row.edit) ? row.edit : undefined;
        const snoozeMinutes = snoozeMinutesOf(preferences);
        const writable = viewWritable && edit !== undefined && typeof review.change === "function";
        const receipt = openedFrom && writable && row.unread ? openedFrom : undefined;
        const allowed = new Set<ActionOp>();
        const options: ChoiceOption[] = [];
        if (writable) {
            for (const control of actionControls(receipt ? { ...row, unread: false } : row, snoozeMinutes)) {
                allowed.add(control.op);
                options.push({ value: control.op, label: control.label });
            }
        }
        const navigation: ChoiceOption[] = [{ value: "back", label: `Back to ${FILTER_LABELS[page.filter]}` }];
        const next = remaining[0];
        const following = next && rows.find((r) => r.id === next.id);
        if (following && stillShown(following, next)) {
            navigation.push({
                value: "next",
                label: `Next · ${next.position}. ${primaryName(following)}${next.readOnOpen ? " · Open & mark read" : ""}`,
                description: `${contextFor(rows, names, sessionID, following.source)} · ${time(following.at)}`,
            });
        } else {
            remaining = [];
        }
        options.splice(writable ? 1 : 0, 0, ...navigation);
        options.push({ value: "done", label: "Done" });

        const context = contextFor(rows, names, sessionID, row.source);
        let description = `${rowPreview(row) ? `${rowTitle(row)}\n` : ""}${context} · ${time(row.at)}`;
        if (row.action === "permission" || row.action === "form")
            description += "\nAnswer this request in its source conversation.";
        if (!writable) description += "\nInbox is read-only here.";
        if (gap) description += "\nCapture may be incomplete.";

        const field = choiceField("action", description, options);
        return openForm(
            sessionID,
            `Inbox · ${primaryName(row)}`,
            field,
            {
                kind: "action",
                page,
                remaining,
                hasPreview: !!rowPreview(row),
                filter,
                itemID: row.id,
                revision: row.revision,
                edit: edit ?? -1,
                snoozeMinutes,
                allowed,
                writable,
            },
            replaceOwn,
            snapshot,
            receipt ? (detail) => acknowledgeOpen(receipt, detail) : undefined,
        );
    }

    // The submitted item choice is the viewing signal. Creating a form by
    // itself (including /inbox first or next) never authorizes a receipt.
    // Wait for the detail to open successfully before committing the read.
    async function acknowledgeOpen(selection: Descriptor, detail: Descriptor) {
        if (detail.kind !== "action" || !review.change || !validEntry(selection)) return false;
        const { sessionID, itemID, revision, edit } = detail;
        if (!(await stillVisible(sessionID, detail))) return false;
        if (!validEntry(selection) || !validEntry(detail) || pending.get(detail.id) !== detail) return false;
        const applied = await review.change(
            sessionID,
            { id: itemID, revision, edit, op: "read" },
            selection.expiresAt,
            async () => {
                // Replies and dismissals can queue behind this very event. Ask the
                // host again after waiting for the store and source access checks.
                const [listed, permissions] = await Promise.all([
                    forms.list({ sessionID }),
                    ctx.permission.list({
                        sessionID: sessionID as Parameters<Plugin.Context["permission"]["list"]>[0]["sessionID"],
                    }),
                ]);
                if (
                    !Array.isArray(listed) ||
                    !Array.isArray(permissions) ||
                    permissions.length ||
                    listed.some((form) => form.id !== detail.id || form.sessionID !== sessionID || !isOwnForm(form))
                )
                    return false;
                const form = await forms.get({ sessionID, formID: detail.id as FormID });
                return (
                    form.id === detail.id &&
                    form.sessionID === sessionID &&
                    isOwnForm(form) &&
                    (form.state.status === "pending" || form.state.status === "answered") &&
                    validEntry(selection) &&
                    validEntry(detail) &&
                    pending.get(detail.id) === detail
                );
            },
        );
        if (!applied) return false;
        // changeItem increments edit exactly once. Never adopt a later edit
        // from a fresh list: it might already include somebody else's undo.
        // Read items may have left Review/Unread. Back keeps the source view.
        detail.edit = edit + 1;
        detail.filter = "all";
        return true;
    }

    async function openConfirmForm(
        snapshot: number,
        sessionID: string,
        filter: Filter | undefined,
        row: Row,
        rows: readonly Row[],
        snoozeMinutes: number,
        action: ActionOp,
        names: Record<string, string> | undefined,
        replaceOwn: boolean,
        page: ReturnPage,
    ): Promise<boolean> {
        if (!validEdit(row.edit)) return false;
        const control = actionControls(row, snoozeMinutes).find((candidate) => candidate.op === action);
        if (!control) return false;
        const label = control.label;
        const requestNote =
            row.action === "permission" || row.action === "form" ? " This does not answer the request." : "";
        const context = contextFor(rows, names, sessionID, row.source);
        const description = `${rowTitle(row)} · ${context} · ${time(row.at)}\n${control?.description ?? ""}${requestNote}`;
        const field = choiceField("confirm", description, [
            { value: "confirm", label },
            { value: "cancel", label: "Cancel" },
        ]);
        return openForm(
            sessionID,
            `Inbox · ${label}?`,
            field,
            {
                kind: "confirm",
                page,
                hasPreview: !!rowPreview(row),
                filter,
                itemID: row.id,
                revision: row.revision,
                edit: row.edit,
                snoozeMinutes,
                action,
            },
            replaceOwn,
            snapshot,
        );
    }

    function validEntry(entry: Descriptor): boolean {
        return !disposed && !signal.aborted && Date.now() < entry.expiresAt;
    }

    async function handleReply(entry: Descriptor, answer: unknown) {
        if (!validEntry(entry)) return;
        if (entry.kind === "action" && answerString(answer, "action") === "back") {
            await openSelection(entry.sessionID, entry.page.filter, false, entry.page.after, "");
            return;
        }
        if (entry.kind === "status") return;
        if (entry.kind === "older") {
            if (
                !review.cleanup ||
                !isRecord(answer) ||
                !Object.hasOwn(answer, "archive") ||
                Object.keys(answer).length !== 1
            )
                return;
            const choices = answer.archive;
            if (!Array.isArray(choices) || !choices.length || choices.length > entry.suggestions.length) return;
            const selected = entry.suggestions.filter((_, index) => choices.includes(String(index + 1)));
            if (selected.length !== choices.length || !(await prepare(entry.sessionID, false))) return;
            const undo = await review.cleanup
                .archive(entry.sessionID, selected, entry.expiresAt, () => prepare(entry.sessionID, false))
                .catch(() => undefined);
            if (!undo)
                return status(
                    entry.sessionID,
                    "Archive unavailable",
                    "Reopen /inbox older to check the latest items.",
                    false,
                );
            undoBySession.delete(entry.sessionID);
            if (undoBySession.size >= 8) undoBySession.delete(undoBySession.keys().next().value!);
            undoBySession.set(entry.sessionID, { undo, expiresAt: Date.now() + INBOX_FORM_TTL_MS });
            await openSelection(
                entry.sessionID,
                entry.page.filter,
                false,
                entry.page.after,
                `Archived ${itemCount(selected.length)}.`,
            );
            return;
        }

        if (entry.kind === "filter") {
            const filter = answerString(answer, "filter");
            if (!filter || !isFilter(filter)) return;
            await openSelection(entry.sessionID, filter, false);
            return;
        }

        if (entry.kind === "subscription") {
            const confirm = answerString(answer, "confirm");
            if (confirm !== entry.op) return;
            if (!validEntry(entry)) return;
            const subscribe = review.subscription;
            if (typeof subscribe !== "function") return;
            const state = await fetchView(entry.sessionID, undefined, false);
            if (!state.writable || !state.subscriptions) return;
            if (state.subscriptions.revision !== entry.revision) {
                await status(
                    entry.sessionID,
                    "Inbox · Subscription not changed",
                    "Nothing changed. Subscription settings updated before you submitted; reopen /inbox and try again.",
                    false,
                );
                return;
            }
            if (!validEntry(entry)) return;
            let applied = false;
            try {
                applied = await subscribe.call(
                    review,
                    { sessionID: entry.sessionID, revision: entry.revision, op: entry.op },
                    entry.expiresAt,
                );
            } catch {
                // The confirmation form is settled; report the safe result below.
            }
            await status(
                entry.sessionID,
                applied ? "Inbox · Subscription updated" : "Inbox · Subscription not changed",
                applied
                    ? entry.op === "enable"
                        ? "Catch-up is now enabled for this conversation."
                        : "Catch-up is now disabled and its collected replies were removed. The original conversation stays intact."
                    : "Nothing changed. Subscription settings may have updated; reopen /inbox and check before trying again.",
                false,
            );
            return;
        }

        if (entry.kind === "select" || (entry.kind === "action" && answerString(answer, "action") === "next")) {
            const itemID = entry.kind === "select" ? answerString(answer, "item") : entry.remaining[0]?.id;
            if (!itemID) return;
            if (entry.kind === "select" && entry.shortcut?.value === itemID) {
                if (!entry.shortcut.undo) return openOlder(entry.sessionID, entry.page);
                if (!(await prepare(entry.sessionID, false))) return;
                const receipt = undoBySession.get(entry.sessionID);
                if (receipt?.undo !== entry.shortcut.undo) return;
                const restored = await receipt
                    .undo(entry.sessionID, Math.min(entry.expiresAt, receipt.expiresAt), () =>
                        prepare(entry.sessionID, false),
                    )
                    .catch(() => false);
                if (!restored)
                    return status(
                        entry.sessionID,
                        "Undo unavailable",
                        "Reopen /inbox to retry or use Restore in /inbox archived.",
                        false,
                    );
                undoBySession.delete(entry.sessionID);
                await openSelection(entry.sessionID, entry.page.filter, false, entry.page.after, "Archive undone.");
                return;
            }
            const link = entry.kind === "select" && entry.links.get(itemID);
            if (link) {
                await openSelection(entry.sessionID, entry.filter, false, link);
                return;
            }
            // Follow only the submitted page's original order. Reading can
            // reorder All or remove a row; arrivals must never inherit Next.
            const targets = entry.kind === "select" ? [...entry.options.values()] : entry.remaining;
            const index = targets.findIndex((target) => target.id === itemID);
            if (index < 0) return;
            const shown = targets[index];
            const view = await fetchView(entry.sessionID, entry.page.filter);
            if (!validEntry(entry)) return;
            const row = view.rows.find((candidate) => candidate.id === itemID);
            if (
                !row ||
                !stillShown(row, shown) ||
                target(row, shown.position, view.writable).readOnOpen !== shown.readOnOpen
            )
                return;
            await openActionForm(
                view,
                entry.sessionID,
                entry.page.filter,
                row,
                false,
                entry.page,
                targets.slice(index + 1),
                shown.readOnOpen ? entry : undefined,
            );
            return;
        }

        const action =
            entry.kind === "action"
                ? entry.writable && [...entry.allowed].find((op) => op === answerString(answer, "action"))
                : answerString(answer, "confirm") === "confirm" && entry.action;
        if (!action || !validEntry(entry)) return;
        const apply = review.change;
        if (typeof apply !== "function") return;

        const { rows, writable: viewWritable, names, snapshot } = await fetchView(entry.sessionID, entry.filter);
        const row = rows.find((candidate) => candidate.id === entry.itemID);
        if (!row) return;
        if (!validEdit(row.edit) || row.edit !== entry.edit) return;
        if (!stillShown(row, entry)) return;
        if (!viewWritable || !actionControls(row, entry.snoozeMinutes).some((control) => control.op === action)) return;
        if (!validEntry(entry)) return;
        if (entry.kind === "action" && (action === "archive" || action === "resolve" || action === "reopen")) {
            await openConfirmForm(
                snapshot,
                entry.sessionID,
                entry.filter,
                row,
                rows,
                entry.snoozeMinutes,
                action,
                names,
                false,
                entry.page,
            );
            return;
        }

        const change: Change = {
            id: entry.itemID,
            revision: entry.revision,
            edit: entry.edit,
            op: action,
        };
        let until: number | undefined;
        if (action === "snooze") {
            until = Date.now() + entry.snoozeMinutes * MINUTE_MS;
            change.until = until;
        }
        let applied = false;
        let failed = false;
        try {
            applied = await apply.call(review, entry.sessionID, change, entry.expiresAt);
        } catch {
            failed = true;
        }
        if (!applied) {
            if (!disposed && !signal.aborted)
                await status(
                    entry.sessionID,
                    "Inbox · Not updated",
                    failed
                        ? "Inbox could not save that change. Nothing was changed. Reopen /inbox to retry."
                        : "That item changed before the action could be saved. Nothing was changed. Reopen /inbox to refresh.",
                    false,
                );
            return;
        }
        const feedback = actionDone(action) + (until === undefined ? "" : ` Until ${time(until)}.`);
        await openSelection(entry.sessionID, entry.page.filter, false, entry.page.after, feedback);
    }

    async function onReply(id: string, sessionID: string, answer: unknown) {
        const entry = pending.get(id);
        if (!entry || entry.sessionID !== sessionID) return;
        detach(id);
        if (!validEntry(entry)) return;
        try {
            await lock(sessionID, async () => {
                if (!validEntry(entry)) return;
                await handleReply(entry, answer);
            });
        } catch {
            // Keep the watcher alive; expired or failed follow-ups leave state untouched.
        }
    }

    function onCancel(id: string, sessionID: string) {
        const entry = pending.get(id);
        if (!entry || entry.sessionID !== sessionID) return;
        detach(id);
    }

    async function onDeleted(sessionID: string) {
        try {
            await lock(sessionID, async () => {
                for (const key of cursors.keys()) {
                    if (key.startsWith(`${sessionID}\0`)) cursors.delete(key);
                }
                undoBySession.delete(sessionID);
                await cancelOwn(sessionID);
            });
        } catch {
            // Deletion cleanup is best effort.
        }
    }

    async function cleanupAll() {
        const entries = [...pending.values()];
        cursors.clear();
        undoBySession.clear();
        for (const entry of entries) detach(entry.id);
        await Promise.all(entries.map((entry) => cancelForm(entry.sessionID, entry.id)));
    }

    async function finishDispose() {
        const dispose = disposeCommand;
        disposeCommand = undefined;
        if (!dispose) return;
        try {
            await dispose();
        } catch {
            // Registration may already be gone during shutdown.
        }
    }

    function shutdown(): Promise<void> {
        if (disposing) return disposing;
        disposed = true;
        signal.removeEventListener("abort", onAbort);
        disposing = Promise.all([cleanupAll(), finishDispose()]).then(() => {});
        return disposing;
    }

    const onAbort = () => {
        void shutdown();
    };

    async function execute(input: { sessionID: string; prompt: { text: string } }): Promise<void> {
        try {
            if (disposed || signal.aborted) throw new InboxError(UNAVAILABLE);
            const sessionID = typeof input?.sessionID === "string" ? input.sessionID : "";
            if (!sessionID) throw new InboxError("Open a session before using /inbox.");
            const text = typeof input?.prompt?.text === "string" ? input.prompt.text.trim() : "";
            const parts = text ? text.toLowerCase().split(/\s+/) : [];
            if (text.toLowerCase() === "older") {
                await lock(sessionID, () => openOlder(sessionID));
                return;
            }
            if (parts[0] === "enable" || parts[0] === "disable") {
                if (parts.length !== 1) throw new InboxError(USAGE);
                const op: SubscriptionOp = parts[0];
                await lock(sessionID, async () => {
                    if (disposed || signal.aborted) throw new InboxError(UNAVAILABLE);
                    await openSubscriptionForm(sessionID, op, true);
                });
                return;
            }
            let mode: "select" | "filter" | "first" | "next" = "select";
            let filter: Filter | undefined;
            if (parts.length > 2) throw new InboxError(USAGE);
            if (parts.length) {
                const [verb, arg] = parts;
                if (verb === "filter") {
                    mode = "filter";
                    if (arg !== undefined) filter = parseFilter(arg);
                } else if (verb === "first" || verb === "next") {
                    mode = verb;
                    if (arg !== undefined) filter = parseFilter(arg);
                } else {
                    filter = parseFilter(verb);
                    if (arg !== undefined) throw new InboxError(USAGE);
                }
            }

            await lock(sessionID, async () => {
                if (disposed || signal.aborted) throw new InboxError(UNAVAILABLE);
                if (mode === "filter") {
                    if (parts.length === 1) await openFilterForm(sessionID, true);
                    else await openSelection(sessionID, filter, true);
                    return;
                }
                if (mode === "select") {
                    await openSelection(sessionID, filter, true);
                    return;
                }
                const view = await fetchView(sessionID, filter, false);
                const { enabled, rows, writable, preferences } = view;
                if (!enabled || !rows.length) {
                    await status(
                        sessionID,
                        enabled ? EMPTY : DISABLED,
                        enabled
                            ? "No changes were made. Use /inbox all to check other views."
                            : "No changes were made.",
                    );
                    return;
                }
                const key = `${sessionID}\0${filter ?? "\0default"}`;
                let index = 0;
                if (mode === "next") {
                    const last = cursors.get(key);
                    const found = last === undefined ? -1 : rows.findIndex((row) => row.id === last);
                    index = found >= 0 ? (found + 1) % rows.length : 0;
                }
                const row = rows[index];
                if (!row) return;
                const opened = await openActionForm(
                    view,
                    sessionID,
                    filter,
                    row,
                    true,
                    { filter: filter ?? preferences?.defaultFilter ?? "review" },
                    rows
                        .slice(index + 1, index + PAGE_SIZE)
                        .map((next, offset) => target(next, index + offset + 2, writable)),
                );
                if (!opened) throw new InboxError(disposed || signal.aborted ? UNAVAILABLE : BUSY);
                cursors.set(key, row.id);
            });
        } catch (error) {
            if (error instanceof InboxError) {
                if (error.message === BUSY) return;
                if (
                    (error.message === USAGE || error.message === UNAVAILABLE) &&
                    input.sessionID &&
                    !disposed &&
                    !signal.aborted
                ) {
                    await lock(input.sessionID, () =>
                        status(
                            input.sessionID,
                            error.message === USAGE ? "Inbox commands" : "Inbox is unavailable",
                            error.message === USAGE
                                ? `No changes were made. ${USAGE}`
                                : "No changes were made. Try again when the server is reachable.",
                        ),
                    );
                    return;
                }
                throw error;
            }
            if (input.sessionID && !disposed && !signal.aborted) {
                await lock(input.sessionID, () =>
                    status(
                        input.sessionID,
                        "Inbox is unavailable",
                        "No changes were made. Try again when the server is reachable.",
                    ),
                );
                return;
            }
            throw new InboxError(UNAVAILABLE);
        }
    }

    async function watch() {
        try {
            const events = ctx.event.subscribe({
                types: ["form.created", "form.replied", "form.cancelled", "permission.asked", "session.deleted"],
                signal,
            });
            for await (const event of events) {
                if (disposed || signal.aborted) break;
                const payload = asRecord(event);
                if (!payload) continue;
                const type = payload.type;
                const data = asRecord(payload.data);
                if (!data) continue;
                if (type === "form.replied") {
                    const id = data.id;
                    const sessionID = data.sessionID;
                    if (typeof id === "string" && typeof sessionID === "string") {
                        await onReply(id, sessionID, data.answer);
                    }
                } else if (type === "form.cancelled") {
                    const id = data.id;
                    const sessionID = data.sessionID;
                    if (typeof id === "string" && typeof sessionID === "string") onCancel(id, sessionID);
                } else if (type === "session.deleted") {
                    const sessionID = data.sessionID;
                    if (typeof sessionID === "string") await onDeleted(sessionID);
                } else if (type === "permission.asked") {
                    const sessionID = data.sessionID;
                    if (typeof sessionID === "string") await cancelOwn(sessionID);
                } else if (type === "form.created") {
                    const form = asRecord(data.form);
                    if (!form) continue;
                    const id = form.id;
                    const sessionID = form.sessionID;
                    if (typeof id !== "string" || typeof sessionID !== "string") continue;
                    const own = pending.get(id);
                    if (own && own.sessionID === sessionID) continue;
                    await cancelOwn(sessionID);
                }
            }
        } catch {
            // The stream may close during shutdown or transport loss.
        }
        if (!disposed && !signal.aborted) void shutdown();
    }

    signal.addEventListener("abort", onAbort, { once: true });
    void watch();
    try {
        const registration = await ctx.command.transform((editor) => {
            editor.add({
                name: "inbox",
                description: "Review Inbox replies, filter views, manage previews and subscriptions",
                execute,
            });
        });
        if (registration && typeof registration.dispose === "function") {
            disposeCommand = () => registration.dispose();
        }
    } catch (error) {
        await shutdown();
        throw error;
    }
    if (disposed || signal.aborted) {
        await finishDispose();
        await shutdown();
    }
    // Called after a durable change, outside the store lock. Never keep
    // references to a revoked source in a coordinator's open form.
    return async () => {
        generation++;
        await Promise.all(
            Array.from(pending.values(), (entry) =>
                lock(entry.sessionID, async () => {
                    if (entry.handled) return;
                    const { sessionID } = entry;
                    if (await stillVisible(sessionID, entry)) return;
                    if (detach(entry.id)) await cancelForm(sessionID, entry.id);
                }),
            ),
        );
    };
}
