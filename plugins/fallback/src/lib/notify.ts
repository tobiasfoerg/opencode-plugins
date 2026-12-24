import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { format } from "./chains.ts";
import type { SwitchNotice } from "./types.ts";

export type FailureKind = "blocked" | "exhausted" | "no-chain";

export type FailureNoticeInput = {
    sessionID: string;
    agent?: string | null;
    model?: string | null;
    reason: string;
    kind?: FailureKind;
    eventID?: string;
    attempted?: string[];
};

type PendingHop = SwitchNotice & {
    step?: string;
    verified?: boolean;
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const messageID = (...parts: unknown[]) => `msg_${digest(JSON.stringify(["fallback", ...parts]))}`;

function sentence(reason: string) {
    const value = reason.replace(/\s+/g, " ").trim().slice(0, 240);
    if (!value) return "Provider unavailable.";
    return /[.!?]$/.test(value) ? value : value + ".";
}

export function notifications(ctx: Plugin.Context, signal: AbortSignal) {
    const scope = ctx.location;
    const pending = new Map<string, PendingHop>();
    const pendingFailure = new Map<string, FailureNoticeInput>();
    const pendingBlocked = new Map<string, FailureNoticeInput>();
    const parked = new Map<string, Array<() => Promise<void>>>();
    const active = new Set<string>();
    const turns = new Map<string, string>();
    let turnsCreated = 0;
    let watching: Promise<void> | undefined;

    async function check(id: string) {
        const info = await ctx.session.get({ sessionID: id });
        if (typeof info.id === "string" && info.id !== id) throw new Error("Session identity changed.");
        if (scope) {
            if (
                !scope.directory ||
                info.location?.directory !== scope.directory ||
                ("workspaceID" in info.location! ? info.location.workspaceID : undefined) !==
                    ("workspaceID" in scope ? scope.workspaceID : undefined) ||
                info.projectID !== scope.project.id
            )
                throw new Error("Open a session in this project.");
        }
        return info;
    }

    function eventScope(event: { location?: { directory?: string; workspaceID?: string } }) {
        if (!scope?.directory || !event.location) return true;
        if (event.location.directory !== scope.directory) return false;
        if (event.location.workspaceID !== undefined && event.location.workspaceID !== scope.workspaceID) return false;
        return true;
    }

    function turnToken(sessionID: string) {
        return turns.get(sessionID) ?? "session";
    }

    function turn(sessionID: string, id?: string) {
        if (typeof id === "string" && id) turns.set(sessionID, id);
        else turns.set(sessionID, `turn_${++turnsCreated}`);
    }

    function switched(notice: SwitchNotice) {
        if (signal.aborted) return;
        pending.set(notice.sessionID, { ...notice, verified: false });
    }

    async function send(target: string, id: string, text: string, description: string) {
        if (signal.aborted) return;
        try {
            await ctx.session.synthetic({ id, sessionID: target, resume: false, text, description });
        } catch {
            // Notifications are best effort and must never affect routing.
        }
    }

    function park(target: string, task: () => Promise<void>) {
        const queue = parked.get(target) ?? [];
        queue.push(task);
        parked.set(target, queue);
    }

    async function flush(target: string) {
        const queue = parked.get(target);
        if (!queue) return;
        parked.delete(target);
        for (const task of queue) await task();
    }

    async function parentOf(info: Awaited<ReturnType<typeof check>>, sessionID: string) {
        const parentID = info.parentID;
        if (!parentID || parentID === sessionID || info.fork) return;
        try {
            const parent = await check(parentID);
            if (parent.id !== parentID || parent.fork || parentID === sessionID) return;
            return parent;
        } catch {
            return;
        }
    }

    // Retry exhaustion and request hooks run while a failed execution is
    // still live. Queue until its terminal event so the notice cannot become
    // input that starts inference or another fallback in the same turn.
    function fail(input: FailureNoticeInput) {
        if (signal.aborted) return;
        pendingFailure.set(input.sessionID, input);
    }

    async function notifyFailure(input: FailureNoticeInput) {
        if (signal.aborted) return;
        let info: Awaited<ReturnType<typeof check>>;
        try {
            info = await check(input.sessionID);
        } catch {
            return;
        }
        const kind = input.kind ?? "blocked";
        const agent = input.agent ?? info.agent ?? null;
        const reason = sentence(input.reason);
        const label = agent ? ` for ${agent}` : "";
        const key = input.eventID ?? `${turnToken(input.sessionID)}:${input.model ?? ""}:${agent ?? ""}:${reason}`;
        const texts =
            kind === "exhausted"
                ? {
                      session: `Fallback exhausted${label}: ${reason} No unattempted backup remains; check /fallback status or run /fallback reset after recovery.`,
                      parent: `Child session ${input.sessionID}${agent ? ` (${agent})` : ""} is blocked: fallback exhausted. ${reason} Open that session or check /fallback status.`,
                  }
                : kind === "no-chain"
                  ? {
                        session: `Fallback stopped${label}: ${reason} No usable fallback chain is configured; check /fallback settings or select a model.`,
                        parent: `Child session ${input.sessionID}${agent ? ` (${agent})` : ""} is blocked: no usable fallback chain. ${reason} Open that session or check /fallback settings.`,
                    }
                  : {
                        session: `Fallback blocked this request${label}: ${reason}`,
                        parent: `Child session ${input.sessionID}${agent ? ` (${agent})` : ""} is blocked: ${reason} Open that session or check /fallback settings.`,
                    };
        const text = "Fallback could not route this request. Check the session notice or Fallback settings.";
        const base = ["failure", kind, input.sessionID, key, reason];
        await send(input.sessionID, messageID(...base, input.sessionID), text, texts.session);
        const parent = await parentOf(info, input.sessionID);
        if (!parent) return;
        const alert = () => send(parent.id, messageID(...base, parent.id), text, texts.parent);
        if (active.has(parent.id)) park(parent.id, alert);
        else await alert();
    }

    async function blocked(input: FailureNoticeInput) {
        if (signal.aborted) return;
        if (active.has(input.sessionID)) {
            pendingBlocked.set(input.sessionID, input);
            return;
        }
        await notifyFailure(input);
    }

    async function contentFilter(sessionID: string, eventID: string) {
        if (signal.aborted) return;
        let info: Awaited<ReturnType<typeof check>>;
        try {
            info = await check(sessionID);
        } catch {
            return;
        }
        const id = (target: string) => messageID("content-filter", eventID, target);
        await send(
            sessionID,
            id(sessionID),
            "Provider content policy blocked a request. No action required.",
            "Blocked by the provider’s content policy. Fallback stopped without retrying.",
        );
        const parent = await parentOf(info, sessionID);
        if (parent) {
            const alert = () =>
                send(
                    parent.id,
                    id(parent.id),
                    "Provider content policy blocked a request. No action required.",
                    `A subagent (${sessionID}) was blocked by the provider’s content policy. Fallback stopped without retrying.`,
                );
            if (active.has(parent.id)) park(parent.id, alert);
            else await alert();
        }
    }

    async function success(hop: PendingHop, eventID: string) {
        if (signal.aborted) return;
        try {
            await check(hop.sessionID);
        } catch {
            return;
        }
        const reason = sentence(hop.reason);
        await send(
            hop.sessionID,
            messageID("success", eventID, hop.sessionID),
            "Automatic fallback succeeded. No action required.",
            `Automatic fallback succeeded for ${hop.agent}: ${hop.from} → ${hop.to} · ${reason}`,
        );
    }

    function watch() {
        if (watching) return watching;
        watching = (async () => {
            const events = ctx.event.subscribe({
                signal,
                types: [
                    "session.step.started",
                    "session.step.ended",
                    "session.step.failed",
                    "session.execution.started",
                    "session.execution.succeeded",
                    "session.execution.failed",
                    "session.execution.interrupted",
                    "session.deleted",
                ],
            });
            for await (const event of events) {
                if (signal.aborted) return;
                if (!eventScope(event)) continue;
                switch (event.type) {
                    case "session.execution.started":
                        active.add(event.data.sessionID);
                        break;
                    case "session.step.started": {
                        const hop = pending.get(event.data.sessionID);
                        if (!hop || event.data.agent !== hop.agent || format(event.data.model) !== hop.to) continue;
                        hop.step = event.data.assistantMessageID;
                        hop.verified = false;
                        break;
                    }
                    case "session.step.ended": {
                        const hop = pending.get(event.data.sessionID);
                        if (!hop?.step || hop.step !== event.data.assistantMessageID) continue;
                        hop.verified = true;
                        break;
                    }
                    case "session.step.failed": {
                        const hop = pending.get(event.data.sessionID);
                        if (!hop?.step || hop.step !== event.data.assistantMessageID) continue;
                        pending.delete(event.data.sessionID);
                        break;
                    }
                    case "session.execution.succeeded": {
                        const sessionID = event.data.sessionID;
                        active.delete(sessionID);
                        const hop = pending.get(sessionID);
                        if (hop) {
                            pending.delete(sessionID);
                            if (hop.verified) await success(hop, event.id);
                        }
                        pendingFailure.delete(sessionID);
                        const queued = pendingBlocked.get(sessionID);
                        if (queued) {
                            pendingBlocked.delete(sessionID);
                            await notifyFailure(queued);
                        }
                        await flush(sessionID);
                        break;
                    }
                    case "session.execution.failed": {
                        const sessionID = event.data.sessionID;
                        active.delete(sessionID);
                        pending.delete(sessionID);
                        const failure = pendingFailure.get(sessionID);
                        if (failure) {
                            pendingFailure.delete(sessionID);
                            await notifyFailure(failure);
                        }
                        const queued = pendingBlocked.get(sessionID);
                        if (queued) {
                            pendingBlocked.delete(sessionID);
                            await notifyFailure(queued);
                        }
                        await flush(sessionID);
                        break;
                    }
                    case "session.execution.interrupted": {
                        const sessionID = event.data.sessionID;
                        active.delete(sessionID);
                        pending.delete(sessionID);
                        pendingFailure.delete(sessionID);
                        const queued = pendingBlocked.get(sessionID);
                        if (queued) {
                            pendingBlocked.delete(sessionID);
                            await notifyFailure(queued);
                        }
                        await flush(sessionID);
                        break;
                    }
                    case "session.deleted": {
                        const sessionID = event.data.sessionID;
                        pending.delete(sessionID);
                        pendingFailure.delete(sessionID);
                        pendingBlocked.delete(sessionID);
                        parked.delete(sessionID);
                        active.delete(sessionID);
                        turns.delete(sessionID);
                        break;
                    }
                }
            }
        })();
        return watching;
    }

    return { turn, switched, blocked, fail, contentFilter, watch };
}

export type Notifications = ReturnType<typeof notifications>;
