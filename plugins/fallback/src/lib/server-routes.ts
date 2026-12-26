import type { Cooldowns, LastFailure, ModelRef } from "./types.ts";
import { cleanAttempted, cleanBilling, format, object, parseRef, type BillingExhaustion } from "./chains.ts";

export type Route = {
    agent: string;
    provider: string;
    source?: string;
    target: string;
    preferred: string;
    manual: boolean;
    failed: Cooldowns;
    lastFailure?: LastFailure;
    attempted?: string[];
    billing?: BillingExhaustion;
};
export type Stored = { target: string; routes: Route[] };
export type Selection = { stored?: Stored; route?: Route; manual?: ModelRef };
export type Session = { model?: ModelRef; agent: string };

type Dependencies = {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: JsonValue) => Promise<unknown>;
    remove: (key: string) => Promise<unknown>;
    session: (sessionID: string) => Promise<Session>;
    switchModel: (sessionID: string, model: ModelRef) => Promise<unknown>;
    remember: (id: string, target: string) => void;
    reached: Map<string, Set<string>>;
    switching: Map<string, { target: string; confirm: (previous?: ModelRef) => void }>;
};
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const routeKey = (id: string) => "route/" + id;
export const ref = (model?: ModelRef) => model && format(model);

function isRoute(value: unknown): value is Route {
    return (
        object(value) &&
        typeof value.agent === "string" &&
        typeof value.provider === "string" &&
        typeof value.target === "string" &&
        typeof value.preferred === "string" &&
        typeof value.manual === "boolean" &&
        (value.source === undefined || typeof value.source === "string") &&
        object(value.failed) &&
        Object.values(value.failed).every((time) => typeof time === "number") &&
        (value.lastFailure === undefined ||
            (object(value.lastFailure) &&
                typeof value.lastFailure.model === "string" &&
                typeof value.lastFailure.reason === "string" &&
                typeof value.lastFailure.at === "number")) &&
        (value.attempted === undefined ||
            (Array.isArray(value.attempted) && value.attempted.every((ref) => typeof ref === "string")))
    );
}

function normalizeRoute(route: Route): Route {
    const { billing: rawBilling, ...base } = route;
    const billing = cleanBilling(rawBilling);
    let next: Route = billing ? { ...base, billing } : base;
    // Old versions persisted the HTTP status even when the provider sent a
    // usage-limit event in a 200 response.
    if (next.lastFailure?.reason === "HTTP 200") {
        next = { ...next, lastFailure: { ...next.lastFailure, reason: "Usage limit reached" } };
    }
    if (next.attempted === undefined) return next;
    const attempted = cleanAttempted(next.attempted);
    const { attempted: _, ...rest } = next;
    return attempted.length ? { ...rest, attempted } : rest;
}

// Old routes recorded failures before attempted models were stored. Treat
// their known failures and endpoints as attempted until a new prompt resets.
export function routeAttempted(route: Route | undefined): string[] {
    if (!route) return [];
    if (route.attempted) return cleanAttempted(route.attempted);
    return cleanAttempted([...Object.keys(route.failed ?? {}), route.target, route.preferred]);
}

export function isStored(value: unknown): value is Stored {
    return (
        object(value) && typeof value.target === "string" && Array.isArray(value.routes) && value.routes.every(isRoute)
    );
}

export function serverRoutes(deps: Dependencies) {
    const { get, set, remove, session, switchModel, remember, reached, switching } = deps;

    async function selection(id: string, info: Session): Promise<Selection> {
        const value = await get(routeKey(id));
        if (!object(value)) return { manual: info.model };
        // A crash or failed final write can leave a prepared switch.
        // Once the switch took effect, returning to the old pin is a
        // manual selection, even if the recovery write is still pending.
        const record =
            isStored(value.pending) &&
            (value.pending.target === ref(info.model) || reached.get(id)?.has(value.pending.target))
                ? value.pending
                : value;
        if (!isStored(record)) return { manual: info.model };
        const stored: Stored = { target: record.target, routes: record.routes.map(normalizeRoute) };
        // A new pin belongs to the active agent. Keep everyone else's routes.
        if (info.model && format(info.model) !== stored.target) return { stored, manual: info.model };
        return { stored, route: stored.routes.find((route) => route.agent === info.agent) };
    }

    async function select(sessionID: string, info: Session, stored: Stored | undefined, input: Route) {
        const next = normalizeRoute(input);
        const others = (stored?.routes || []).filter((route) => route.agent !== next.agent);
        const updated = { target: next.target, routes: [next, ...others] };
        const key = routeKey(sessionID);
        const from = ref(info.model);
        if (from !== next.target) {
            const cancel = async () => {
                if (stored) await set(key, stored);
                else await remove(key);
                return false;
            };
            // Persist ownership before pinning the backup. Until the switch
            // succeeds, keep the old routes in the same atomic record.
            await set(key, { ...stored, pending: updated });
            reached.delete(sessionID);
            const current = await session(sessionID);
            if (current.agent !== info.agent || ref(current.model) !== from) return cancel();
            // switchModel has no compare-and-set. Its event reports the pin
            // actually displaced, even if it arrives after the call returns.
            const confirmation = new Promise<ModelRef | undefined>((confirm) => {
                switching.set(sessionID, { target: next.target, confirm });
            });
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                // OpenCode 2.6.4's switchModel has no cancellation or fencing
                // token, and the plugin wrapper does not forward an abort
                // signal. Timing out here could let the server apply the pin
                // after a save released its barrier. Keep awaiting it so the
                // confirmation and restore path runs; config saves bound
                // their own wait and fail closed while this reader is active.
                await switchModel(sessionID, parseRef(next.target));
                const previous = await Promise.race([
                    confirmation,
                    new Promise<null>((resolve) => {
                        timeout = setTimeout(() => resolve(null), 1000);
                    }),
                ]);
                const active = await session(sessionID);
                if (ref(active.model) !== next.target) return cancel();
                if (previous && format(previous) !== from) {
                    await switchModel(sessionID, previous);
                    return cancel();
                }
                remember(sessionID, next.target);
                // Fail closed on missing confirmation. The prepared record
                // still identifies the backup on the next prompt.
                if (previous === null || active.agent !== info.agent) return false;
            } finally {
                clearTimeout(timeout);
                switching.delete(sessionID);
            }
        }
        await set(key, updated);
        reached.delete(sessionID);
        return true;
    }

    return { selection, select };
}
