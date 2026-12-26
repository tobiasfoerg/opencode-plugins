import type { SessionRetry } from "@opencode/plugin/promise/session";
import { unsafeRetry } from "./billing.ts";
import {
    billingExhaustion,
    chainFor,
    cleanAttempted,
    failureReason,
    fallback,
    format,
    parseRef,
    temporary,
} from "./chains.ts";
import type { Config, ModelEntry, ModelRef, SwitchNotice } from "./types.ts";
import { routeAttempted, type Route, type Selection, type Session, type Stored } from "./server-routes.ts";
import type { FailureNoticeInput } from "./notify.ts";

type Dependencies = {
    inactive: (sessionID: string) => Promise<boolean>;
    primary: WeakMap<ModelRef, string | false>;
    inventory: () => Promise<ModelEntry[]>;
    withConfig: <T>(callback: (config: Config) => Promise<T>) => Promise<T>;
    session: (sessionID: string) => Promise<Session>;
    selection: (sessionID: string, info: Session) => Promise<Selection>;
    select: (sessionID: string, info: Session, stored: Stored | undefined, route: Route) => Promise<boolean>;
    notify: (notice: SwitchNotice) => Promise<void>;
    exhausted: (input: FailureNoticeInput) => Promise<void>;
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
        const exhausted = billingExhaustion(event.error);
        if (!chain.length) {
            // A native retry would reuse our pinned backup after its rule
            // disappeared. Leave native retries on the user's model alone,
            // except when the account itself cannot pay for another attempt.
            if (route && route.target === currentRef && route.target !== route.preferred) {
                if (event.decision.retry) event.decision = { retry: false };
                await deps.exhausted({
                    sessionID,
                    agent,
                    model: currentRef,
                    reason: "Fallback rule is no longer available for this automatic backup.",
                    kind: "no-chain",
                    attempted: routeAttempted(route),
                });
            } else if (exhausted) {
                event.decision = { retry: false };
                await deps.exhausted({
                    sessionID,
                    agent,
                    model: currentRef,
                    reason: failureReason(event.error),
                    kind: "no-chain",
                    attempted: routeAttempted(route),
                });
            }
            return;
        }
        const at = Date.now();
        const choice = fallback(
            chain,
            choices,
            model,
            {
                failed: route?.failed ?? {},
                attempted: routeAttempted(route),
                billing: route?.billing,
            },
            at,
            current.cooldownSeconds,
            event.error,
        );
        const reason = choice.workspace ? "Workspace usage limit" : failureReason(event.error);
        const attempted = cleanAttempted([...choice.attempted, ...(choice.target ? [choice.target] : [])]);
        const next: Route = {
            agent,
            provider,
            source,
            target: choice.target || currentRef,
            failed: choice.failed,
            lastFailure: { model: currentRef, reason, at },
            preferred: route?.manual || manual ? route?.preferred || currentRef : format(parseRef(chain[0])),
            manual: route?.manual ?? Boolean(manual),
            attempted,
            ...(choice.billing ? { billing: choice.billing } : {}),
        };
        // A failed switch or interrupted write must also veto a native retry.
        event.decision = { retry: false };
        const applied = await select(sessionID, info, stored, next);
        if (!applied) return;
        if (choice.target) event.decision = { retry: true, delay: 0 };
        else
            await deps.exhausted({
                sessionID,
                agent,
                model: currentRef,
                reason,
                kind: "exhausted",
                attempted: next.attempted,
            });
        deps.observe?.(sessionID, agent, currentRef, choice.target || null, reason, event.attempt, at);
        if (!choice.target) return;
        return { sessionID, agent, from: currentRef, to: next.target, reason };
    }

    async function retry(event: SessionRetry) {
        if (event.error.type === "provider.content-filter") {
            event.decision = { retry: false };
            return;
        }
        // Ambiguous refusals and unsafe signals veto native retries even when
        // the host asked for one. They must not switch, skip or cool down.
        if (unsafeRetry(event.error)) {
            event.decision = { retry: false };
            return;
        }
        if (primary.get(event.model) !== event.sessionID) return;
        const exhausted = billingExhaustion(event.error);
        if (!temporary(event.error) && !exhausted) return;
        // A catalog, config or session lookup may fail. Only a confirmed
        // switch can authorize a retry after a hard billing failure.
        if (exhausted) event.decision = { retry: false };
        // Even with no saved rules, billing exhaustion must veto a blind native
        // retry of the same unpaid model. Only ordinary temp failures idle out.
        if (!exhausted && (await deps.inactive(event.sessionID))) return;
        // Catalog lookups can overlap saves. Order only the final decision
        // and selection against writes, and release before notifying clients.
        const choices = await inventory();
        const notice = await withConfig((current) => decideRetry(event, current, choices));
        if (notice) await notify(notice);
    }

    return { retry };
}
