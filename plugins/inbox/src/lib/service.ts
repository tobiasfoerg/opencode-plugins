import type { Plugin } from "@opencode/plugin";
import { change, eventKey, put, remove, rows } from "./attention.ts";
import type { Sink } from "./capture.ts";
import { access, destination, forget, granted, inspect, type SessionAccess } from "./scope.ts";
import { extractPreview, PREVIEW_MAX_LENGTH } from "./preview.ts";
import { preferences, setPreference, subscriptions } from "./preferences.ts";
import { enroll, reconcile, updateSubscription } from "./enrollment.ts";
import type {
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

function settle(state: State, source: string, kind: "permission" | "form", id: string) {
    remove(state, (e) => e.kind === "request" && e.source === source && e.action?.kind === kind && e.action.id === id);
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
    await store.update((state) => {
        if (!trusted || !preferences(state, options).previewReplies) clearPreviews(state);
        // Live subscriptions cannot replay an offline interval. Keep existing
        // receipts and surface that gap instead of sweeping old conversations.
        reconcile(state, config, manage, started);
        for (const [id, status] of checks) {
            if (status === "gone") forget(state, id);
            if (status === "unavailable") state.gap = true;
        }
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
    const sink: Sink = {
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
        async put(entry) {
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
                // Attention owns field projection; retain the accepted preview alongside it.
                const key = eventKey(clean.source, clean.event);
                for (const item of state.items) {
                    for (const stored of item.entries) {
                        if (eventKey(stored.source, stored.event) !== key) continue;
                        if (clean.preview === undefined) delete stored.preview;
                        else stored.preview = clean.preview;
                    }
                }
            });
        },
        async settle(source, kind, id) {
            if (manage || ids.has(source)) await store.update((state) => settle(state, source, kind, id));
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
                // Reconcile ephemeral form replies missed during disconnect.
                // A failed lookup isn't evidence of settlement.
                for (const item of state.items.slice()) {
                    for (const entry of item.entries) {
                        const action = entry.action;
                        if (
                            entry.source !== sessionID ||
                            entry.kind !== "request" ||
                            !action ||
                            action.kind === "manual"
                        )
                            continue;
                        try {
                            if (action.kind === "form") {
                                const form = await ctx.session.form.get({ sessionID, formID: action.id });
                                if (form.id !== action.id || form.sessionID !== sessionID) return unavailable();
                                if (form.state.status === "answered" || form.state.status === "cancelled")
                                    settle(state, sessionID, "form", action.id);
                            } else {
                                const pending = await ctx.permission.list({ sessionID });
                                if (pending.some((request) => request.sessionID !== sessionID)) return unavailable();
                                if (!pending.some((request) => request.id === action.id))
                                    settle(state, sessionID, "permission", action.id);
                            }
                        } catch {
                            // Terminal forms expire from the detail cache. A
                            // successful scoped pending list is authoritative.
                            if (action.kind === "form") {
                                const pending = await ctx.session.form.list({ sessionID }).catch(() => undefined);
                                if (
                                    pending?.every(
                                        (form) => form.sessionID === sessionID && form.id && form.id !== action.id,
                                    )
                                ) {
                                    settle(state, sessionID, "form", action.id);
                                    continue;
                                }
                            }
                            state.gap = true;
                        }
                    }
                }
                const current = preferences(state, options);
                if (!trusted || !current.previewReplies) clearPreviews(state);
                const items = state.items.flatMap((item) => {
                    const entries = item.entries.filter((e) => visible(state, sessionID, e));
                    return entries.length ? [{ ...item, entries }] : [];
                });
                if (signal.aborted) return unavailable();
                const rowList = withPreviews(
                    rows({ ...state, items }, filter ?? current.defaultFilter, Date.now(), trusted),
                    items,
                    trusted && current.previewReplies,
                );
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
    async function apply(sessionID: string, input: Change, expiresAt = Infinity): Promise<boolean> {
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
            const now = Date.now();
            return !signal.aborted && now < expiresAt && change(state, input, now);
        });
    }
    const review: Review = trusted ? { list, change: apply, ...(manage ? { subscription } : {}) } : { list };
    return { sink, review, allowed, apply, preference, output };
}
