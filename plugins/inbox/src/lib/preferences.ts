import { createHash } from "node:crypto";
import type { Filter, Preferences, PreferenceInput, State, Subscriptions, Values } from "./types.ts";

export const PREVIEW_REPLIES_DEFAULT = true;

export type PreferenceKey = keyof Values | "previewReplies";
export type PreferenceValue = string | number | boolean;
export type PreferenceInputValue = Omit<PreferenceInput, "key" | "value"> & {
    key: PreferenceKey | "all";
    value?: PreferenceValue;
};
type SavedValues = Partial<Values> & { version: number; previewReplies?: boolean };
type EffectiveValues = Values & { previewReplies: boolean };
type PreferenceSource = "ui" | "options" | "default";
export type EffectivePreferences = Preferences & {
    previewReplies: boolean;
    sources: Preferences["sources"] & { previewReplies: PreferenceSource };
};

const filters: Filter[] = ["review", "unread", "actions", "saved", "archived", "snoozed", "all"];
export function validFilter(value: unknown): value is Filter {
    return typeof value === "string" && filters.includes(value as Filter);
}
export function validDuration(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1440;
}
export function validPreviewReplies(value: unknown): value is boolean {
    return typeof value === "boolean";
}
function revision(input: unknown) {
    return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

// Only these display/action defaults may come from merged project options.
// An explicit UI preference always wins over options and built-in defaults.
export function preferences(state: State, options: Record<string, unknown>): EffectivePreferences {
    const saved = state.preferences as SavedValues | undefined;
    const base: Partial<EffectiveValues> = {};
    if (validFilter(options.defaultFilter)) base.defaultFilter = options.defaultFilter;
    if (validDuration(options.snoozeMinutes)) base.snoozeMinutes = options.snoozeMinutes;
    if (validPreviewReplies(options.previewReplies)) base.previewReplies = options.previewReplies;
    const source = (key: keyof EffectiveValues): PreferenceSource =>
        saved?.[key] !== undefined ? "ui" : base[key] !== undefined ? "options" : "default";
    return {
        defaultFilter: saved?.defaultFilter ?? base.defaultFilter ?? "review",
        snoozeMinutes: saved?.snoozeMinutes ?? base.snoozeMinutes ?? 60,
        previewReplies: saved?.previewReplies ?? base.previewReplies ?? PREVIEW_REPLIES_DEFAULT,
        sources: {
            defaultFilter: source("defaultFilter"),
            snoozeMinutes: source("snoozeMinutes"),
            previewReplies: source("previewReplies"),
        },
        revision: revision([base, saved]),
    } as EffectivePreferences;
}
export function setPreference(state: State, input: PreferenceInputValue, options: Record<string, unknown>): boolean {
    if (preferences(state, options).revision !== input.revision) return false;
    const next: SavedValues = {
        ...(state.preferences as SavedValues | undefined),
        version: (state.preferences?.version ?? 0) + 1,
    };
    if (input.key === "all" && input.value === undefined) state.preferences = { version: next.version };
    else {
        if (input.key === "defaultFilter") {
            if (input.value === undefined) delete next.defaultFilter;
            else if (validFilter(input.value)) next.defaultFilter = input.value;
            else return false;
        } else if (input.key === "snoozeMinutes") {
            if (input.value === undefined) delete next.snoozeMinutes;
            else if (validDuration(input.value)) next.snoozeMinutes = input.value;
            else return false;
        } else if (input.key === "previewReplies") {
            if (input.value === undefined) delete next.previewReplies;
            else if (validPreviewReplies(input.value)) {
                next.previewReplies = input.value;
                if (input.value === false) {
                    for (const item of state.items) for (const entry of item.entries) delete entry.preview;
                    for (const entry of state.pending) delete entry.preview;
                }
            } else return false;
        } else return false;
        state.preferences = next as State["preferences"];
    }
    // Resetting an override can inherit an options/default opt-out just as a
    // direct off choice does. In every effectively disabled state, delete
    // stored excerpts rather than merely hiding them.
    if (!preferences(state, options).previewReplies) {
        for (const item of state.items) for (const entry of item.entries) delete entry.preview;
        for (const entry of state.pending) delete entry.preview;
    }
    return true;
}
export function subscriptions(state: State): Subscriptions {
    const { sessions } = state.settings;
    return {
        sessions,
        excluded: state.enrollment?.excluded ?? [],
        autoSubscribe: state.enrollment?.autoSince != null,
        revision: revision([sessions, state.enrollment]),
    };
}
