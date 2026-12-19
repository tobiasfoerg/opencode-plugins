import { Model, Plugin, Provider } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import type { SessionRetry } from "@opencode/plugin/promise/session";
import {
    available,
    catalog,
    chainFor,
    fallback,
    format,
    key,
    object,
    parseRef,
    recover,
    ruleFor,
    temporary,
    validate,
} from "./chains.ts";
import { diagnostics, isDisabled } from "./gui/rules.ts";
import { configStore } from "./config.ts";
import { fallbackCommand, globalReport } from "./command.ts";
import { registerTools } from "./tools.ts";
import rpc from "./rpc.ts";
import type {
    Config,
    Cooldowns,
    LastFailure,
    ModelEntry,
    ModelRef,
    Result,
    Save,
    Settings,
    Status,
    SwitchNotice,
} from "./types.ts";

type Route = {
    agent: string;
    provider: string;
    source?: string;
    target: string;
    preferred: string;
    manual: boolean;
    failed: Cooldowns;
    lastFailure?: LastFailure;
};
type Stored = { target: string; routes: Route[] };
type Selection = { stored?: Stored; route?: Route; manual?: ModelRef };
type Session = { model?: ModelRef; agent: string };
const routeKey = (id: string) => "route/" + id;
const ref = (model?: ModelRef) => model && format(model);
class Unavailable extends Error {}

function isRoute(value: unknown): value is Route {
    return (
        object(value) &&
        typeof value.agent === "string" &&
        typeof value.provider === "string" &&
        typeof value.target === "string" &&
        typeof value.preferred === "string" &&
        typeof value.manual === "boolean" &&
        (value.source === undefined || typeof value.source === "string") &&
        object(value.failed) &&
        Object.values(value.failed).every((time) => typeof time === "number") &&
        (value.lastFailure === undefined ||
            (object(value.lastFailure) &&
                typeof value.lastFailure.model === "string" &&
                typeof value.lastFailure.reason === "string" &&
                typeof value.lastFailure.at === "number"))
    );
}

function isStored(value: unknown): value is Stored {
    return (
        object(value) && typeof value.target === "string" && Array.isArray(value.routes) && value.routes.every(isRoute)
    );
}

export default Plugin.define({
    id: rpc.id,
    async setup(ctx) {
        const { readConfig, saveConfig, withConfig } = configStore(ctx);
        let config = validate({});
        let revision = "";
        let models: ModelEntry[] = [];
        let registered = false;
        const primary = new WeakMap<ModelRef, string | false>();
        const switching = new Map<string, { target: string; confirm: (previous?: ModelRef) => void }>();
        // A confirmed switch can outlive a failed route write. Keep that
        // evidence until the corresponding record is replaced or finalized.
        const reached = new Map<string, Set<string>>();
        function remember(id: string, target: string) {
            const targets = reached.get(id) ?? new Set<string>();
            targets.add(target);
            reached.set(id, targets);
        }
        const pendingRoutes = new Map<string, Promise<void>>();
        function serialize<T>(id: string, operation: () => Promise<T>) {
            const work = (pendingRoutes.get(id) || Promise.resolve()).then(operation);
            const done = work.then(
                () => {},
                () => {},
            );
            pendingRoutes.set(id, done);
            void done.then(() => {
                if (pendingRoutes.get(id) === done) pendingRoutes.delete(id);
            });
            return work;
        }
        const session = async (sessionID: string): Promise<Session> => {
            const info = await ctx.session.get({ sessionID });
            // Agent.list puts the effective default first, including default_agent overrides.
            const agent = info.agent ?? (await ctx.agent.list()).data[0]?.id;
            if (!agent) throw new Error("No default agent available.");
            return { model: info.model, agent };
        };
        const defaultModel = async (agent: string) =>
            (await ctx.agent.get({ agentID: agent })).data.model || (await ctx.model.default()).data;
        const inventory = async () => catalog((await ctx.model.list()).data);
        const first = (chain: string[]) => chain.map(parseRef).find((ref) => available(models, ref));

        // Transforms are synchronous. Update the captured catalog before replaying
        // them, and never create agents merely because they occur in a config file.
        function assign(editor: AgentEditor) {
            for (const [id, chain] of Object.entries(config.agents)) {
                if (isDisabled(config, "agents", id)) continue;
                const model = first(chain);
                if (!model || !editor.get(id)) continue;
                editor.update(id, (agent) => {
                    agent.model = {
                        id: Model.ID.make(model.id),
                        providerID: Provider.ID.make(model.providerID),
                        ...(model.variant ? { variant: Model.VariantID.make(model.variant) } : {}),
                    };
                });
            }
        }

        async function reload() {
            const saved = await readConfig().catch(async (error) => {
                config = validate({});
                revision = "";
                if (registered) await ctx.agent.reload();
                throw error;
            });
            const next = await inventory();
            const changed = revision !== saved.revision || JSON.stringify(models) !== JSON.stringify(next);
            config = saved.config;
            models = next;
            revision = saved.revision;
            if (!registered) {
                await ctx.agent.transform(assign);
                registered = true;
            } else if (changed) await ctx.agent.reload();
        }

        // Serialize config reloads from different windows and prompt admissions.
        let pending = Promise.resolve();
        function sync(input?: Save) {
            const work = pending.then(async () => {
                if (input) await saveConfig(input);
                await reload();
            });
            pending = work.catch(() => {});
            return work;
        }

        // The built-in config plugin creates custom agents *after* user plugin
        // setup. Register once the catalog settles (or at first use).
        const controller = new AbortController();
        const command = fallbackCommand(ctx.session.form, {
            settings,
            status,
            reset,
            async report(sessionID) {
                // The description is the timeline notice. Keep the configuration
                // out of the model-facing text and leave idle sessions asleep.
                await ctx.session.synthetic({
                    sessionID,
                    resume: false,
                    text: "Fallback configuration displayed. No action required.",
                    description: globalReport((await readConfig()).config),
                });
            },
        });
        // Keep confirmations independent of reloads, which can themselves
        // be waiting for a switch to finish before they save settings.
        async function watchSwitches() {
            const events = ctx.event.subscribe({ types: ["session.model.selected"], signal: controller.signal });
            for await (const { data } of events) {
                const { sessionID, model, previous } = data;
                const change = switching.get(sessionID);
                if (change?.target === format(model)) {
                    change.confirm(previous);
                } else if (previous) {
                    // A prompt already in the session queue must see this
                    // transition before the queued recovery write can run.
                    remember(sessionID, format(previous));
                    void serialize(sessionID, async () => {
                        const key = routeKey(sessionID);
                        const value = await ctx.storage.get(key);
                        if (
                            object(value) &&
                            isStored(value.pending) &&
                            reached.get(sessionID)?.has(value.pending.target)
                        ) {
                            await ctx.storage.set(key, value.pending);
                        }
                        reached.delete(sessionID);
                    }).catch(() => console.warn("fallback: could not finalize interrupted model switch."));
                }
            }
        }
        watchSwitches().catch(() => {
            if (!controller.signal.aborted) console.warn("fallback: model selection watcher stopped.");
        });
        async function watch() {
            const events = ctx.event.subscribe({
                types: ["plugin.updated", "model.updated", "session.deleted", "form.replied", "form.cancelled"],
                signal: controller.signal,
            });
            for await (const event of events) {
                if (event.type === "form.replied" || event.type === "form.cancelled") {
                    command.settle(
                        event.data.sessionID,
                        event.data.id,
                        event.type === "form.replied" ? event.data.answer.choice : undefined,
                    );
                } else if (event.type === "session.deleted") {
                    const id = event.data.sessionID;
                    await command.cancel(id);
                    await serialize(id, () => {
                        reached.delete(id);
                        return ctx.storage.remove(routeKey(id));
                    });
                } else {
                    await sync().catch(() => console.warn("fallback: cannot load settings; check the Rune editor."));
                }
            }
        }
        watch().catch(() => {
            if (!controller.signal.aborted) console.warn("fallback: catalog watcher stopped.");
        });
        await ctx.command.transform((editor) => {
            editor.add({
                name: "fallback",
                description: "Model fallback: show, init, edit [agent or pattern] or reset",
                execute: command.execute,
            });
        });

        async function settings(input?: Save): Promise<Result<Settings>> {
            try {
                await sync(input);
                const snapshot = { config, revision, models };
                const [list, fallback] = await Promise.all([
                    ctx.agent.list(),
                    ctx.model.default().catch(() => undefined),
                ]);
                // Session pins and models inherited from a parent are temporary.
                // Never promote them to a server-wide primary during setup.
                const agentModels = Object.fromEntries(
                    list.data.flatMap((agent) => {
                        const model = agent.model || (agent.mode === "primary" && fallback?.data);
                        return model ? [[agent.id, format(model)]] : [];
                    }),
                );
                return {
                    ...snapshot,
                    agentModels,
                    agents: list.data.map((a) => a.id),
                    hiddenAgents: list.data.filter((a) => a.hidden).map((a) => a.id),
                };
            } catch (error) {
                return { error: error instanceof Error ? error.message : "Cannot load fallback settings." };
            }
        }

        // switchModel pins the whole session, including after an agent switch.
        // Track the pin we own and a separate route for each agent using it.
        async function selection(id: string, info: Session): Promise<Selection> {
            const value = await ctx.storage.get(routeKey(id));
            if (!object(value)) return { manual: info.model };
            // A crash or failed final write can leave a prepared switch.
            // Once the switch took effect, returning to the old pin is a
            // manual selection, even if the recovery write is still pending.
            const record =
                isStored(value.pending) &&
                (value.pending.target === ref(info.model) || reached.get(id)?.has(value.pending.target))
                    ? value.pending
                    : value;
            if (!isStored(record)) return { manual: info.model };
            const stored: Stored = { target: record.target, routes: record.routes };
            // A new pin belongs to the active agent. Keep everyone else's routes.
            if (info.model && format(info.model) !== stored.target) return { stored, manual: info.model };
            return { stored, route: stored.routes.find((r) => r.agent === info.agent) };
        }

        async function select(sessionID: string, info: Session, stored: Stored | undefined, next: Route) {
            const others = (stored?.routes || []).filter((r) => r.agent !== next.agent);
            const updated = { target: next.target, routes: [next, ...others] };
            const key = routeKey(sessionID);
            const from = ref(info.model);
            if (from !== next.target) {
                const cancel = async () => {
                    if (stored) await ctx.storage.set(key, stored);
                    else await ctx.storage.remove(key);
                    return false;
                };
                // Persist ownership before pinning the backup. Until the switch
                // succeeds, keep the old routes in the same atomic record.
                await ctx.storage.set(key, { ...stored, pending: updated });
                reached.delete(sessionID);
                const current = await session(sessionID);
                if (current.agent !== info.agent || ref(current.model) !== from) return cancel();
                // switchModel has no compare-and-set. Its event reports the pin
                // actually displaced, even if it arrives after the call returns.
                const confirmation = new Promise<ModelRef | undefined>((confirm) => {
                    switching.set(sessionID, { target: next.target, confirm });
                });
                let timeout: ReturnType<typeof setTimeout> | undefined;
                try {
                    await ctx.session.switchModel({ sessionID, model: parseRef(next.target) });
                    const previous = await Promise.race([
                        confirmation,
                        new Promise<null>((resolve) => {
                            timeout = setTimeout(() => resolve(null), 1000);
                        }),
                    ]);
                    const active = await session(sessionID);
                    if (ref(active.model) !== next.target) return cancel();
                    if (previous && format(previous) !== from) {
                        await ctx.session.switchModel({ sessionID, model: previous });
                        return cancel();
                    }
                    remember(sessionID, next.target);
                    // Fail closed on missing confirmation. The prepared record
                    // still identifies the backup on the next prompt.
                    if (previous === null || active.agent !== info.agent) return false;
                } finally {
                    clearTimeout(timeout);
                    switching.delete(sessionID);
                }
            }
            await ctx.storage.set(key, updated);
            reached.delete(sessionID);
            return true;
        }

        async function status(sessionID: string): Promise<Status> {
            await sync();
            const info = await session(sessionID);
            const { route, manual } = await selection(sessionID, info);
            const agent = info.agent;
            const selected = manual || (route ? parseRef(route.target) : await defaultModel(agent));
            const source = route?.source ?? route?.preferred ?? (selected ? format(selected) : undefined);
            const rule = ruleFor(config, agent, route?.provider || selected?.providerID, source);
            const chain = rule?.chain ?? [];
            const active = rule && !rule.disabled;
            return {
                agent: agent || null,
                selected: selected ? format(selected) : null,
                rule: rule?.id ?? null,
                disabled: rule?.disabled ?? false,
                chain,
                diagnostics: diagnostics(chain, models),
                ...(route?.lastFailure && { lastFailure: route.lastFailure }),
                preferred: active && route && route.target !== route.preferred ? route.preferred : null,
                cooldowns: active
                    ? Object.fromEntries(Object.entries(route?.failed || {}).filter(([, until]) => until > Date.now()))
                    : {},
            };
        }

        function reset(id: string): Promise<Result<Status>> {
            return serialize(id, async () => {
                try {
                    await onPrompt(id, true);
                    return await status(id);
                } catch (error) {
                    return { error: error instanceof Error ? error.message : "Could not reset Fallback." };
                }
            });
        }

        const registration = await ctx.rpc.register(rpc, {
            read: () => settings(),
            save: async (input) => {
                if (!object(input) || typeof input.revision !== "string") return { error: "Missing revision." };
                try {
                    return settings({ config: validate(input.config), revision: input.revision });
                } catch (error) {
                    return { error: error instanceof Error ? error.message : "Invalid settings." };
                }
            },
            status: async (input) => {
                if (!object(input) || typeof input.sessionID !== "string") throw new Error("Missing session ID.");
                return status(input.sessionID);
            },
            reset: async (input) => {
                if (!object(input) || typeof input.sessionID !== "string") throw new Error("Missing session ID.");
                return reset(input.sessionID);
            },
        });
        async function notify(notice: SwitchNotice) {
            await registration.events.emit("switched", notice).catch(() => {
                console.warn("fallback: could not deliver switch notification.");
            });
        }
        await ctx.tool.transform((editor) => registerTools(editor, { settings, status, approve: command.approve }));

        async function onPrompt(sessionID: string, reset = false) {
            await sync();
            const info = await session(sessionID);
            const { stored, route, manual: pin } = await selection(sessionID, info);
            const agent = info.agent;
            if (pin) {
                if (
                    !stored &&
                    !Object.keys(config.agents).length &&
                    !Object.keys(config.providers).length &&
                    !config.patterns
                )
                    return;
                const target = format(pin);
                await select(sessionID, info, stored, {
                    agent,
                    provider: pin.providerID,
                    source: target,
                    manual: true,
                    preferred: target,
                    target,
                    failed: {},
                });
                return;
            }
            if (
                !stored &&
                !Object.hasOwn(config.agents, agent) &&
                !Object.keys(config.providers).length &&
                !config.patterns
            )
                return;
            const selected = await defaultModel(agent);
            const provider = route?.manual ? route.provider : selected?.providerID;
            const source = route?.manual ? route.preferred : selected ? format(selected) : undefined;
            const chain = chainFor(config, agent, provider, source);
            const manual = route?.manual || false;
            const preferred = route?.manual
                ? route.preferred
                : chain.length
                  ? format(parseRef(chain[0]))
                  : selected && format(selected);
            if (!stored && !chain.length) return;
            if (!provider || !preferred) throw new Unavailable("No default model is available. Select a model first.");
            const now = Date.now();
            const allowed = new Set([preferred, ...chain].map((entry) => key(parseRef(entry))));
            const failed =
                reset || !chain.length
                    ? {}
                    : Object.fromEntries(
                          Object.entries(route?.failed || {}).filter(([ref, until]) => until > now && allowed.has(ref)),
                      );
            const next = recover(chain, models, { preferred, failed }, now);
            if (!next) {
                if (Object.keys(failed).length)
                    throw new Unavailable(
                        "All eligible models are cooling down. Wait for recovery or run /fallback reset.",
                    );
                throw new Unavailable("No configured model is available. Use /fallback edit or select a model.");
            }
            if (reset && format(next) !== preferred) throw new Error(`Preferred model unavailable: ${preferred}`);
            if (!stored && selected && format(next) === format(selected) && format(next) === preferred) return;
            const target = format(next);
            if (
                route &&
                stored?.target === target &&
                route.target === target &&
                preferred === route.preferred &&
                route.provider === provider &&
                route.source === source &&
                Object.keys(failed).length === Object.keys(route.failed).length &&
                !(reset && route.lastFailure)
            )
                return;
            const applied = await select(sessionID, info, stored, {
                agent,
                provider,
                source,
                preferred,
                manual,
                target,
                failed,
                ...(!reset && route?.lastFailure && { lastFailure: route.lastFailure }),
            });
            if (!applied) throw new Unavailable("Session selection changed. Retry with your selected model.");
            if (!reset && route && route.target !== target) {
                await notify({
                    sessionID,
                    agent,
                    from: route.target,
                    to: target,
                    reason: route.failed[key(next)] && target === preferred ? "Cooldown ended" : "Routing updated",
                });
            }
        }

        await ctx.session.hook("prompt", async ({ sessionID }) => {
            // Do not admit a prompt on a stale pin when its rule no longer permits it.
            try {
                await serialize(sessionID, () => onPrompt(sessionID));
            } catch (error) {
                // OpenCode 2.6.4 hides the cause of prompt-hook failures in HTTP responses.
                const reason =
                    error instanceof Unavailable
                        ? error.message
                        : "Could not apply Fallback settings. Check /fallback edit.";
                await registration.events.emit("blocked", { sessionID, reason }).catch(() => {});
                throw error;
            }
        });
        // 2.6.4 passes the same model reference to both hooks but omits kind
        // on retry. Ignore unfamiliar or shared references, even on the same agent.
        await ctx.session.hook("model.request", async ({ sessionID, agent, kind, model }) => {
            const previous = primary.get(model);
            primary.set(
                model,
                kind === "primary" && (previous === undefined || previous === sessionID) ? sessionID : false,
            );
            if (kind !== "primary") return;
            // A scheduled retry skips prompt admission. Check the original
            // rule again before handing an automatic backup to the provider.
            const { route } = await selection(sessionID, { agent, model });
            if (!route || route.target !== format(model) || route.target === route.preferred) return;
            const allowed = await withConfig(async (current) => {
                const active = await session(sessionID);
                const chain = chainFor(current, agent, route.provider, route.source ?? route.preferred);
                return (
                    active.agent === agent &&
                    ref(active.model) === route.target &&
                    chain.some((entry) => format(parseRef(entry)) === route.target)
                );
            });
            if (allowed) return;
            const reason = "Fallback selection changed. Retry with the updated settings.";
            await registration.events.emit("blocked", { sessionID, reason }).catch(() => {});
            throw new Unavailable(reason);
        });

        async function retry(event: SessionRetry) {
            if (primary.get(event.model) !== event.sessionID || !temporary(event.error)) return;
            // Catalog lookups can overlap saves. Order only the final decision
            // and selection against writes, and release before notifying clients.
            const choices = await inventory();
            const notice = await withConfig((current) => decideRetry(event, current, choices));
            if (notice) await notify(notice);
        }

        async function decideRetry(event: SessionRetry, current: Config, choices: ModelEntry[]) {
            const { sessionID, agent, model } = event;
            const info = await session(sessionID);
            if ((info.agent && info.agent !== agent) || (info.model && format(info.model) !== format(model))) return;
            const { stored, route, manual } = await selection(sessionID, info);
            const provider = route?.provider || model.providerID;
            // A backup may match its own pattern. Keep retries on the original
            // source, even if a provider rule chose a different first model.
            const source = route?.source ?? route?.preferred ?? format(model);
            const chain = chainFor(current, agent, provider, source);
            if (!chain.length) {
                // A native retry would reuse our pinned backup after its rule
                // disappeared. Leave native retries on the user's model alone.
                if (
                    route &&
                    route.target === format(model) &&
                    route.target !== route.preferred &&
                    event.decision.retry
                ) {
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
            const next = {
                agent,
                provider,
                source,
                target: choice.target || format(model),
                failed: choice.failed,
                lastFailure: { model: format(model), reason, at },
                preferred: route?.manual || manual ? route?.preferred || format(model) : format(parseRef(chain[0])),
                manual: route?.manual ?? Boolean(manual),
            };
            // A failed switch or interrupted write must also veto a native retry.
            event.decision = { retry: false };
            const applied = await select(sessionID, info, stored, next);
            if (!applied || !choice.target) return;
            event.decision = { retry: true, delay: 0 };
            return { sessionID, agent, from: format(model), to: next.target, reason };
        }
        await ctx.session.hook("retry", async (event) => {
            try {
                await serialize(event.sessionID, () => retry(event));
            } catch {
                console.warn("fallback: routing failed; check settings and server availability.");
            }
        });
        return () => {
            controller.abort();
            return command.dispose();
        };
    },
});
