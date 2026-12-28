import type { Plugin } from "@opencode/plugin";
import type { Entry, Grant, Settings, State } from "./types.ts";
import { eventKey, remove } from "./attention.ts";

function sessionID(value: unknown): value is string {
    return typeof value === "string" && /^ses_[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function grant(value: unknown): value is Grant {
    if (!value || typeof value !== "object" || !("source" in value) || !sessionID(value.source)) return false;
    return Object.entries(value).every(
        ([key, field]) =>
            key === "source" ||
            ((key === "event" || key === "work") && typeof field === "string" && /^[\w.:-]{1,128}$/.test(field)),
    );
}

// Only an operator may opt a single-owner service into sharing session
// references with its clients. Project plugin options cannot expand this.
export function policy(
    value: string | undefined,
): Settings & { trusted?: boolean; enrollment?: boolean; cleanup?: string } {
    if (!value) return { sessions: [], grants: [] };
    let data: unknown;
    try {
        data = JSON.parse(value);
    } catch {
        throw new Error("Invalid Inbox policy JSON.");
    }
    if (!data || typeof data !== "object" || !("review" in data) || data.review !== "session-references") {
        throw new Error("Inbox requires explicit permission to share session references.");
    }
    const config = settings(data);
    if ("enrollment" in data && data.enrollment !== "current-location")
        throw new Error("Invalid Inbox enrollment scope.");
    if (!("personal" in data)) return config;
    if (data.personal !== "trusted-single-owner") throw new Error("Invalid Inbox personal policy.");
    return {
        ...config,
        trusted: true,
        ...("enrollment" in data ? { enrollment: true } : {}),
        ...("cleanup" in data && typeof data.cleanup === "string" ? { cleanup: data.cleanup } : {}),
    };
}

export function settings(options: Record<string, unknown>): Settings {
    const { sessions = [], grants = [], coordinator } = options;
    if (
        !Array.isArray(sessions) ||
        !sessions.every(sessionID) ||
        !Array.isArray(grants) ||
        !grants.every(grant) ||
        (coordinator !== undefined && !sessionID(coordinator)) ||
        (grants.length && !coordinator && (sessions.length !== 1 || grants.some((g) => !g.event)))
    ) {
        throw new Error("Invalid Inbox subscriptions or handoff grants.");
    }
    return { sessions: [...new Set(sessions)], grants, ...(coordinator ? { coordinator } : {}) };
}

export type SessionAccess = { status: "ok" | "gone" | "unavailable"; title?: string };

function title(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const clean = value.replace(/\s+/g, " ").trim();
    if (!clean) return undefined;
    return clean.length > 120 ? `${clean.slice(0, 119).trimEnd()}…` : clean;
}

/**
 * Verify that a session exists in this exact project, directory and workspace
 * before returning any metadata (including its title).
 */
export async function inspect(ctx: Plugin.Context, id: string): Promise<SessionAccess> {
    if (!sessionID(id)) return { status: "gone" };
    try {
        const info = await ctx.session.get({ sessionID: id });
        if (
            info.id !== id ||
            !ctx.location.directory ||
            typeof info.projectID !== "string" ||
            !info.projectID ||
            typeof info.location?.directory !== "string" ||
            !info.location.directory
        )
            return { status: "unavailable" };
        if (info.projectID !== ctx.location.project.id || info.location.directory !== ctx.location.directory)
            return { status: "gone" };
        const workspace = "workspaceID" in info.location ? info.location.workspaceID : undefined;
        if (workspace !== undefined && (typeof workspace !== "string" || !workspace)) return { status: "unavailable" };
        if (ctx.location.workspaceID && !workspace) return { status: "unavailable" };
        if (workspace !== ctx.location.workspaceID) return { status: "gone" };
        const name = title("title" in info ? info.title : undefined);
        return name === undefined ? { status: "ok" } : { status: "ok", title: name };
    } catch (error) {
        if (!error || typeof error !== "object" || !("sessionID" in error) || error.sessionID !== id)
            return { status: "unavailable" };
        const tag = "_tag" in error ? error._tag : "";
        return tag === "Session.NotFoundError" || tag === "SessionNotFoundError"
            ? { status: "gone" }
            : { status: "unavailable" };
    }
}

export async function access(ctx: Plugin.Context, id: string): Promise<"ok" | "gone" | "unavailable"> {
    return (await inspect(ctx, id)).status;
}

export function destination(config: Settings) {
    return config.coordinator ?? config.sessions[0];
}

export function granted(config: Settings, entry: Entry) {
    return config.grants.some(
        (g) =>
            g.source === entry.source &&
            (config.coordinator !== undefined || g.event !== undefined) &&
            (!g.event || `highlight:${g.event}` === entry.event) &&
            (!g.work || g.work === entry.work),
    );
}

export function configure(state: State, next: Settings, now: number) {
    const previous = state.settings;
    const reset = previous.coordinator !== next.coordinator || destination(previous) !== destination(next);
    const revoked = (entry: Entry) =>
        entry.kind === "highlight" ? reset || !granted(next, entry) : !next.sessions.includes(entry.source);
    remove(state, revoked);
    state.pending = state.pending.filter((e) => {
        if (!revoked(e)) return true;
        const key = eventKey(e.source, e.event);
        state.versions[key] = -Math.max(e.version, Math.abs(state.versions[key] ?? 0));
        return false;
    });
    state.since = Object.fromEntries(next.sessions.map((id) => [id, state.since[id] ?? now]));
    state.settings = next;
    if (!next.sessions.length && !next.grants.length) state.gap = false;
}

export function forget(state: State, id: string) {
    if (state.enrollment?.included.includes(id)) {
        state.enrollment.included = state.enrollment.included.filter((s) => s !== id);
        state.enrollment.version++;
    }
    const { sessions, grants, coordinator } = state.settings;
    configure(
        state,
        {
            sessions: sessions.filter((s) => s !== id),
            grants: id === destination(state.settings) ? [] : grants.filter((g) => g.source !== id),
            ...(coordinator && coordinator !== id ? { coordinator } : {}),
        },
        Date.now(),
    );
}
