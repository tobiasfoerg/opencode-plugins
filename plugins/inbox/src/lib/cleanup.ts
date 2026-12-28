import { createHash } from "node:crypto";
import { changeItem } from "./attention.ts";
import type { DecisionModel } from "./decision.ts";
import { extractPreview, validPreview } from "./preview.ts";
import type { Item, State, Store } from "./types.ts";

const DAY = 86_400_000;
export const MIN_AGE = 14 * DAY;
const LIMIT = 10;
const TTL = 5 * 60_000;

export type Suggestion = Readonly<{
    id: string;
    revision: number;
    edit: number;
    preview: string;
    at: number;
    unread: boolean;
    laterReply: boolean;
}>;

// Host checks must not re-enter storage. Only the server command owns these
// capabilities; no caller-provided item IDs or classifier verdicts via RPC.
type Ready = () => Promise<boolean>;
export type Undo = (sessionID: string, expiresAt: number, ready?: Ready) => Promise<boolean>;
export type Cleanup = {
    suggest(sessionID: string): Promise<Suggestion[] | undefined>;
    valid(sessionID: string, suggestions: Suggestion[]): Promise<boolean>;
    archive(sessionID: string, selected: Suggestion[], expiresAt: number, ready?: Ready): Promise<Undo | undefined>;
};

function ordinary(item: Item, id: string) {
    const [entry] = item.entries;
    return (
        item.entries.length === 1 &&
        entry.source === id &&
        entry.kind === "reply" &&
        entry.message &&
        entry.event === `reply:${entry.message}` &&
        entry.work === undefined &&
        entry.action === undefined &&
        entry.resolved === undefined &&
        entry.text === undefined
    );
}

// Compute later-reply presence in one pass. Never use a mixed item, even
// when only its reply is projected into the current session's list.
function index(state: State, id: string, now: number) {
    const items = new Map<string, Item>();
    let latest = -1;
    for (const item of state.items) {
        if (items.has(item.id)) throw new Error("Ambiguous Inbox item");
        items.set(item.id, item);
        const at = item.entries[0]?.at;
        if (ordinary(item, id) && at <= now) latest = Math.max(latest, at);
    }
    return { items, latest };
}

function candidate(item: Item, id: string, now: number, latest: number): Suggestion | undefined {
    if (!ordinary(item, id) || item.saved || item.archived || item.snooze > now) return;
    const { at, preview } = item.entries[0];
    if (at < 0 || now - at < MIN_AGE || item.revision < 1) return;
    const edit = item.edit ?? 0;
    const unread = item.read !== item.revision;
    // Schema 1 cannot distinguish manual unread from other prior edits.
    if (unread && (item.read !== 0 || edit !== 0)) return;
    // Only the already-filtered English input understood by this model.
    // Reject links, placeholders, identifiers, numbers and truncated text
    // before evaluation. Never derive a replacement from the conversation.
    if (!validPreview(preview) || !/^[a-zA-Z ,]+[.!]?$/.test(preview) || extractPreview(preview) !== preview) return;
    return Object.freeze({ id: item.id, revision: item.revision, edit, preview, at, unread, laterReply: latest > at });
}

function age(at: number, now: number) {
    return now - at >= 30 * DAY ? "months" : "weeks";
}

// The store normalizes each entry on load. Bind the entire item (including
// source, message, event version and excerpt) without retaining preview text
// in the Undo receipt. A first edit may change the order of the item's keys.
function fingerprint(item: Item) {
    return createHash("sha256")
        .update(
            JSON.stringify([
                item.id,
                item.revision,
                item.edit,
                item.read,
                item.saved,
                item.archived,
                item.snooze,
                item.entries,
            ]),
        )
        .digest("hex");
}

function apply(state: State, items: Item[], op: "archive" | "restore", now: number) {
    // A thrown callback discards the entire private draft in createStore.
    for (const item of items) {
        const { id, revision, edit = 0 } = item;
        if (!changeItem(state, item, { id, revision, edit, op }, now)) throw new Error("Inbox selection changed");
    }
}

type Ticket = { stamp: string; age: ReturnType<typeof age>; until: number };
type Receipt = { id: string; stamp: string };

export function createCleanup({
    store,
    signal,
    allowed,
    enabled,
    model,
}: {
    store: Store;
    signal: AbortSignal;
    allowed: (id: string) => Promise<boolean>;
    enabled: (state: State, id: string) => boolean;
    model: DecisionModel;
}): Cleanup {
    const tickets = new WeakMap<Suggestion, Ticket>();

    async function access(state: State, id: string, ready?: Ready) {
        if (!id || signal.aborted || !state.settings.sessions.includes(id)) return false;
        if (ready && !(await ready())) return false;
        return (await allowed(id)) === true && !signal.aborted && enabled(state, id) === true;
    }

    async function suggest(id: string) {
        return store
            .read(async (state) => {
                if (!(await access(state, id))) return;
                const now = Date.now();
                const { latest, items } = index(state, id, now);
                const ordered = [...items.values()]
                    .filter((item) => ordinary(item, id))
                    .sort((a, b) => a.entries[0].at - b.entries[0].at || a.id.localeCompare(b.id));
                const result: Suggestion[] = [];
                for (const item of ordered) {
                    const row = candidate(item, id, now, latest);
                    if (!row) continue;
                    const band = age(row.at, now);
                    const verdict = model({ preview: row.preview, age: band, laterReply: row.laterReply });
                    if (signal.aborted) return;
                    if (verdict === "keep" || verdict === "unsure") continue;
                    if (verdict !== "archive") return;
                    tickets.set(row, { stamp: fingerprint(item), age: band, until: now + TTL });
                    result.push(row);
                    if (result.length === LIMIT) break;
                }
                return result;
            })
            .catch(() => undefined);
    }

    function check(state: State, id: string, selection: Suggestion[], now: number) {
        if (!Array.isArray(selection) || !selection.length || selection.length > LIMIT) return;
        const { items, latest } = index(state, id, now);
        const selected = new Set<Item>();
        for (const row of selection) {
            const ticket = tickets.get(row);
            if (!ticket || now >= ticket.until || ticket.age !== age(row.at, now)) return;
            const item = items.get(row.id);
            if (!item || selected.has(item) || fingerprint(item) !== ticket.stamp) return;
            const fresh = candidate(item, id, now, latest);
            if (!fresh || fresh.laterReply !== row.laterReply) return;
            selected.add(item);
        }
        return [...selected];
    }

    async function valid(id: string, selection: Suggestion[]) {
        return store
            .read(async (state) => (await access(state, id)) && !!check(state, id, selection, Date.now()))
            .catch(() => false);
    }

    function undoFor(id: string, posts: Receipt[], deadline: number): Undo {
        let consumed = false;
        return async (sessionID, expiresAt, ready) => {
            if (sessionID !== id || !Number.isFinite(expiresAt)) return false;
            const restored = await store
                .update(async (state) => {
                    if (consumed || !(await access(state, id, ready))) return false;
                    const now = Date.now();
                    if (now >= Math.min(deadline, expiresAt)) return false;
                    const { items } = index(state, id, now);
                    const targets: Item[] = [];
                    for (const post of posts) {
                        const item = items.get(post.id);
                        if (!item?.archived || !ordinary(item, id) || fingerprint(item) !== post.stamp) return false;
                        targets.push(item);
                    }
                    apply(state, targets, "restore", now);
                    return true;
                })
                .catch(() => false);
            // Only retire a receipt after storage accepts the entire change.
            // A concurrent retry still has to match every archived edit.
            if (restored) consumed = true;
            return restored;
        };
    }

    async function archive(id: string, selection: Suggestion[], expiresAt: number, ready?: Ready) {
        if (!Number.isFinite(expiresAt)) return;
        return store
            .update(async (state) => {
                if (!(await access(state, id, ready))) return;
                const now = Date.now();
                if (expiresAt <= now || expiresAt > now + TTL) return;
                const targets = check(state, id, selection, now);
                if (!targets) return;
                apply(state, targets, "archive", now);
                for (const row of selection) tickets.delete(row);
                return undoFor(
                    id,
                    targets.map((item) => ({ id: item.id, stamp: fingerprint(item) })),
                    now + TTL,
                );
            })
            .catch(() => undefined);
    }

    return { suggest, valid, archive };
}
