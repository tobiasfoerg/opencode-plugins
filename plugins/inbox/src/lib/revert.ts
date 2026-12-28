import { remove } from "./attention.ts";
import type { Entry, State } from "./types.ts";

/** Bounded per-session message -> durable insertion sequence memory. */
export const MAX_TRACKED_SEQUENCES = 256;

export type RevertProof = {
    readonly commitSeq: number;
    /** Durable sequence of the committed boundary message's insertion event. */
    readonly boundarySeq: number | undefined;
    /** Known message id -> durable insertion sequence for the same session. */
    readonly seqs: ReadonlyMap<string, number>;
};

export type RevertOutcome = "exact" | "unknown";

function record(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
}

function isSequence(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * V2 durable event envelope sequence, usable only when it belongs to this
 * session aggregate. Missing or malformed envelopes prove nothing.
 */
export function durableSequence(event: unknown, sessionID: string): number | undefined {
    const durable = record(record(event)?.durable);
    if (!durable) return undefined;
    if (durable.aggregateID !== sessionID || durable.version !== 1) return undefined;
    return isSequence(durable.seq) ? durable.seq : undefined;
}

/**
 * Remember only a message id and its insertion sequence (never prompt content
 * or metadata). An update can repeat step.started without inserting a row.
 * Conflicting observations invalidate the sequence for that message.
 */
export function rememberSequence(
    seqs: Map<string, number | undefined>,
    message: string,
    seq: number | undefined,
): void {
    if (message.length === 0) return;
    if (seqs.has(message)) {
        if (seqs.get(message) !== seq) seqs.set(message, undefined);
        return;
    }
    if (isSequence(seq)) {
        for (const [other, position] of seqs) {
            if (position !== seq) continue;
            seqs.set(other, undefined);
            seq = undefined;
            break;
        }
    }
    seqs.set(message, isSequence(seq) ? seq : undefined);
    if (seqs.size <= MAX_TRACKED_SEQUENCES) return;
    const oldest = seqs.keys().next().value;
    if (oldest !== undefined) seqs.delete(oldest);
}

/** Copy only proven numeric sequences for handing to the sink. */
export function knownSequences(seqs: ReadonlyMap<string, number | undefined>): Map<string, number> {
    const known = new Map<string, number>();
    for (const [message, seq] of seqs) {
        if (isSequence(seq)) known.set(message, seq);
    }
    return known;
}

export function replyMessage(entry: Entry): string | undefined {
    if (entry.message !== undefined && entry.message.length > 0) return entry.message;
    if (!entry.event.startsWith("reply:")) return undefined;
    const message = entry.event.slice("reply:".length);
    return message.length > 0 ? message : undefined;
}

/**
 * The projector deletes the boundary and later messages. Check each receipt
 * independently: one unknown old reply must not block removal of a proven
 * deletion. Redact only excerpts whose survival we cannot establish.
 */
export function applyRevert(state: State, source: string, message: string, proof?: RevertProof): RevertOutcome {
    const boundary = proof?.seqs.get(message);
    const commit = proof?.commitSeq;
    const verified = isSequence(boundary) && boundary === proof?.boundarySeq && isSequence(commit) && boundary < commit;
    let exact = verified;
    remove(state, (entry) => {
        if (entry.source !== source || entry.kind !== "reply") return false;
        const id = replyMessage(entry);
        const seq = id && proof?.seqs.get(id);
        if (isSequence(seq) && isSequence(commit) && seq >= commit) {
            if (id === message || seq === commit) exact = false;
            return false;
        }
        if (id === message) return true;
        if (verified && isSequence(seq) && seq !== boundary) return seq > boundary;
        exact = false;
        delete entry.preview;
        return false;
    });
    if (!exact) state.gap = true;
    return exact ? "exact" : "unknown";
}
