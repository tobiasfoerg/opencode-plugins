import { configure } from "./scope.ts";
import { subscriptions } from "./preferences.ts";
import type { Settings, State, SubscriptionInput } from "./types.ts";

export function reconcile(state: State, config: Settings, manage: boolean, now: number) {
    if (!manage && state.enrollment && (state.enrollment.included.length || state.enrollment.autoSince !== null)) {
        state.enrollment.included = [];
        state.enrollment.autoSince = null;
        state.enrollment.version++;
    }
    const sessions = [...new Set([...config.sessions, ...(state.enrollment?.included ?? [])])].filter(
        (id) => !state.enrollment?.excluded.includes(id),
    );
    if (state.settings.sessions.some((id) => sessions.includes(id))) state.gap = true;
    // Never redirect direct handoffs when their destination is disabled.
    configure(
        state,
        { ...config, sessions, grants: !config.coordinator && sessions[0] !== config.sessions[0] ? [] : config.grants },
        now,
    );
}

export function enroll(state: State, config: Settings, target: string, enable: boolean, now: number) {
    if (state.settings.sessions.includes(target) === enable) return false;
    const choices = (state.enrollment ??= { included: [], excluded: [], autoSince: null, version: 0 });
    choices.version++;
    choices.included = choices.included.filter((id) => id !== target);
    choices.excluded = choices.excluded.filter((id) => id !== target);
    if (!enable) {
        choices.excluded.push(target);
        const { coordinator, grants, sessions } = state.settings;
        configure(
            state,
            {
                ...state.settings,
                sessions: sessions.filter((id) => id !== target),
                grants: !coordinator && sessions[0] === target ? [] : grants,
            },
            now,
        );
    } else {
        if (!config.sessions.includes(target)) choices.included.push(target);
        const direct = !config.coordinator && config.sessions[0] === target;
        const sessions = direct ? [target, ...state.settings.sessions] : [...state.settings.sessions, target];
        configure(state, { ...state.settings, sessions, grants: direct ? config.grants : state.settings.grants }, now);
    }
    return true;
}

export function updateSubscription(state: State, config: Settings, input: SubscriptionInput, now: number) {
    if (input.revision !== subscriptions(state).revision) return false;
    if (input.op === "enable" || input.op === "disable")
        return enroll(state, config, input.target ?? input.sessionID, input.op === "enable", now);
    if (input.target !== undefined || (input.op !== "autoOn" && input.op !== "autoOff")) return false;
    if ((state.enrollment?.autoSince != null) === (input.op === "autoOn")) return false;
    const choices = (state.enrollment ??= { included: [], excluded: [], autoSince: null, version: 0 });
    choices.autoSince = input.op === "autoOn" ? now : null;
    choices.version++;
    return true;
}
