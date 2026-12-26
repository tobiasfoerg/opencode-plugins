import { createHash } from "node:crypto";
import { validPreview } from "./preview.ts";
import { validDuration, validFilter, validPreviewReplies } from "./preferences.ts";
import type { Plugin } from "@opencode/plugin";
import type { Action, Entry, Grant, Item, Settings, State, Store } from "./types.ts";

type Seen = Set<object>;

const locks = new Map<string, Promise<void>>();

function invalid(path: string, expected: string): never {
    throw new Error(`Invalid Inbox state at ${path || "root"}: expected ${expected}`);
}

function object<T>(value: unknown, path: string, seen: Seen, read: (value: Record<string, unknown>) => T): T {
    if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(path, "plain object");
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalid(path, "plain object");
    if (seen.has(value)) invalid(path, "acyclic value");
    seen.add(value);
    try {
        return read(value as Record<string, unknown>);
    } finally {
        seen.delete(value);
    }
}

function list<T>(value: unknown, path: string, seen: Seen, read: (value: unknown, path: string) => T): T[] {
    if (!Array.isArray(value)) invalid(path, "array");
    if (seen.has(value)) invalid(path, "acyclic value");
    seen.add(value);
    try {
        const result: T[] = [];
        for (let index = 0; index < value.length; index++) {
            result.push(read(value[index], `${path}[${index}]`));
        }
        return result;
    } finally {
        seen.delete(value);
    }
}

function fields(
    value: Record<string, unknown>,
    path: string,
    required: readonly string[],
    optional: readonly string[] = [],
): void {
    const allowed = new Set([...required, ...optional]);
    for (const key of Object.keys(value)) {
        if (!allowed.has(key)) throw new Error(`Invalid Inbox state at ${path || "root"}: unexpected field`);
    }
    for (const key of required) {
        if (!Object.hasOwn(value, key)) throw new Error(`Invalid Inbox state at ${path || "root"}: missing field`);
    }
}

function present(value: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(value, key) && value[key] !== undefined;
}

function nonEmptyString(value: unknown, path: string): string {
    if (typeof value !== "string" || value.length === 0) invalid(path, "non-empty string");
    return value;
}

function text(value: unknown, path: string): string {
    if (typeof value !== "string") invalid(path, "string");
    return value;
}

function number(value: unknown, path: string, integer: boolean): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
        invalid(path, integer ? "non-negative integer" : "non-negative finite number");
    }
    return value === 0 ? 0 : value;
}

function positiveInteger(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) invalid(path, "positive integer");
    return value;
}

function signedInteger(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isInteger(value)) invalid(path, "integer");
    return value === 0 ? 0 : value;
}

function flag(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") invalid(path, "boolean");
    return value;
}

function put<T>(target: Record<string, T>, key: string, value: T): void {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function grant(value: unknown, path: string, seen: Seen): Grant {
    return object(value, path, seen, (value) => {
        fields(value, path, ["source"], ["event", "work"]);
        const result: Grant = { source: nonEmptyString(value.source, `${path}.source`) };
        if (present(value, "event")) result.event = nonEmptyString(value.event, `${path}.event`);
        if (present(value, "work")) result.work = nonEmptyString(value.work, `${path}.work`);
        return result;
    });
}

function action(value: unknown, path: string, seen: Seen): Action {
    return object(value, path, seen, (value) => {
        const kind = value.kind;
        if (kind === "manual") {
            fields(value, path, ["kind"]);
            return { kind };
        }
        if (kind !== "permission" && kind !== "form") {
            invalid(`${path}.kind`, "manual, permission or form");
        }
        fields(value, path, ["kind", "id"]);
        return { kind, id: nonEmptyString(value.id, `${path}.id`) };
    });
}

function entry(value: unknown, path: string, seen: Seen): Entry {
    return object(value, path, seen, (value) => {
        fields(
            value,
            path,
            ["source", "event", "version", "at", "kind"],
            ["message", "work", "text", "preview", "action", "resolved"],
        );
        const kind = value.kind;
        if (kind !== "reply" && kind !== "highlight" && kind !== "request") {
            invalid(`${path}.kind`, "reply, highlight or request");
        }
        const result: Entry = {
            source: nonEmptyString(value.source, `${path}.source`),
            event: nonEmptyString(value.event, `${path}.event`),
            version: positiveInteger(value.version, `${path}.version`),
            at: number(value.at, `${path}.at`, false),
            kind,
        };
        if (present(value, "message")) result.message = nonEmptyString(value.message, `${path}.message`);
        if (present(value, "work")) result.work = nonEmptyString(value.work, `${path}.work`);
        if (present(value, "text")) result.text = text(value.text, `${path}.text`);
        if (present(value, "preview")) {
            if (kind !== "reply" || !validPreview(value.preview)) invalid(`${path}.preview`, "bounded reply preview");
            result.preview = value.preview;
        }
        if (present(value, "action")) result.action = action(value.action, `${path}.action`, seen);
        if (present(value, "resolved")) {
            if (result.action || kind === "reply" || /^(permission|form):/.test(result.event))
                invalid(path, "resolved manual follow-up");
            result.resolved = flag(value.resolved, `${path}.resolved`);
        }
        return result;
    });
}

function item(value: unknown, path: string, seen: Seen): Item {
    return object(value, path, seen, (value) => {
        fields(value, path, ["id", "revision", "entries", "read", "saved", "archived", "snooze"], ["edit"]);
        return {
            id: nonEmptyString(value.id, `${path}.id`),
            revision: number(value.revision, `${path}.revision`, true),
            ...(present(value, "edit") ? { edit: number(value.edit, `${path}.edit`, true) } : {}),
            entries: list(value.entries, `${path}.entries`, seen, (entryValue, entryPath) =>
                entry(entryValue, entryPath, seen),
            ),
            read: number(value.read, `${path}.read`, true),
            saved: flag(value.saved, `${path}.saved`),
            archived: flag(value.archived, `${path}.archived`),
            snooze: number(value.snooze, `${path}.snooze`, false),
        };
    });
}

function settings(value: unknown, path: string, seen: Seen): Settings {
    return object(value, path, seen, (value) => {
        fields(value, path, ["sessions", "grants"], ["coordinator"]);
        const result: Settings = {
            sessions: list(value.sessions, `${path}.sessions`, seen, (session, sessionPath) =>
                nonEmptyString(session, sessionPath),
            ),
            grants: list(value.grants, `${path}.grants`, seen, (grantValue, grantPath) =>
                grant(grantValue, grantPath, seen),
            ),
        };
        if (present(value, "coordinator")) {
            result.coordinator = nonEmptyString(value.coordinator, `${path}.coordinator`);
        }
        return result;
    });
}

function numbers(
    value: unknown,
    path: string,
    seen: Seen,
    read: (value: unknown, path: string) => number,
): Record<string, number> {
    return object(value, path, seen, (value) => {
        const result: Record<string, number> = {};
        for (const key of Object.keys(value)) {
            put(result, key, read(value[key], `${path}.<entry>`));
        }
        return result;
    });
}

function validate(value: unknown): State {
    const seen: Seen = new Set();
    return object(value, "", seen, (value) => {
        fields(
            value,
            "",
            ["schema", "settings", "since", "items", "pending", "versions", "gap", "sequence"],
            ["preferences", "enrollment"],
        );
        if (value.schema !== 1) invalid("schema", "1");
        const state: State = {
            schema: 1,
            settings: settings(value.settings, "settings", seen),
            since: numbers(value.since, "since", seen, (entry, entryPath) => number(entry, entryPath, false)),
            items: list(value.items, "items", seen, (itemValue, itemPath) => item(itemValue, itemPath, seen)),
            pending: list(value.pending, "pending", seen, (entryValue, entryPath) =>
                entry(entryValue, entryPath, seen),
            ),
            versions: numbers(value.versions, "versions", seen, signedInteger),
            gap: flag(value.gap, "gap"),
            sequence: number(value.sequence, "sequence", true),
        };
        // Legacy schema 1 documents may omit preferences, enrollment or newer
        // preference fields. Preserve them as absent instead of rewriting or
        // dropping stored subscriptions and items on load.
        if (present(value, "preferences"))
            state.preferences = object(value.preferences, "preferences", seen, (p) => {
                fields(p, "preferences", ["version"], ["defaultFilter", "snoozeMinutes", "previewReplies"]);
                if (p.defaultFilter !== undefined && !validFilter(p.defaultFilter))
                    invalid("defaultFilter", "known filter");
                if (p.snoozeMinutes !== undefined && !validDuration(p.snoozeMinutes))
                    invalid("snoozeMinutes", "valid duration");
                if (p.previewReplies !== undefined && !validPreviewReplies(p.previewReplies))
                    invalid("previewReplies", "boolean");
                return {
                    version: number(p.version, "version", true),
                    ...(p.defaultFilter ? { defaultFilter: p.defaultFilter } : {}),
                    ...(p.snoozeMinutes ? { snoozeMinutes: p.snoozeMinutes } : {}),
                    ...(p.previewReplies !== undefined ? { previewReplies: p.previewReplies } : {}),
                } as State["preferences"];
            });
        if (present(value, "enrollment"))
            state.enrollment = object(value.enrollment, "enrollment", seen, (e) => {
                fields(e, "enrollment", ["version", "included", "excluded", "autoSince"]);
                return {
                    version: number(e.version, "version", true),
                    included: list(e.included, "included", seen, nonEmptyString),
                    excluded: list(e.excluded, "excluded", seen, nonEmptyString),
                    autoSince: e.autoSince === null ? null : number(e.autoSince, "autoSince", true),
                };
            });
        return state;
    });
}

function same(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true;
    if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index++) {
            if (!same(left[index], right[index])) return false;
        }
        return true;
    }
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
        if (!Object.hasOwn(b, key) || !same(a[key], b[key])) return false;
    }
    return true;
}

export function emptyState(): State {
    return {
        schema: 1,
        settings: { sessions: [], grants: [] },
        since: {},
        items: [],
        pending: [],
        versions: {},
        gap: false,
        sequence: 0,
    };
}

function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = previous.then(
        () => gate,
        () => gate,
    );
    locks.set(key, tail);
    return (async () => {
        await previous.catch(() => undefined);
        try {
            return await work();
        } finally {
            release();
            if (locks.get(key) === tail) locks.delete(key);
        }
    })();
}

export function createStore(storage: Pick<Plugin.Context["storage"], "get" | "set">, scope: string): Store {
    const key = createHash("sha256").update(scope).digest("hex");

    async function load(): Promise<State> {
        const saved = await storage.get(key);
        return saved === undefined ? emptyState() : validate(saved);
    }

    return {
        read<T>(fn: (state: State) => T | Promise<T>): Promise<T> {
            return exclusive(key, async () => fn(await load()));
        },
        update<T>(fn: (state: State) => T | Promise<T>): Promise<T> {
            return exclusive(key, async () => {
                const state = await load();
                const before = validate(state);
                const result = await fn(state);
                const committed = validate(state);
                if (!same(before, committed)) {
                    await storage.set(key, committed as unknown as Parameters<typeof storage.set>[1]);
                }
                return result;
            });
        },
    };
}
