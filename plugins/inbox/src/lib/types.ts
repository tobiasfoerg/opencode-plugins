// One server-owned document per project, directory and workspace.
export type Grant = { source: string; event?: string; work?: string };
export type Settings = { sessions: string[]; grants: Grant[]; coordinator?: string };
export type Action = { kind: "manual" } | { kind: "permission" | "form"; id: string };
export type Entry = {
    source: string;
    event: string;
    version: number;
    at: number;
    kind: "reply" | "highlight" | "request";
    message?: string;
    work?: string;
    text?: string;
    /** Optional display snippet for an assistant reply, never transcript content. */
    preview?: string;
    action?: Action;
    resolved?: boolean;
};
export type Item = {
    id: string;
    revision: number;
    edit?: number;
    entries: Entry[];
    read: number;
    saved: boolean;
    archived: boolean;
    snooze: number;
};
export type State = {
    preferences?: Partial<Values> & { version: number };
    enrollment?: { included: string[]; excluded: string[]; autoSince: number | null; version: number };
    schema: 1;
    settings: Settings;
    since: Record<string, number>;
    items: Item[];
    pending: Entry[];
    versions: Record<string, number>;
    gap: boolean;
    sequence: number;
};
export type Filter = "review" | "unread" | "actions" | "saved" | "archived" | "snoozed" | "all";
export type Change = {
    id: string;
    revision: number;
    edit?: number;
    op: "read" | "unread" | "resolve" | "reopen" | "save" | "unsave" | "archive" | "restore" | "snooze" | "unsnooze";
    until?: number;
};
export type BulkInput = {
    sessionID: string;
    filter: Filter;
    op: "read" | "unread";
    items: Array<{ id: string; revision: number; edit: number }>;
};
export type Row = {
    edit?: number;
    resolved?: boolean;
    id: string;
    revision: number;
    source: string;
    message?: string;
    /** First assistant message in this observed turn, for Rune's anchor. */
    turnAnchor?: string;
    /** Optional bounded, single-line preview when previewReplies is enabled. */
    preview?: string;
    at: number;
    kind: Entry["kind"];
    unread: boolean;
    saved: boolean;
    archived: boolean;
    snooze: number;
    action?: Action["kind"];
    group?: string;
};
export type Query = { sessionID: string; filter?: Filter };
export type Values = { defaultFilter: Filter; snoozeMinutes: number; previewReplies?: boolean };
export type PreferenceSource = "ui" | "options" | "default";
/**
 * `previewReplies` is always present on service views. It is optional in this
 * type only so older preference values and readers remain compatible.
 */
export type Preferences = Values & {
    sources: { defaultFilter: PreferenceSource; snoozeMinutes: PreferenceSource; previewReplies?: PreferenceSource };
    revision: string;
};
export type PreferenceInput = {
    sessionID: string;
    revision: string;
    key: keyof Values | "all";
    value?: string | number | boolean;
};
export type Subscriptions = { revision: string; sessions: string[]; excluded: string[]; autoSubscribe: boolean };
export type SubscriptionInput = {
    sessionID: string;
    revision: string;
    op: "enable" | "disable" | "autoOn" | "autoOff";
    target?: string;
};
export type View = {
    enabled: boolean;
    gap: boolean;
    rows: Row[];
    /** Verified, same-location session titles for visible conversations only. */
    names?: Record<string, string>;
    unavailable?: boolean;
    writable?: boolean;
    preferences?: Preferences;
    subscriptions?: Subscriptions;
};
export type Review = {
    /** Server-only form capabilities. Never projected onto the RPC surface. */
    cleanup?: import("./cleanup.ts").Cleanup;
    subscription?: (input: SubscriptionInput, expiresAt?: number) => Promise<boolean>;
    list(query: Query): Promise<View>;
    // Omitted unless the operator explicitly trusts the single-owner server.
    // Native opens can recheck their form after access checks, under the
    // store lock. This local callback must never call back into the store.
    change?: (
        sessionID: string,
        change: Change,
        expiresAt?: number,
        canCommit?: () => Promise<boolean>,
    ) => Promise<boolean>;
    bulk?: (sessionID: string, input: Omit<BulkInput, "sessionID">, expiresAt?: number) => Promise<boolean>;
    undoBulk?: Review["bulk"];
};
export type Store = {
    read<T>(fn: (state: State) => T | Promise<T>): Promise<T>;
    update<T>(fn: (state: State) => T | Promise<T>): Promise<T>;
};
