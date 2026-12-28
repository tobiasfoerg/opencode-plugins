import { validPreview } from "./preview.ts";
import { forgetActivity, recordActivity } from "./retention.ts";
import type { Change, Entry, Filter, Item, Row, State } from "./types.ts";

/** Identity for one source event. JSON tuple avoids delimiter collisions. */
export function eventKey(source: string, event: string): string {
    return JSON.stringify([source, event]);
}

/**
 * Pure state transitions for Inbox attention.
 *
 * - `versions[eventKey]` is the accepted version. A negative value is a
 *   tombstone recording the retracted version; later puts must be newer.
 * - Entries that share a source message id (reply plus highlight) live in one
 *   item. Other entries with the same `work` stay separate items and only share
 *   an opaque `group` label.
 * - `pending` belongs to the handoff layer and is never touched here.
 * - Personal receipt clocks use a separate namespace from source events.
 */

function isVersion(value: number): boolean {
    return Number.isSafeInteger(value) && value > 0;
}

type PreviewEntry = Entry & { preview?: string };

function copyEntry(entry: Entry): PreviewEntry {
    const copy: PreviewEntry = {
        source: entry.source,
        event: entry.event,
        version: entry.version,
        at: entry.at,
        kind: entry.kind,
    };
    if (entry.message !== undefined) copy.message = entry.message;
    if (entry.work !== undefined) copy.work = entry.work;
    if (entry.text !== undefined) copy.text = entry.text;
    const preview = (entry as PreviewEntry).preview;
    if (entry.kind === "reply" && validPreview(preview)) copy.preview = preview;
    if (entry.resolved && !entry.action) copy.resolved = true;
    if (entry.action !== undefined) {
        copy.action =
            entry.action.kind === "manual" ? { kind: "manual" } : { kind: entry.action.kind, id: entry.action.id };
    }
    return copy;
}

/** The source message reference carried by a reply or highlight. */
function messageOf(entry: Entry): string | undefined {
    if (entry.message !== undefined && entry.message.length > 0) return entry.message;
    if (entry.event.startsWith("reply:")) {
        const id = entry.event.slice("reply:".length);
        if (id.length > 0) return id;
    }
    return undefined;
}

function workOf(entry: Entry): string | undefined {
    return entry.work !== undefined && entry.work.length > 0 ? entry.work : undefined;
}

function itemWork(item: Item): string | undefined {
    for (let index = item.entries.length - 1; index >= 0; index--) {
        const work = workOf(item.entries[index]);
        if (work !== undefined) return work;
    }
    return undefined;
}

function isBlocking(entry: Entry): boolean {
    return entry.kind === "request" && (entry.action?.kind === "permission" || entry.action?.kind === "form");
}

/** New material content for a group restores every archived item in that group. */
function restoreGroup(state: State, item: Item): void {
    item.archived = false;
    const group = itemWork(item);
    if (group === undefined) return;
    for (const other of state.items) {
        if (other !== item && other.archived && itemWork(other) === group) {
            other.archived = false;
            other.edit = (other.edit ?? 0) + 1;
        }
    }
}

function findItemWithEvent(state: State, key: string): Item | undefined {
    for (const item of state.items) {
        if (item.entries.some((entry) => eventKey(entry.source, entry.event) === key)) return item;
    }
    return undefined;
}

export function put(state: State, entry: Entry): boolean {
    if (!isVersion(entry.version)) return false;
    const key = eventKey(entry.source, entry.event);
    const seen = state.versions[key];
    if (seen !== undefined && entry.version <= Math.abs(seen)) return false;

    const copy = copyEntry(entry);
    let item = findItemWithEvent(state, key);
    const message = messageOf(copy);
    if (item === undefined && copy.kind !== "request" && message) {
        item = state.items.find((candidate) =>
            candidate.entries.some((e) => e.kind !== "request" && e.source === copy.source && messageOf(e) === message),
        );
    }

    if (item === undefined) {
        item = {
            // Never reuse a receipt target after a retraction and resubmission.
            id: `item_${++state.sequence}`,
            revision: 1,
            entries: [copy],
            read: 0,
            saved: false,
            archived: false,
            snooze: 0,
        };
        state.items.push(item);
        state.versions[key] = copy.version;
        restoreGroup(state, item);
        return true;
    }

    forgetActivity(state, item);
    const existing = item.entries.find((candidate) => eventKey(candidate.source, candidate.event) === key);
    if (existing === undefined) item.entries.push(copy);
    else item.entries[item.entries.indexOf(existing)] = copy;

    item.revision += 1;
    state.versions[key] = copy.version;
    restoreGroup(state, item);
    if (isBlocking(copy)) item.snooze = 0;
    return true;
}

export function remove(state: State, predicate: (entry: Entry) => boolean): boolean {
    let changed = false;
    const remaining: Item[] = [];

    for (const item of state.items) {
        const kept = item.entries.filter((entry) => !predicate(entry));
        if (kept.length === item.entries.length) {
            remaining.push(item);
            continue;
        }
        changed = true;
        forgetActivity(state, item);
        for (const entry of item.entries) {
            if (kept.includes(entry)) continue;
            const key = eventKey(entry.source, entry.event);
            const current = Math.max(Math.abs(state.versions[key] ?? 0), entry.version);
            state.versions[key] = -current;
        }
        if (kept.length === 0) continue;
        item.entries = kept;
        item.revision += 1;
        remaining.push(item);
    }

    if (!changed) return false;
    state.items = remaining;
    return true;
}

export function changeItem(state: State, item: Item, change: Change, now: number): boolean {
    const edit = item.edit ?? 0;
    if (change.edit !== undefined && (change.edit !== edit || change.revision !== item.revision)) return false;
    if (!apply(item, change, now)) return false;
    item.edit = edit + 1;
    recordActivity(state, item, now);
    return true;
}

export function change(state: State, change: Change, now: number): boolean {
    const item = state.items.find((candidate) => candidate.id === change.id);
    if (item === undefined) return false;
    return changeItem(state, item, change, now);
}

function apply(item: Item, change: Change, now: number) {
    if (!Number.isInteger(change.revision) || change.revision < 1) return false;

    if (change.op === "read") {
        if (change.revision > item.revision) return false;
        // A stale receipt acknowledges only the revision it was shown.
        if (item.read >= change.revision) return false;
        item.read = change.revision;
        return true;
    }

    // Every other mutation is bound to the exact revision the user saw.
    if (change.revision !== item.revision) return false;

    switch (change.op) {
        case "unread":
            if (item.read < item.revision) return false;
            item.read = 0;
            return true;
        case "resolve": {
            let resolved = false;
            for (const entry of item.entries) {
                // Source requests only settle through source removal; never here.
                if (entry.action?.kind !== "manual") continue;
                delete entry.action;
                entry.resolved = true;
                resolved = true;
            }
            return resolved;
        }
        case "reopen": {
            if (item.entries.some((e) => e.action)) return false;
            const closed = item.entries.filter((e) => e.resolved);
            for (const entry of closed) {
                delete entry.resolved;
                entry.action = { kind: "manual" };
            }
            return closed.length > 0;
        }
        case "save":
            if (item.saved) return false;
            item.saved = true;
            return true;
        case "unsave":
            if (!item.saved) return false;
            item.saved = false;
            return true;
        case "archive":
            if (item.archived) return false;
            item.archived = true;
            return true;
        case "restore":
            if (!item.archived) return false;
            item.archived = false;
            return true;
        case "snooze": {
            const until = change.until;
            if (until === undefined || !Number.isFinite(until)) return false;
            if (until <= now || item.snooze === until) return false;
            item.snooze = until;
            return true;
        }
        case "unsnooze":
            if (item.snooze === 0 || item.snooze <= now) return false;
            item.snooze = 0;
            return true;
        default:
            return false;
    }
}

function entryScore(entry: Entry): number {
    if (entry.action !== undefined) return entry.action.kind === "manual" ? 4 : 5;
    if (entry.kind === "highlight") return 3;
    if (entry.kind === "reply") return 2;
    return 1;
}

function representative(item: Item): Entry {
    let best = item.entries[0];
    let bestScore = entryScore(best);
    for (const entry of item.entries) {
        const score = entryScore(entry);
        if (score > bestScore || (score === bestScore && entry.at >= best.at)) {
            best = entry;
            bestScore = score;
        }
    }
    return best;
}

function matches(row: Row, snoozed: boolean, filter: Filter): boolean {
    switch (filter) {
        case "all":
            return true;
        case "review":
            return !row.archived && !snoozed && (row.action !== undefined || (row.unread && row.resolved !== true));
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

function section(row: Row): number {
    if (row.action !== undefined) return 0;
    if (row.kind === "highlight") return 1;
    if (row.unread) return 2;
    return 3;
}

export function rows(state: State, filter: Filter, now: number, writable = false): Row[] {
    const result: Row[] = [];

    for (const item of state.items) {
        if (item.entries.length === 0) continue;
        const chosen = representative(item);
        const snoozed = item.snooze > now;

        let at = chosen.at;
        for (const entry of item.entries) if (entry.at > at) at = entry.at;

        const row: Row & { preview?: string } = {
            id: item.id,
            ...(writable ? { edit: item.edit ?? 0 } : {}),
            revision: item.revision,
            source: chosen.source,
            at,
            kind: chosen.kind,
            unread: item.read < item.revision,
            saved: item.saved,
            archived: item.archived,
            snooze: snoozed ? item.snooze : 0,
        };
        const message = messageOf(chosen);
        if (message !== undefined) row.message = message;
        const preview = (chosen as PreviewEntry).preview;
        if (chosen.kind === "reply" && validPreview(preview)) row.preview = preview;
        if (chosen.action !== undefined) row.action = chosen.action.kind;
        else if (item.entries.some((e) => e.resolved)) row.resolved = true;
        const group = itemWork(item);
        if (group !== undefined) row.group = group;
        // Deliberately project metadata only. Entry.text never reaches a row.
        if (matches(row, snoozed, filter)) result.push(row);
    }

    result.sort((a, b) => {
        const bySection = section(a) - section(b);
        if (bySection !== 0) return bySection;
        if (a.at !== b.at) return b.at - a.at;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return result;
}
