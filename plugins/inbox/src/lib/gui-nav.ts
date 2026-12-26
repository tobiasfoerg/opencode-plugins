import type { Row as InboxRow } from "./types.ts";

export type JumpOutcome =
    | { kind: "message"; source: string; message: string }
    | { kind: "session"; source: string; exactUnavailable: boolean }
    | { kind: "failed"; source: string };

export type NavigationServices = {
    target: string;
    timeline?: TimelineService;
    tabs?: TabsService;
};

export type NavigationNotice = { text: string; error: boolean };

export function canJumpToMessage(row: InboxRow, timeline?: TimelineService): boolean {
    return Boolean(row.message && timeline && typeof timeline.ScrollToMessage === "function");
}

/**
 * Try an exact timeline jump when the row has a message id and the host can
 * scroll to it. Otherwise open the source session and say so, never claiming
 * the message itself was opened.
 */
export function jumpToRow(row: InboxRow, services: NavigationServices): JumpOutcome {
    const { target, timeline, tabs } = services;
    if (row.message && canJumpToMessage(row, timeline)) {
        try {
            if (timeline!.ScrollToMessage(row.source, row.message, { highlight: true })) {
                return { kind: "message", source: row.source, message: row.message };
            }
        } catch {
            // Fall back to the source session below.
        }
    }
    if (tabs && typeof tabs.Open === "function") {
        try {
            const tab = tabs.Open({ server: target, sessionId: row.source, focus: true });
            if (tab) return { kind: "session", source: row.source, exactUnavailable: Boolean(row.message) };
        } catch {
            // Report the source session as unavailable below.
        }
    }
    return { kind: "failed", source: row.source };
}

export function navigationMessage(outcome: JumpOutcome, label?: (source: string) => string): NavigationNotice {
    const session = label?.(outcome.source) ?? "the source conversation";
    if (outcome.kind === "message") {
        return {
            text: `Opened the item in ${session}.`,
            error: false,
        };
    }
    if (outcome.kind === "session") {
        return {
            text: outcome.exactUnavailable ? `Exact item jump unavailable. Opened ${session}.` : `Opened ${session}.`,
            error: false,
        };
    }
    return {
        text: `Could not open ${session}. Open it from the conversation list or retry.`,
        error: true,
    };
}
