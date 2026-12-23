import type { SessionRetry } from "@opencode/plugin/promise/session";
import { chainFor, fallback, format, parseRef, temporary } from "./chains.ts";
import type { Config, ModelEntry, ModelRef, SwitchNotice } from "./types.ts";
import type { Route, Selection, Session, Stored } from "./server-routes.ts";

type Dependencies = {
    inactive: (sessionID: string) => Promise<boolean>;
    primary: WeakMap<ModelRef, string | false>;
    inventory: () => Promise<ModelEntry[]>;
    withConfig: <T>(callback: (config: Config) => Promise<T>) => Promise<T>;
    session: (sessionID: string) => Promise<Session>;
    selection: (sessionID: string, info: Session) => Promise<Selection>;
    select: (sessionID: string, info: Session, stored: Stored | undefined, route: Route) => Promise<boolean>;
    notify: (notice: SwitchNotice) => Promise<void>;
    observe?: (
        id: string,
        agent: string,
        from: string,
        to: string | null,
        reason: string,
        attempt: number,
        at: number,
    ) => void;
};

export function serverRetry(deps: Dependencies) {
    const { primary, inventory, withConfig, session, selection, select, notify } = deps;

    async function decideRetry(event: SessionRetry, current: Config, choices: ModelEntry[]) {
        const { sessionID, agent, model } = event;
        const currentRef = format(model);
        const info = await session(sessionID);
        if ((info.agent && info.agent !== agent) || (info.model && format(info.model) !== currentRef)) return;
        const { stored, route, manual } = await selection(sessionID, info);
        const provider = route?.provider || model.providerID;
        // A backup may match its own pattern. Keep retries on the original
        // source, even if a provider rule chose a different first model.
        const source = route?.source ?? route?.preferred ?? currentRef;
        const chain = chainFor(current, agent, provider, source);
        if (!chain.length) {
            // A native retry would reuse our pinned backup after its rule
            // disappeared. Leave native retries on the user's model alone.
            if (route && route.target === currentRef && route.target !== route.preferred && event.decision.retry) {
                event.decision = { retry: false };
            }
            return;
        }
        const at = Date.now();
        const choice = fallback(chain, choices, model, route, at, current.cooldownSeconds, event.error);
        const reason = choice.workspace
            ? "Workspace usage limit"
            : event.error.status
              ? `HTTP ${event.error.status}`
              : event.error.type === "provider.quota"
                ? "Quota exceeded"
                : "Provider unavailable";
        const next: Route = {
            agent,
            provider,
            source,
            target: choice.target || currentRef,
            failed: choice.failed,
            lastFailure: { model: currentRef, reason, at },
            preferred: route?.manual || manual ? route?.preferred || currentRef : format(parseRef(chain[0])),
            manual: route?.manual ?? Boolean(manual),
        };
        // A failed switch or interrupted write must also veto a native retry.
        event.decision = { retry: false };
        const applied = await select(sessionID, info, stored, next);
        if (!applied) return;
        if (choice.target) event.decision = { retry: true, delay: 0 };
        deps.observe?.(sessionID, agent, currentRef, choice.target || null, reason, event.attempt, at);
        if (!choice.target) return;
        return { sessionID, agent, from: currentRef, to: next.target, reason };
    }

    async function retry(event: SessionRetry) {
        if (primary.get(event.model) !== event.sessionID || !temporary(event.error)) return;
        if (await deps.inactive(event.sessionID)) return;
        // Catalog lookups can overlap saves. Order only the final decision
        // and selection against writes, and release before notifying clients.
        const choices = await inventory();
        const notice = await withConfig((current) => decideRetry(event, current, choices));
        if (notice) await notify(notice);
    }

    return { retry };
}
