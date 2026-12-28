import type { Plugin } from "@opencode/plugin";
import { eventKey, remove } from "./attention.ts";
import type { State } from "./types.ts";

type Kind = "permission" | "form";
const key = (source: string, kind: Kind, id: string) => eventKey(source, `${kind}:${id}`);

function retire(state: State, settled: Set<string>) {
    if (!settled.size) return;
    remove(
        state,
        ({ source, kind, action }) =>
            kind === "request" &&
            !!action &&
            action.kind !== "manual" &&
            settled.has(key(source, action.kind, action.id)),
    );
    // A reply can arrive before creation. Keep the same tombstone as removal.
    for (const id of settled) state.versions[id] = -Math.max(1, Math.abs(state.versions[id] ?? 0));
}

export function settle(state: State, source: string, kind: Kind, id: string) {
    if (source && id) retire(state, new Set([key(source, kind, id)]));
}

/** Recheck only previously captured requests. Never derive absence from a
 * partial, foreign or unavailable pending list. No request content is retained. */
export async function reconcileRequests(ctx: Plugin.Context, state: State, sources: string[], signal: AbortSignal) {
    const allowed = new Set(sources);
    const requests = new Map<string, Record<Kind, Set<string>>>();
    for (const item of state.items) {
        for (const { kind, source, action } of item.entries) {
            if (kind !== "request" || !allowed.has(source) || !action || action.kind === "manual") continue;
            let pending = requests.get(source);
            if (!pending) {
                pending = { form: new Set(), permission: new Set() };
                requests.set(source, pending);
            }
            pending[action.kind].add(action.id);
        }
    }

    const settled = new Set<string>();
    let scopeViolation = false;
    function verified(row: { id: string; sessionID: string }, source: string, id?: string) {
        if (!row || typeof row.id !== "string" || !row.id || typeof row.sessionID !== "string" || !row.sessionID)
            return false;
        if (row.sessionID === source && (id === undefined || row.id === id)) return true;
        scopeViolation = true;
        return false;
    }
    async function checkList(source: string, kind: Kind, ids: Set<string>) {
        if (!ids.size || signal.aborted) return;
        try {
            const list =
                kind === "form"
                    ? await ctx.session.form.list({ sessionID: source })
                    : await ctx.permission.list({ sessionID: source });
            if (!Array.isArray(list) || !list.every((row) => verified(row, source))) {
                state.gap = true;
                return;
            }
            const live = new Set<string>(list.map((row) => row.id));
            for (const id of ids) if (!live.has(id)) settled.add(key(source, kind, id));
        } catch {
            state.gap = true;
        }
    }

    for (const [source, pending] of requests) {
        await checkList(source, "permission", pending.permission);
        const unknown = new Set<string>();
        for (const id of pending.form) {
            if (signal.aborted) break;
            let form;
            try {
                form = await ctx.session.form.get({ sessionID: source, formID: id });
            } catch {
                // Terminal details expire. A successful scoped pending list
                // can still establish absence for every cache miss at once.
                unknown.add(id);
                continue;
            }
            if (!verified(form, source, id)) {
                state.gap = true;
                continue;
            }
            const status = form.state?.status;
            if (status === "answered" || status === "cancelled") settled.add(key(source, "form", id));
            else if (status !== "pending") state.gap = true;
        }
        await checkList(source, "form", unknown);
        if (signal.aborted) break;
    }
    if (!signal.aborted) retire(state, settled);
    return { scopeViolation };
}
