import {
    availability,
    billingSkipped,
    cleanBilling,
    format,
    key,
    noModelReason,
    parseRef,
    recoveryPlan,
    ruleFor,
} from "./chains.ts";
import { routeAttempted, type Selection } from "./server-routes.ts";
import type { Config, ModelEntry, ModelRef, Save } from "./types.ts";

export type ExplainInput = {
    config: Config;
    sources?: Save["sources"];
    models: ModelEntry[];
    now: number;
    agent: string;
    selected?: ModelRef;
    defaultModel?: ModelRef;
    selection: Selection;
};

function seconds(ms: number) {
    return Math.max(0, Math.ceil(ms / 1000));
}

type Prediction =
    | { kind: "model"; model: string; note?: string }
    | { kind: "blocked"; reason: string }
    | { kind: "unknown" };

// Mirror only the read-only selection decision from prompt admission so the
// explanation uses the same rule, chain, recovery and filtering primitives.
function predictNextPrompt(input: ExplainInput, rule: ReturnType<typeof ruleFor>): Prediction {
    const { models, now, selection } = input;
    const { stored, route, manual: pin } = selection;
    if (pin) {
        return {
            kind: "model",
            model: format(pin),
            note: "manual selection takes precedence on the next prompt; the rule chain is not used to choose it",
        };
    }
    const selected = input.selected ? format(input.selected) : undefined;
    const chain = rule && !rule.disabled ? rule.chain : [];
    if (!stored && !chain.length) {
        return selected
            ? {
                  kind: "model",
                  model: selected,
                  note: rule ? "rule is disabled; selection stays" : "no matching rule; selection stays",
              }
            : { kind: "unknown" };
    }
    const base = route?.manual ? undefined : input.defaultModel;
    const provider = route ? route.provider : base?.providerID;
    const preferred = route?.manual
        ? route.preferred
        : chain.length
          ? format(parseRef(chain[0]))
          : base
            ? format(base)
            : undefined;
    if (!provider || !preferred) {
        return { kind: "blocked", reason: "No default model is available. Select a model first." };
    }
    const { next, billing, failed } = recoveryPlan(chain, models, preferred, route, now);
    if (!next) {
        return {
            kind: "blocked",
            reason: noModelReason({ cooling: Object.keys(failed).length > 0, billing: Boolean(billing) }),
        };
    }
    const model = format(next);
    return {
        kind: "model",
        model,
        note: model === selected ? "current selection is eligible" : `recovers from ${selected ?? "current selection"}`,
    };
}

export function explainText(input: ExplainInput) {
    const { config, models, now, agent, selection } = input;
    const { route, manual: pin } = selection;
    const selected = input.selected ? format(input.selected) : undefined;
    const source = route?.source ?? route?.preferred ?? selected;
    const rule = ruleFor(config, agent, route?.provider || input.selected?.providerID, source);
    const chain = rule?.chain ?? [];
    // Retry keeps even expired workspace exclusions until the next prompt.
    // A failure consumes the current model across all its variants.
    const active = rule && !rule.disabled;
    const excluded = new Set<string>();
    if (active) {
        for (const entry of routeAttempted(route)) excluded.add(entry);
        for (const [id, until] of Object.entries(route?.failed ?? {})) if (until) excluded.add(id);
        if (input.selected) excluded.add(key(input.selected));
    }
    const billing = cleanBilling(route?.billing);
    const lines = ["Fallback · Routing explanation", `Agent: ${agent}`, `Selected: ${selected ?? "Server default"}`];
    if (pin) {
        lines.push("Selection: manual session model (takes precedence on the next prompt)");
    } else if (route?.manual) {
        lines.push(
            route.preferred !== selected
                ? `Selection: manual selection route (currently on backup; preferred ${route.preferred})`
                : "Selection: manual selection route",
        );
    } else if (route) {
        lines.push(
            route.preferred !== selected
                ? `Selection: automatic fallback route (preferred ${route.preferred})`
                : "Selection: automatic fallback route",
        );
    } else {
        lines.push("Selection: session/default model");
    }
    if (!rule) {
        lines.push("Rule: none (no fallback rule matches this agent or source)");
    } else {
        lines.push(`Rule: ${rule.id}${rule.disabled ? " (disabled)" : ""}`);
        const separator = rule.id.indexOf(":");
        const origin = input.sources?.[`${rule.id.slice(0, separator)}s:${rule.id.slice(separator + 1)}`];
        if (origin) lines.push(`Rule source: ${origin === "ui" ? "saved server override" : "plugin options"}`);
        if (rule.disabled) lines.push("Rule disabled: no automatic backup chain or fallback retries.");
    }
    function describe(entry: string, disabled: boolean) {
        const ref = parseRef(entry);
        const reasons: string[] = [];
        if (disabled) reasons.push("rule disabled");
        const state = availability(models, ref);
        if (state === "missing") reasons.push("model not in catalog");
        else if (state === "variant") reasons.push(`unsupported variant #${ref.variant}`);
        if (billingSkipped(ref, billing)) reasons.push("billing/account skip (not a timed cooldown)");
        const until = active ? route?.failed?.[key(ref)] : undefined;
        if (until !== undefined && until > now) reasons.push(`timed cooldown ${seconds(until - now)}s remaining`);
        const retryExcluded = excluded.has(key(ref));
        if (reasons.length) {
            lines.push(`- ${entry} — skipped: ${reasons.join("; ")}${retryExcluded ? "; excluded from retries" : ""}`);
        } else if (retryExcluded) {
            lines.push(`- ${entry} — eligible on a new prompt; excluded from retries`);
        } else {
            lines.push(`- ${entry} — eligible`);
        }
    }
    const manual = pin ? format(pin) : route?.manual ? route.preferred : undefined;
    if (pin) {
        const state = availability(models, pin);
        if (state !== "available") {
            const issue = state === "missing" ? "model not in catalog" : `unsupported variant #${pin.variant}`;
            lines.push(`Manual selection retained: ${issue}. OpenCode may reject it.`);
        }
    } else if (manual && (!chain.includes(manual) || rule?.disabled)) {
        lines.push("Manual preference:");
        describe(manual, false);
    }
    if (!chain.length) lines.push("Chain: none");
    else {
        lines.push(
            manual ? "Chain for fallback retries (manual preference first on a new prompt):" : "Chain (in order):",
        );
        for (const entry of chain) describe(entry, !!rule?.disabled);
    }
    const prediction = predictNextPrompt(input, rule);
    if (prediction.kind === "blocked") {
        lines.push(`Next prompt: blocked — ${prediction.reason}`);
    } else if (prediction.kind === "model") {
        lines.push(`Next prompt: ${prediction.model}${prediction.note ? ` (${prediction.note})` : ""}`);
    } else {
        lines.push("Next prompt: unavailable (no current selection could be resolved)");
    }
    if (excluded.size && rule && !rule.disabled)
        lines.push(
            "Retries exclude the current model, prior attempts and carried skips until a new prompt, across variants.",
        );
    if (billing || (active && route && Object.values(route.failed || {}).some((until) => until > now))) {
        lines.push(
            "Timed cooldowns end on their own; billing/account skips have no timer. /fallback reset clears timed cooldowns, billing/account skips and the last failure; rule changes only drop skips no longer in the routed chain.",
        );
    }
    return lines.join("\n");
}
