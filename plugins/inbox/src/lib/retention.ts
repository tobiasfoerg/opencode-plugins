import type { Item, State } from "./types.ts";

const delay = 30 * 24 * 60 * 60 * 1000;

// Schema 1 readers reject unknown fields but preserve the integer version map.
// A receipt clock is keyed by the exact personal and content versions it dates.
// Event keys are JSON arrays, so this namespace cannot collide with a source.
const prefix = "attended:";
function clock(item: Item, edit = item.edit ?? 0) {
    return prefix + JSON.stringify([item.id, item.revision, edit]);
}

function eligible(item: Item) {
    const [entry] = item.entries;
    return (
        item.revision > 0 &&
        item.read === item.revision &&
        !item.saved &&
        item.entries.length === 1 &&
        entry.kind === "reply" &&
        !entry.action &&
        !entry.work &&
        (!item.archived || entry.preview !== undefined)
    );
}

export function forgetActivity(state: State, item: Item) {
    delete state.versions[clock(item)];
}

/** Called under the store lock immediately after an accepted personal edit. */
export function recordActivity(state: State, item: Item, now: number) {
    delete state.versions[clock(item, (item.edit ?? 0) - 1)];
    if (eligible(item)) state.versions[clock(item)] = now;
}

/** Only run for trusted, verified sources. Older readers may have edited an
 * item without dating it; an unknown receipt always gets the full grace period. */
export function archiveAttended(state: State, sources: ReadonlySet<string>, now: number, startup = false) {
    const stale = startup ? new Set(Object.keys(state.versions).filter((key) => key.startsWith(prefix))) : undefined;
    for (const item of state.items) {
        if (!eligible(item)) continue;
        const key = clock(item);
        stale?.delete(key);
        const entry = item.entries[0];
        if (!sources.has(entry.source)) continue;
        const last = state.versions[key];
        if (!Number.isSafeInteger(last) || last < 0) {
            state.versions[key] = now;
            continue;
        }
        if (now - Math.max(last, entry.at, item.snooze) < delay) continue;
        delete state.versions[key];
        delete entry.preview;
        item.archived = true;
        item.edit = (item.edit ?? 0) + 1;
    }
    if (stale) for (const key of stale) delete state.versions[key];
}
