import type { Plugin } from "@opencode/plugin";
import { change, changeItem, eventKey, put, rows } from "./attention.ts";
import type { Sink } from "./capture.ts";
import { access, destination, forget, granted, inspect, type SessionAccess } from "./scope.ts";
import { extractPreview, PREVIEW_MAX_LENGTH } from "./preview.ts";
import { preferences, setPreference, subscriptions, validFilter } from "./preferences.ts";
import { applyRevert, type RevertProof } from "./revert.ts";
import { enroll, reconcile, updateSubscription } from "./enrollment.ts";
import { archiveAttended } from "./retention.ts";
import { reconcileRequests, settle } from "./settlement.ts";
import type {
    BulkInput,
    Change,
    Entry,
    Item,
    PreferenceInput,
    Query,
    Review,
    Row,
    Settings,
    State,
    Store,
    SubscriptionInput,
    View,
} from "./types.ts";

const unavailable = (): View => ({ enabled: false, unavailable: true, gap: true, rows: [] });

/** Bounded length of a stored/displayed sanitized reply preview. */
export const MAX_PREVIEW_LENGTH = PREVIEW_MAX_LENGTH;
/** Local metadata capture can consult before collecting or storing output previews. */
export type OutputMetadata = { previewReplies: boolean; maxPreviewLength: number };
export type OutputPolicy = () => Promise<OutputMetadata>;

/** Deterministic, defense-in-depth cleanup before preview storage or display. */
export function sanitizePreview(value: unknown): string | undefined {
    return typeof value === "string" ? extractPreview(value) : undefined;
}

function entryMessage(entry: Entry): string | undefined {
    if (entry.message) return entry.message;
    if (entry.event.startsWith("reply:")) {
        const id = entry.event.slice("reply:".length);
        if (id) return id;
    }
    return undefined;
}

/** Only the visible representative reply can contribute a preview; never highlight or request text. */
function rowPreview(item: Item, row: Row): string | undefined {
    if (row.kind !== "reply" || row.action !== undefined) return undefined;
    let chosen: Entry | undefined;
    for (const entry of item.entries) {
        if (entry.kind !== "reply" || entry.source !== row.source) continue;
        if (row.message !== undefined && entryMessage(entry) !== row.message) continue;
        if (!chosen || entry.at >= chosen.at) chosen = entry;
    }
    return sanitizePreview(chosen?.preview);
}

function withPreviews(rowList: Row[], items: Item[], enabled: boolean): Row[] {
    const byId = enabled ? new Map(items.map((item) => [item.id, item])) : undefined;
    return rowList.map((row) => {
        if (!byId) {
            if (!Object.hasOwn(row, "preview")) return row;
            const clean = { ...row };
            delete clean.preview;
            return clean;
        }
        const item = byId.get(row.id);
        const preview = item ? rowPreview(item, row) : undefined;
        if (preview === undefined) {
            if (!Object.hasOwn(row, "preview")) return row;
            const clean = { ...row };
            delete clean.preview;
            return clean;
        }
        return { ...row, preview };
    });
}

function clearPreviews(state: State): void {
    for (const item of state.items) for (const entry of item.entries) delete entry.preview;
    for (const entry of state.pending) delete entry.preview;
}

function visible(state: State, sessionID: string, entry: Entry) {
    return entry.kind === "highlight"
        ? destination(state.settings) === sessionID && granted(state.settings, entry)
        : sessionID === entry.source && state.settings.sessions.includes(sessionID);
}

export async function service(
    ctx: Plugin.Context,
    store: Store,
    config: Settings,
    signal: AbortSignal,
    trusted = false,
    enrollment = false,
) {
    const manage = trusted && enrollment;
    const options = ctx.options ?? {};
    const started = Date.now();
    const ids = new Set([...config.sessions, ...config.grants.map((g) => g.source)]);
    if (config.coordinator) ids.add(config.coordinator);
    if (manage) for (const id of await store.read((state) => state.enrollment?.included ?? [])) ids.add(id);
    const checks = await Promise.all([...ids].map(async (id) => [id, await access(ctx, id)] as const));
    await store.update(async (state) => {
        if (!trusted || !preferences(state, options).previewReplies) clearPreviews(state);
        // Live subscriptions cannot replay an offline interval. Keep existing
        // receipts and surface that gap instead of sweeping old conversations.
        reconcile(state, config, manage, started);
        for (const [id, status] of checks) {
            if (status === "gone") forget(state, id);
            if (status === "unavailable") state.gap = true;
        }
        const verified = new Set(checks.flatMap(([id, status]) => (status === "ok" ? [id] : [])));
        await reconcileRequests(
            ctx,
            state,
            state.settings.sessions.filter((id) => verified.has(id)),
            signal,
        );
        if (trusted && !signal.aborted) archiveAttended(state, verified, started, true);
    });

    const allowed = async (id: string) => !signal.aborted && (await access(ctx, id)) === "ok";
    async function subscription(input: SubscriptionInput, expiresAt = Infinity) {
        if (!manage) return false;
        return store.update(async (state) => {
            if (!(await allowed(input.sessionID)) || (input.target !== undefined && !(await allowed(input.target))))
                return false;
            const now = Date.now();
            return !signal.aborted && now < expiresAt && updateSubscription(state, config, input, now);
        });
    }
    async function preference(input: PreferenceInput) {
        if (!trusted) return false;
        return store.update(async (state) => {
            if (
                !manage &&
                !state.settings.sessions.includes(input.sessionID) &&
                state.settings.coordinator !== input.sessionID
            )
                return false;
            if (!(await allowed(input.sessionID)) || signal.aborted) return false;
            return setPreference(state, input as Parameters<typeof setPreference>[1], options);
        });
    }
    async function output(): Promise<OutputMetadata> {
        try {
            return await store.update((state) => {
                const previewReplies = trusted && preferences(state, options).previewReplies;
                if (!previewReplies) clearPreviews(state);
                return { previewReplies, maxPreviewLength: MAX_PREVIEW_LENGTH };
            });
        } catch {
            return { previewReplies: false, maxPreviewLength: MAX_PREVIEW_LENGTH };
        }
    }
    // Rune anchors multi-step turns at the first assistant message. Only
    // associate steps observed together; never reconstruct turns from history.
    const anchors = new Map<string, { revision: number; message: string; anchor: string }>();
    const sink: Sink = {
        async knownReply(source, message) {
            return store.read(
                (state) =>
                    !state.settings.sessions.includes(source) ||
                    Object.hasOwn(state.versions, eventKey(source, `reply:${message}`)),
            );
        },
        async created(source, at) {
            if (!manage || at < started) return;
            await store.update(async (state) => {
                const choices = state.enrollment;
                if (
                    !choices ||
                    choices.autoSince === null ||
                    at <= choices.autoSince ||
                    choices.excluded.includes(source)
                )
                    return;
                if (!(await allowed(source))) return;
                const info = await ctx.session.get({ sessionID: source });
                if (info.parentID || info.fork || info.time.created <= choices.autoSince || signal.aborted) return;
                enroll(state, config, source, true, at);
            });
        },
        async subscribed(source, at) {
            return (
                (manage || ids.has(source)) &&
                !signal.aborted &&
                store.read((s) => (at >= s.since[source] ? s.since[source] : false))
            );
        },
        async put(entry, turnAnchor) {
            if ((!manage && !ids.has(entry.source)) || entry.kind === "highlight") return;
            await store.update(async (state) => {
                if (!(entry.at >= state.since[entry.source])) return;
                const status = await access(ctx, entry.source);
                if (signal.aborted) return;
                if (status === "gone") return forget(state, entry.source);
                if (status === "unavailable") {
                    state.gap = true;
                    return;
                }
                const prefs = preferences(state, options);
                const clean: Entry = { ...entry };
                delete clean.preview;
                if (trusted && entry.kind === "reply" && prefs.previewReplies === true) {
                    const preview = sanitizePreview(entry.preview);
                    if (preview !== undefined) clean.preview = preview;
                }
                if (!put(state, clean)) return;
                if (trusted) archiveAttended(state, new Set([entry.source]), Date.now());
                // Attention owns field projection; retain the accepted preview alongside it.
                const key = eventKey(clean.source, clean.event);
                for (const item of state.items) {
                    for (const stored of item.entries) {
                        if (eventKey(stored.source, stored.event) !== key) continue;
                        if (
                            trusted &&
                            stored.kind === "reply" &&
                            stored.message &&
                            turnAnchor &&
                            turnAnchor !== stored.message
                        ) {
                            anchors.set(item.id, {
                                revision: item.revision,
                                message: stored.message,
                                anchor: turnAnchor,
                            });
                            if (anchors.size > 256) anchors.delete(anchors.keys().next().value!);
                        }
                        if (clean.preview === undefined) delete stored.preview;
                        else stored.preview = clean.preview;
                    }
                }
            });
        },
        async settle(source, kind, id) {
            if (signal.aborted || (!manage && !ids.has(source))) return;
            await store.update((state) => {
                if (state.settings.sessions.includes(source)) settle(state, source, kind, id);
            });
        },
        async reverted(source, message, proof?: RevertProof) {
            if (signal.aborted || (!manage && !ids.has(source))) return;
            await store.update((state) => {
                if (!state.settings.sessions.includes(source)) return;
                // Exact V2 durable sequence range when proven; otherwise disclose
                // a gap and redact that source's previews without dropping items.
                applyRevert(state, source, message, proof);
            });
        },
        async deleted(source) {
            if (manage || ids.has(source)) await store.update((state) => forget(state, source));
        },
        async gap() {
            if (!signal.aborted)
                await store.update((state) => {
                    state.gap = true;
                });
        },
    };

    async function list({ sessionID, filter }: Query): Promise<View> {
        const disabled = { enabled: false, gap: false, rows: [] };
        if (!manage && !ids.has(sessionID)) return disabled;
        try {
            return await store.update(async (state) => {
                if (!manage && !state.settings.sessions.includes(sessionID) && state.settings.coordinator !== sessionID)
                    return disabled;
                const sources = new Set([sessionID]);
                if (manage) for (const id of state.settings.sessions) sources.add(id);
                if (destination(state.settings) === sessionID) {
                    for (const grant of state.settings.grants) sources.add(grant.source);
                }
                const checked = new Map<string, SessionAccess>();
                for (const id of sources) {
                    const status = await inspect(ctx, id);
                    checked.set(id, status);
                    if (status.status === "unavailable" || signal.aborted) return unavailable();
                    if (status.status === "gone") {
                        forget(state, id);
                        if (id === sessionID) return disabled;
                    }
                }
                const managed = manage ? subscriptions(state) : undefined;
                if (managed) {
                    const visibleExcluded: string[] = [];
                    for (const id of managed.excluded) {
                        const status = await inspect(ctx, id);
                        checked.set(id, status);
                        if (status.status === "ok") visibleExcluded.push(id);
                    }
                    managed.excluded = visibleExcluded;
                }
                const prefs = preferences(state, options);
                const names = (ids: Iterable<string>) => {
                    const result: Record<string, string> = {};
                    for (const id of ids) {
                        const status = checked.get(id);
                        if (status?.status === "ok" && status.title) result[id] = status.title;
                    }
                    return result;
                };
                const controls = {
                    writable: trusted,
                    preferences: prefs,
                    ...(managed ? { subscriptions: managed } : {}),
                };
                if (!state.settings.sessions.includes(sessionID) && state.settings.coordinator !== sessionID) {
                    const visible = names([sessionID]);
                    return {
                        ...disabled,
                        ...controls,
                        ...(Object.keys(visible).length ? { names: visible } : {}),
                    };
                }
                const reconciled = await reconcileRequests(ctx, state, [sessionID], signal);
                if (reconciled.scopeViolation) return unavailable();
                const current = preferences(state, options);
                if (!trusted || !current.previewReplies) clearPreviews(state);
                if (trusted && !signal.aborted) archiveAttended(state, sources, Date.now());
                const partial = new Set<string>();
                const items = state.items.flatMap((item) => {
                    const entries = item.entries.filter((e) => visible(state, sessionID, e));
                    if (entries.length !== item.entries.length) partial.add(item.id);
                    return entries.length ? [{ ...item, entries }] : [];
                });
                if (signal.aborted) return unavailable();
                const rowList = withPreviews(
                    rows({ ...state, items }, filter ?? current.defaultFilter, Date.now(), trusted),
                    items,
                    trusted && current.previewReplies,
                );
                // Older stores can have a single receipt shared across scopes.
                // Never offer edits to a viewer seeing only part of that item.
                for (const row of rowList) {
                    if (partial.has(row.id)) delete row.edit;
                    const turn = anchors.get(row.id);
                    if (
                        turn &&
                        row.kind === "reply" &&
                        row.edit !== undefined &&
                        turn.revision === row.revision &&
                        turn.message === row.message
                    )
                        row.turnAnchor = turn.anchor;
                }
                const titled = new Set<string>([sessionID]);
                if (managed) {
                    for (const id of managed.sessions) titled.add(id);
                    for (const id of managed.excluded) titled.add(id);
                }
                for (const row of rowList) titled.add(row.source);
                const visibleNames = names(titled);
                return {
                    enabled: true,
                    ...controls,
                    preferences: current,
                    gap: state.gap,
                    rows: rowList,
                    ...(Object.keys(visibleNames).length ? { names: visibleNames } : {}),
                };
            });
        } catch {
            return unavailable();
        }
    }

    // The operator opts into trusting authenticated server access, including
    // privileged plugins. Neither the caller nor durable data can opt in.
    async function apply(
        sessionID: string,
        input: Change,
        expiresAt = Infinity,
        canCommit?: () => Promise<boolean>,
    ): Promise<boolean> {
        if (
            !trusted ||
            (!manage && !ids.has(sessionID)) ||
            !Number.isSafeInteger(input.edit) ||
            !Number.isSafeInteger(input.revision)
        )
            return false;
        if (input.op === "snooze" ? !Number.isSafeInteger(input.until) : input.until !== undefined) return false;
        return store.update(async (state) => {
            const item = state.items.find((i) => i.id === input.id);
            if (!item || !item.entries.length || !item.entries.every((e) => visible(state, sessionID, e))) return false;
            for (const id of new Set([sessionID, ...item.entries.map((e) => e.source)]))
                if (!(await allowed(id))) return false;
            if (canCommit && !(await canCommit())) return false;
            const now = Date.now();
            return !signal.aborted && now < expiresAt && change(state, input, now);
        });
    }
    // Keep only recent, successful batches in this service instance. A receipt
    // binds scope, direction, filter and the exact ordered post-edit targets.
    // Never infer an inverse set from the current view.
    const receipts = new Map<string, { until: number; read: number[] }>();
    async function batch(
        sessionID: string,
        input: Omit<BulkInput, "sessionID">,
        expiresAt: number,
        undo: boolean,
    ): Promise<boolean> {
        if (!trusted || typeof sessionID !== "string" || !sessionID || (!manage && !ids.has(sessionID))) return false;
        if (!input || typeof input !== "object" || Array.isArray(input)) return false;
        const raw = input as unknown as Record<string, unknown>;
        const keys = Object.keys(raw);
        if (keys.length !== 3 || !keys.every((key) => key === "filter" || key === "op" || key === "items"))
            return false;
        const filter = raw.filter;
        const op = raw.op;
        const items = raw.items;
        if (!validFilter(filter) || (op !== "read" && op !== "unread")) return false;
        if (!Array.isArray(items) || items.length === 0) return false;
        const requested: BulkInput["items"] = [];
        const seen = new Set<string>();
        for (const candidate of items) {
            if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
            const prototype = Object.getPrototypeOf(candidate);
            if (prototype !== Object.prototype && prototype !== null) return false;
            const record = candidate as Record<string, unknown>;
            if (Object.keys(record).length !== 3) return false;
            const { id, revision, edit } = record;
            if (
                typeof id !== "string" ||
                id.length === 0 ||
                !Number.isSafeInteger(revision) ||
                (revision as number) < 1 ||
                !Number.isSafeInteger(edit) ||
                (edit as number) < 0
            )
                return false;
            if (seen.has(id)) return false;
            seen.add(id);
            requested.push({ id, revision: revision as number, edit: edit as number });
        }
        const key = JSON.stringify([
            sessionID,
            filter,
            op,
            requested.map(({ id, revision, edit }) => [id, revision, undo ? edit : edit + 1]),
        ]);
        const rejected = Symbol("bulk rejected");
        const read: number[] = [];
        try {
            const applied = await store.update(async (state) => {
                if (!manage && !state.settings.sessions.includes(sessionID) && state.settings.coordinator !== sessionID)
                    return false;
                const byId = new Map(state.items.map((item) => [item.id, item]));
                const sources = new Set<string>([sessionID]);
                for (const target of requested) {
                    const item = byId.get(target.id);
                    if (
                        !item ||
                        item.revision !== target.revision ||
                        (item.edit ?? 0) !== target.edit ||
                        target.edit >= Number.MAX_SAFE_INTEGER ||
                        item.read < item.revision !== (undo ? op === "unread" : op === "read") ||
                        !item.entries.length ||
                        !item.entries.every((entry) => visible(state, sessionID, entry))
                    )
                        return false;
                    for (const entry of item.entries) sources.add(entry.source);
                }
                if (!(await Promise.all([...sources].map(allowed))).every(Boolean)) return false;
                const now = Date.now();
                if (signal.aborted || !(now < expiresAt)) return false;
                const receipt = receipts.get(key);
                if (undo) {
                    if (!receipt || now >= receipt.until) return false;
                } else {
                    const scoped = state.items.filter((item) =>
                        item.entries.every((entry) => visible(state, sessionID, entry)),
                    );
                    const needed = rows({ ...state, items: scoped }, filter, now, true).filter(
                        (row) => row.unread === (op === "read"),
                    );
                    if (needed.length !== requested.length || needed.some((row) => !seen.has(row.id))) return false;
                }
                const direction = undo ? (op === "read" ? "unread" : "read") : op;
                for (const [index, target] of requested.entries()) {
                    const item = byId.get(target.id)!;
                    read.push(item.read);
                    if (!changeItem(state, item, { ...target, op: direction }, now)) throw rejected;
                    // Preserve the last previously read revision, including a
                    // partially read item whose latest revision was unread.
                    if (undo && receipt) item.read = receipt.read[index];
                }
                return true;
            });
            if (!applied) return false;
            if (undo) receipts.delete(key);
            else {
                const now = Date.now();
                for (const [id, value] of receipts) if (value.until <= now) receipts.delete(id);
                if (receipts.size >= 8) receipts.delete(receipts.keys().next().value!);
                receipts.set(key, { until: now + 300_000, read });
            }
            return true;
        } catch (error) {
            if (error === rejected) return false;
            throw error;
        }
    }
    const bulk: NonNullable<Review["bulk"]> = (id, input, expires = Infinity) => batch(id, input, expires, false);
    const undoBulk: NonNullable<Review["bulk"]> = (id, input, expires = Infinity) => batch(id, input, expires, true);
    const review: Review = trusted
        ? { list, change: apply, bulk, undoBulk, ...(manage ? { subscription } : {}) }
        : { list };
    return { sink, review, allowed, apply, bulk, undoBulk, preference, output };
}
