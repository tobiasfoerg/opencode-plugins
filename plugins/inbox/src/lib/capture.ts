import type { Plugin } from "@opencode/plugin";
import { extractPreview } from "./preview.ts";
import { durableSequence, knownSequences, rememberSequence, type RevertProof } from "./revert.ts";
import type { Entry } from "./types.ts";

export type Sink = {
    created?: (source: string, at: number) => Promise<void>;
    subscribed: (source: string, at: number) => Promise<boolean | number>;
    put: (entry: Entry, turnAnchor?: string) => Promise<void>;
    knownReply?: (source: string, message: string) => Promise<boolean>;
    settle: (source: string, kind: "permission" | "form", id: string) => Promise<void>;
    deleted: (source: string) => Promise<void>;
    reverted?: (source: string, message: string, proof?: RevertProof) => Promise<void>;
    gap: () => Promise<void>;
};

const TYPES = [
    "session.created",
    "session.inbox.enqueued",
    "session.inbox.delivered",
    "session.inbox.cancelled",
    "session.text.ended",
    "session.step.started",
    "session.step.ended",
    "session.step.failed",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.compaction.started",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.deleted",
    "session.moved",
    "session.revert.committed",
    "form.created",
    "form.replied",
    "form.cancelled",
    "permission.asked",
    "permission.replied",
] as const;

type TurnOrigin = "user" | "synthetic" | "unknown";
type ObservedOrigin = Exclude<TurnOrigin, "unknown">;
type SessionState = {
    since?: number;
    origin: TurnOrigin;
    turnAnchor?: string;
    candidateAnchors: Map<string, string>;
    inbox: Map<string, ObservedOrigin>;
    visible: Map<string, string[]>;
    candidates: Map<string, string | undefined>;
    replies: Set<string>;
    permissions: Set<string>;
    seqs: Map<string, number | undefined>;
};

function sessionState(sessions: Map<string, SessionState>, sessionID: string): SessionState {
    let state = sessions.get(sessionID);
    if (!state) {
        // Fail closed after a restart or missed inbox delivery: only an explicitly
        // observed user input turn can contribute a reply.
        state = {
            origin: "unknown",
            candidateAnchors: new Map(),
            inbox: new Map(),
            visible: new Map(),
            candidates: new Map(),
            replies: new Set(),
            permissions: new Set(),
            seqs: new Map(),
        };
        sessions.set(sessionID, state);
    }
    return state;
}

function messageID(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toolMessageID(metadata: unknown): string | undefined {
    if (!metadata || typeof metadata !== "object") return undefined;
    const tool = (metadata as Record<string, unknown>).tool;
    if (!tool || typeof tool !== "object") return undefined;
    return messageID((tool as Record<string, unknown>).messageID);
}

function inboxForm(metadata: unknown): boolean {
    return !!metadata && typeof metadata === "object" && (metadata as Record<string, unknown>).kind === "inbox";
}

function here(location: Plugin.Context["location"], destination: unknown): boolean {
    if (!location || !destination || typeof destination !== "object") return false;
    const target = destination as { directory?: unknown; workspaceID?: unknown };
    if (typeof location.directory !== "string" || target.directory !== location.directory) return false;
    const current = "workspaceID" in location ? location.workspaceID : undefined;
    return (current ?? undefined) === (target.workspaceID ?? undefined);
}

function forget(sessions: Map<string, SessionState>, ignoredForms: Map<string, string>, source: string): void {
    sessions.delete(source);
    for (const [id, owner] of ignoredForms) {
        if (owner === source) ignoredForms.delete(id);
    }
}

function finishable(finish: string): boolean {
    return finish !== "tool-calls" && finish !== "content-filter" && finish !== "error";
}

export async function capture(
    ctx: Plugin.Context,
    signal: AbortSignal,
    sink: Sink,
    output?: () => Promise<{ previewReplies: boolean; maxPreviewLength: number }>,
): Promise<void> {
    if (signal.aborted) return;

    const sessions = new Map<string, SessionState>();
    // Inbox-owned forms are UI, not source requests. Their ids are remembered only
    // so their own reply/cancel events never feed back into settlement.
    const ignoredForms = new Map<string, string>();

    // Only subscribed, live sessions keep state. A false answer also drops state
    // left by a revoked subscription.
    const active = async (sessionID: string, at: number): Promise<boolean> => {
        const subscribed = await sink.subscribed(sessionID, at);
        if (subscribed === false) sessions.delete(sessionID);
        if (typeof subscribed === "number") {
            // A disable/re-enable can happen between two events of one turn.
            if (sessions.get(sessionID)?.since !== subscribed) sessions.delete(sessionID);
            sessionState(sessions, sessionID).since = subscribed;
        }
        return subscribed !== false;
    };

    const verifiedAbsent = async (sessionID: string, state: SessionState): Promise<void> => {
        if (state.permissions.size === 0) return;
        let pending: unknown;
        try {
            pending = await ctx.permission.list({ sessionID });
        } catch {
            return;
        }
        if (!Array.isArray(pending)) return;
        const live = new Set<string>();
        for (const item of pending) {
            if (!item || typeof item !== "object") return;
            const row = item as { id?: unknown; sessionID?: unknown };
            if (typeof row.id !== "string" || row.id.length === 0) return;
            // A foreign or unattributed row means the list cannot verify this session.
            if (row.sessionID !== sessionID) return;
            live.add(row.id);
        }
        for (const id of state.permissions) {
            if (live.has(id)) continue;
            state.permissions.delete(id);
            await sink.settle(sessionID, "permission", id);
        }
    };

    const subscription = ctx.event.subscribe({ types: TYPES, signal });
    type CaptureEvent = typeof subscription extends AsyncIterable<infer Event> ? Event : never;

    const handle = async (event: CaptureEvent): Promise<void> => {
        switch (event.type) {
            case "session.created":
                if (
                    !event.data.parentID &&
                    event.data.projectID === ctx.location.project.id &&
                    here(ctx.location, event.data.location)
                )
                    await sink.created?.(event.data.sessionID, event.created);
                return;
            case "session.inbox.enqueued": {
                const { sessionID, inboxID, item } = event.data;
                if (item.type !== "user" && item.type !== "synthetic") return;
                if (!(await active(sessionID, event.created))) return;
                sessionState(sessions, sessionID).inbox.set(inboxID, item.type);
                return;
            }
            case "session.inbox.cancelled": {
                const { sessionID, inboxID } = event.data;
                sessions.get(sessionID)?.inbox.delete(inboxID);
                return;
            }
            case "session.inbox.delivered": {
                const { sessionID, inboxID } = event.data;
                if (!(await active(sessionID, event.created))) return;
                const state = sessionState(sessions, sessionID);
                state.turnAnchor = undefined;
                if (!state.inbox.has(inboxID)) {
                    // The turn kind may be unknown after a restart, but a
                    // delivered user/synthetic message still enters at this
                    // durable sequence. Never retain its prompt payload.
                    rememberSequence(state.seqs, inboxID, durableSequence(event, sessionID));
                    return;
                }
                const kind = state.inbox.get(inboxID);
                if (!kind) return;
                state.inbox.delete(inboxID);
                state.origin = kind;
                rememberSequence(state.seqs, inboxID, durableSequence(event, sessionID));
                return;
            }
            case "session.step.started": {
                const { sessionID, assistantMessageID } = event.data;
                if (!messageID(assistantMessageID)) return;
                if (!(await active(sessionID, event.created))) return;
                const state = sessionState(sessions, sessionID);
                // After a restart or eviction the next step may update an old
                // assistant row. Never substitute its new seq for insertion.
                const seen =
                    !state.seqs.has(assistantMessageID) &&
                    (state.replies.has(assistantMessageID) || (await sink.knownReply?.(sessionID, assistantMessageID)));
                rememberSequence(state.seqs, assistantMessageID, seen ? undefined : durableSequence(event, sessionID));
                if (state.origin === "user") state.turnAnchor ??= assistantMessageID;
                return;
            }
            case "session.text.ended": {
                const { sessionID, assistantMessageID, text } = event.data;
                if (text.trim().length === 0) return;
                if (!(await active(sessionID, event.created))) return;
                const state = sessionState(sessions, sessionID);
                // Never retain raw transcript text in memory. When previews are
                // disabled, keep only a visibility marker and no excerpt text.
                const allowed = output ? (await output()).previewReplies : true;
                const preview = allowed ? (extractPreview(text) ?? "") : "";
                const parts = state.visible.get(assistantMessageID);
                if (parts === undefined) state.visible.set(assistantMessageID, [preview]);
                else parts.push(preview);
                return;
            }
            case "session.step.ended": {
                const { sessionID, assistantMessageID, finish } = event.data;
                const state = sessions.get(sessionID);
                if (!state) return;
                const parts = state.visible.get(assistantMessageID);
                state.visible.delete(assistantMessageID);
                if (parts === undefined || parts.length === 0) return;
                if (state.replies.has(assistantMessageID) || !finishable(finish)) return;
                if (state.origin === "synthetic") return;
                if (state.origin === "unknown") {
                    // Do not guess whether a restart/missed delivery hid a synthetic turn.
                    await sink.gap();
                    return;
                }
                // Keep only the bounded preview candidate until execution settles.
                const policy = output ? await output() : undefined;
                const joined = parts.filter(Boolean).join("\n");
                state.candidates.set(
                    assistantMessageID,
                    policy?.previewReplies === false ? undefined : extractPreview(joined),
                );
                if (state.turnAnchor && state.seqs.has(assistantMessageID))
                    state.candidateAnchors.set(assistantMessageID, state.turnAnchor);
                return;
            }
            case "session.step.failed": {
                const state = sessions.get(event.data.sessionID);
                if (!state) return;
                // Failed steps, including retries, never contribute buffered text.
                state.visible.clear();
                state.candidates.clear();
                state.candidateAnchors.clear();
                return;
            }
            case "session.compaction.started":
            case "session.compaction.ended":
            case "session.compaction.failed": {
                const state = sessions.get(event.data.sessionID);
                if (!state) return;
                state.visible.clear();
                state.candidates.clear();
                state.candidateAnchors.clear();
                state.turnAnchor = undefined;
                return;
            }
            case "session.execution.started": {
                const state = sessions.get(event.data.sessionID);
                if (!state) return;
                state.visible.clear();
                state.candidates.clear();
                state.candidateAnchors.clear();
                return;
            }
            case "session.execution.succeeded": {
                const { sessionID } = event.data;
                const state = sessions.get(sessionID);
                if (!state) return;
                if (!(await active(sessionID, event.created))) return;
                if (state !== sessions.get(sessionID)) return;
                const candidates = [...state.candidates.entries()];
                state.candidates.clear();
                state.visible.clear();
                try {
                    const policy = output ? await output() : undefined;
                    for (const [assistantMessageID, preview] of candidates) {
                        if (state.replies.has(assistantMessageID)) continue;
                        state.replies.add(assistantMessageID);
                        // Only a short duplicate cache. The store's event versions
                        // reject older replays across restarts and evictions.
                        if (state.replies.size > 256) state.replies.delete(state.replies.values().next().value!);
                        const entry: Entry & { preview?: string } = {
                            source: sessionID,
                            event: `reply:${assistantMessageID}`,
                            version: 1,
                            at: event.created,
                            kind: "reply",
                            message: assistantMessageID,
                            ...(preview === undefined || policy?.previewReplies === false ? {} : { preview }),
                        };
                        await sink.put(entry, state.candidateAnchors.get(assistantMessageID));
                    }
                } finally {
                    state.candidateAnchors.clear();
                    state.turnAnchor = undefined;
                    if (state === sessions.get(sessionID)) state.origin = "unknown";
                }
                await verifiedAbsent(sessionID, state);
                // Every execution terminal resets origin; the next turn must prove itself
                // with a newly observed inbox delivery.
                state.origin = "unknown";
                return;
            }
            case "session.execution.failed":
            case "session.execution.interrupted": {
                const { sessionID } = event.data;
                const state = sessions.get(sessionID);
                if (!state) return;
                if (!(await active(sessionID, event.created))) return;
                state.visible.clear();
                state.candidates.clear();
                state.candidateAnchors.clear();
                state.turnAnchor = undefined;
                await verifiedAbsent(sessionID, state);
                state.origin = "unknown";
                return;
            }
            case "session.revert.committed": {
                const { sessionID, to } = event.data;
                if (!messageID(to) || !(await active(sessionID, event.created))) return;
                const state = sessions.get(sessionID);
                const boundarySeq = state?.seqs.get(to);
                const commit = durableSequence(event, sessionID);
                // A boundary observed only at or after this commit contradicts
                // even a named deletion. A stale event must not erase it.
                if (boundarySeq !== undefined && commit !== undefined && boundarySeq >= commit) {
                    await sink.gap();
                    return;
                }
                // Even if the boundary has aged out, the commit position can
                // prove that newer replies survived. Never infer a deletion
                // range from that partial evidence.
                const hasNewer =
                    state &&
                    commit !== undefined &&
                    [...state.seqs.values()].some((seq) => seq !== undefined && seq > commit);
                const proof: RevertProof | undefined =
                    state && (boundarySeq !== undefined || hasNewer) && commit !== undefined
                        ? { boundarySeq, commitSeq: commit, seqs: knownSequences(state.seqs) }
                        : undefined;
                if (state) {
                    const dropBuffered = (id: string): boolean => {
                        const seq = state.seqs.get(id);
                        if (commit !== undefined && seq !== undefined && seq > commit) return false;
                        if (proof?.boundarySeq === undefined) return true;
                        // An unknown buffered sequence could be in the reverted range.
                        return typeof seq !== "number" || seq >= proof.boundarySeq;
                    };
                    for (const id of state.visible.keys()) {
                        if (dropBuffered(id)) state.visible.delete(id);
                    }
                    for (const id of state.candidates.keys()) {
                        if (dropBuffered(id)) {
                            state.candidates.delete(id);
                            state.candidateAnchors.delete(id);
                        }
                    }
                    state.visible.delete(to);
                    state.candidates.delete(to);
                    if (!hasNewer) {
                        state.turnAnchor = undefined;
                        state.origin = "unknown";
                    }
                    // Retain bounded provenance across duplicate commits so a
                    // replay can't invalidate later replies or their excerpts.
                }
                if (proof?.boundarySeq === undefined || (state && [...state.replies].some((id) => !proof.seqs.has(id))))
                    await sink.gap();
                await sink.reverted?.(sessionID, to, proof);
                return;
            }
            case "session.deleted": {
                const { sessionID } = event.data;
                forget(sessions, ignoredForms, sessionID);
                await sink.deleted(sessionID);
                return;
            }
            case "session.moved": {
                const { sessionID } = event.data;
                // The bus routes a move to both source and destination locations.
                // Keep the source tracked only while it remains in this inbox's
                // exact project and location.
                if (event.data.projectID === ctx.location.project.id && here(ctx.location, event.data.location)) return;
                forget(sessions, ignoredForms, sessionID);
                await sink.deleted(sessionID);
                return;
            }
            case "permission.asked": {
                const { sessionID, id } = event.data;
                if (!id || !(await active(sessionID, event.created))) return;
                const state = sessionState(sessions, sessionID);
                state.permissions.add(id);
                const message = messageID(event.data.source?.messageID);
                await sink.put({
                    source: sessionID,
                    event: `permission:${id}`,
                    version: 1,
                    at: event.created,
                    kind: "request",
                    ...(message === undefined ? {} : { message }),
                    action: { kind: "permission", id },
                });
                return;
            }
            case "permission.replied": {
                const { sessionID, requestID } = event.data;
                sessions.get(sessionID)?.permissions.delete(requestID);
                await sink.settle(sessionID, "permission", requestID);
                return;
            }
            case "form.created": {
                const { form } = event.data;
                if (!form.id || !form.sessionID || form.sessionID === "global") return;
                if (!(await active(form.sessionID, event.created))) return;
                if (inboxForm(form.metadata)) {
                    ignoredForms.set(form.id, form.sessionID);
                    return;
                }
                const message = toolMessageID(form.metadata);
                await sink.put({
                    source: form.sessionID,
                    event: `form:${form.id}`,
                    version: 1,
                    at: event.created,
                    kind: "request",
                    ...(message === undefined ? {} : { message }),
                    action: { kind: "form", id: form.id },
                });
                return;
            }
            case "form.replied":
            case "form.cancelled": {
                const { sessionID, id } = event.data;
                if (ignoredForms.delete(id)) return;
                await sink.settle(sessionID, "form", id);
                return;
            }
        }
    };

    try {
        for await (const event of subscription) {
            if (signal.aborted) return;
            await handle(event);
        }
    } catch {
        if (signal.aborted) return;
        await sink.gap();
        return;
    }
    if (!signal.aborted) await sink.gap();
}
