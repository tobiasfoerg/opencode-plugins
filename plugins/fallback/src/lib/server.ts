import { AsyncLocalStorage } from "node:async_hooks";
import { Model, Plugin, Provider } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import {
    available,
    billingSkipped,
    catalog,
    chainFor,
    cleanAttempted,
    format,
    key,
    noModelReason,
    object,
    parseRef,
    recoveryPlan,
    ruleFor,
    validate,
} from "./chains.ts";
import {
    isStored,
    ref,
    routeAttempted,
    routeKey,
    serverRoutes,
    type Route,
    type Selection,
    type Session,
} from "./server-routes.ts";
import { createServerCatalog, sameCatalog } from "./server-catalog.ts";
import { serverRetry } from "./server-retry.ts";
import { reports } from "./server-reports.ts";
import { notifications } from "./notify.ts";
import { reportText } from "./report-view.ts";
import type { ReportQuery, ReportChange } from "./report-types.ts";
import { diagnostics, isDisabled } from "./rules.ts";
import { configGeneration, configStore } from "./config.ts";
import { fallbackCommand, globalReport } from "./command.ts";
import { explainText } from "./explain.ts";
import { registerTools } from "./tools.ts";
import rpc from "./rpc.ts";
import type { ModelEntry, ModelRef, Result, Save, Settings, Status, SwitchNotice } from "./types.ts";

class Unavailable extends Error {}

function hasRules(rules: Record<string, unknown> | undefined) {
    if (!rules) return false;
    for (const name in rules) if (Object.hasOwn(rules, name)) return true;
    return false;
}

function empty(config: Save["config"]) {
    return !hasRules(config.agents) && !hasRules(config.providers) && !config.patterns;
}

type DefaultCache = { value?: ModelRef | null; loaded?: boolean };
type SelectionSnapshot = { info: Session; selection: Selection };

export default Plugin.define({
    id: rpc.id,
    async setup(ctx) {
        const { readConfig, saveConfig, withConfig, withReader } = configStore(ctx);
        let config = validate({});
        let revision = "";
        let origin: Pick<Save, "sources" | "legacy"> = {};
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
        const { selection, select } = serverRoutes({
            get: (key) => ctx.storage.get(key),
            set: (key, value) => ctx.storage.set(key, value),
            remove: (key) => ctx.storage.remove(key),
            session,
            switchModel: (sessionID, model) => ctx.session.switchModel({ sessionID, model }),
            remember,
            reached,
            switching,
        });
        async function defaultModel(agent: string, cache?: DefaultCache) {
            if (cache?.loaded) return cache.value;
            const model = (await ctx.agent.get({ agentID: agent })).data.model || (await ctx.model.default()).data;
            if (cache) {
                cache.value = model;
                cache.loaded = true;
            }
            return model;
        }
        const inventory = async () => catalog((await ctx.model.list()).data);
        const catalogContext = new AsyncLocalStorage<symbol>();
        const catalogSource = createServerCatalog(
            () => catalogContext.run(Symbol(), inventory),
            () => catalogContext.getStore() !== undefined,
        );
        const first = (chain: string[], choices = models) => {
            for (const entry of chain) {
                const model = parseRef(entry);
                if (available(choices, model)) return model;
            }
        };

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

        let readSequence = 0;
        let appliedSequence = 0;
        let appliedGeneration = -1;
        let applying = Promise.resolve();

        // Lookups overlap; publishing a snapshot includes replaying the agent
        // transform. A second reader must wait for that replay even on a hit.
        function publish(sequence: number, generation: number, epoch: number, saved: Save, next: ModelEntry[]) {
            const work = applying.then(async () => {
                if (sequence <= appliedSequence || generation !== configGeneration() || epoch !== catalogSource.epoch)
                    return;
                const changed = revision !== saved.revision || !sameCatalog(models, next);
                config = saved.config;
                models = next;
                revision = saved.revision;
                origin = { sources: saved.sources, legacy: saved.legacy };
                try {
                    if (!registered) {
                        await ctx.agent.transform(assign);
                        registered = true;
                    } else if (changed) await ctx.agent.reload();
                } catch (error) {
                    revision = "";
                    throw error;
                }
                appliedSequence = sequence;
                appliedGeneration = generation;
            });
            applying = work.catch(() => {});
            return work;
        }

        async function reload() {
            const initialEpoch = catalogSource.epoch;
            for (;;) {
                const epoch = catalogSource.epoch;
                const generation = configGeneration();
                const sequence = ++readSequence;
                const stale = () => epoch !== catalogSource.epoch || generation !== configGeneration();
                let saved: Save;
                try {
                    saved = await readConfig();
                } catch (error) {
                    if (stale() || sequence <= appliedSequence) continue;
                    await publish(sequence, generation, epoch, { config: validate({}), revision: "" }, []);
                    throw error;
                }
                if (stale()) continue;
                // Only reuse a completed lookup if it started after this
                // request was invalidated locally. A remote save alone cannot
                // establish that an earlier catalog is still current.
                let next = epoch !== initialEpoch ? catalogSource.recover() : undefined;
                if (!next) {
                    try {
                        next = await catalogSource.refresh();
                    } catch (error) {
                        if (stale()) continue;
                        throw error;
                    }
                }
                if (stale()) continue;
                await publish(sequence, generation, epoch, saved, next);
                if (!stale()) return;
            }
        }

        function invalidateCatalog() {
            catalogSource.invalidate();
        }

        async function retryCatalog() {
            let recovering = false;
            for (;;) {
                const epoch = catalogSource.epoch;
                if (recovering) {
                    const done = catalogSource.recover();
                    if (done) return done;
                }
                try {
                    const result = await catalogSource.refresh();
                    if (catalogSource.epoch === epoch) return result;
                    recovering = true;
                } catch (error) {
                    if (catalogSource.epoch !== epoch) {
                        recovering = true;
                        continue;
                    }
                    throw error;
                }
            }
        }

        // Saves serialize in the config store. Concurrent read-only reloads
        // share catalog loads while each reads the latest saved settings.
        async function sync(input?: Save) {
            if (!input) {
                await reload();
                return;
            }
            // Invalidate before waiting for earlier writes so this reload never
            // joins a pre-save lookup that may itself be waiting on the save.
            invalidateCatalog();
            const committed = await saveConfig(input);
            invalidateCatalog();
            await reload();
            return committed;
        }

        // The built-in config plugin creates custom agents *after* user plugin
        // setup. Register once the catalog settles (or at first use).
        const controller = new AbortController();
        const notifier = notifications(ctx, controller.signal);
        notifier.watch().catch(() => {
            if (!controller.signal.aborted) console.warn("fallback: notification watcher stopped.");
        });
        const history = reports(ctx, controller.signal, defaultModel, notifier);
        const command = fallbackCommand(ctx.session.form, {
            settings,
            status,
            reset,
            async explain(sessionID) {
                const description = await explainSession(sessionID).catch(
                    () =>
                        "Fallback routing is unavailable. Check the session and settings, then try /fallback explain again.",
                );
                try {
                    await ctx.session.synthetic({
                        sessionID,
                        resume: false,
                        text: "Fallback routing explanation displayed. No action required.",
                        description,
                    });
                } catch {
                    throw new Error("Could not display the Fallback explanation.");
                }
            },
            async report(sessionID, range) {
                // Only the description contains the requested data. Keep it
                // out of the model-facing text and leave idle sessions asleep.
                const description = !range
                    ? globalReport((await readConfig()).config)
                    : range === "today" || range === "7d" || range === "30d"
                      ? reportText(await history.read({ sessionID, range }), "Summary")
                      : "Use /fallback report [today|7d|30d].";
                await ctx.session.synthetic({
                    sessionID,
                    resume: false,
                    text: `Fallback ${range ? "report" : "configuration"} displayed. No action required.`,
                    description,
                });
            },
        });
        // Keep confirmations independent of reloads, which can themselves
        // be waiting for a switch to finish before they save settings.
        async function watchSwitches() {
            const events = ctx.event.subscribe({ types: ["session.model.selected"], signal: controller.signal });
            for await (const { data, id, created } of events) {
                const { sessionID, model, previous } = data;
                const change = switching.get(sessionID);
                if (change?.target === format(model)) {
                    change.confirm(previous);
                } else {
                    history.mark(sessionID, "manual", id, created);
                    if (!previous) continue;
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
                    history.remove(id);
                    await command.cancel(id);
                    await serialize(id, () => {
                        reached.delete(id);
                        return ctx.storage.remove(routeKey(id));
                    });
                } else {
                    invalidateCatalog();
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
                description:
                    "Model fallback: explain, report [today|7d|30d], show, init, edit [agent or pattern] or reset",
                execute: command.execute,
            });
        });

        async function explainSession(sessionID: string) {
            // Read fresh settings without publishing transforms or reloading agents.
            const generation = configGeneration();
            const epoch = catalogSource.epoch;
            const [saved, choices, info] = await Promise.all([readConfig(), inventory(), session(sessionID)]);
            const current = await selection(sessionID, info);
            const agent = info.agent;
            let base: ModelRef | undefined;
            if (!current.manual && !current.route?.manual) {
                const observed = await defaultModel(agent);
                const override =
                    !isDisabled(saved.config, "agents", agent) && first(saved.config.agents[agent] ?? [], choices);
                // A removed transform may still mask the underlying host default.
                // Wait for normal synchronization instead of predicting from it.
                if (!override && !isDisabled(config, "agents", agent) && first(config.agents[agent] ?? []))
                    throw new Unavailable();
                base = override || observed || undefined;
            }
            if (generation !== configGeneration() || epoch !== catalogSource.epoch) throw new Unavailable();
            // A manual pin or route write can land while the catalog and saved
            // settings are being read. Revalidate the session selection before
            // returning a snapshot, or report unavailable rather than stale.
            const latest = await session(sessionID);
            const latestSelection = await selection(sessionID, latest);
            const confirmed = await session(sessionID);
            if (
                generation !== configGeneration() ||
                epoch !== catalogSource.epoch ||
                latest.agent !== agent ||
                confirmed.agent !== agent ||
                ref(confirmed.model) !== ref(latest.model) ||
                JSON.stringify(latestSelection) !== JSON.stringify(current)
            )
                throw new Unavailable();
            return explainText({
                config: saved.config,
                sources: saved.sources,
                models: choices,
                now: Date.now(),
                agent,
                selected:
                    latestSelection.manual ?? (latestSelection.route ? parseRef(latestSelection.route.target) : base),
                defaultModel: base,
                selection: latestSelection,
            });
        }

        async function settings(input?: Save): Promise<Result<Settings>> {
            try {
                const committed = await sync(input);
                const snapshot = { ...(committed ?? { config, revision, ...origin }), models };
                const list = await ctx.agent.list();
                const fallback = list.data.some((agent) => !agent.model && agent.mode === "primary")
                    ? await ctx.model.default().catch(() => undefined)
                    : undefined;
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

        async function captureSnapshot(sessionID: string): Promise<SelectionSnapshot> {
            const info = await session(sessionID);
            return { info, selection: await selection(sessionID, info) };
        }

        async function status(
            sessionID: string,
            options: { synced?: boolean; snapshot?: SelectionSnapshot; defaults?: DefaultCache } = {},
        ): Promise<Status> {
            if (!options.synced) await sync();
            let info: Session;
            let current: Selection;
            if (options.snapshot) {
                info = options.snapshot.info;
                current = options.snapshot.selection;
            } else {
                info = await session(sessionID);
                current = await selection(sessionID, info);
            }
            const { route, manual } = current;
            const agent = info.agent;
            const selected = manual || (route ? parseRef(route.target) : await defaultModel(agent, options.defaults));
            const source = route?.source ?? route?.preferred ?? (selected ? format(selected) : undefined);
            const rule = ruleFor(config, agent, route?.provider || selected?.providerID, source);
            const chain = rule?.chain ?? [];
            const active = rule && !rule.disabled;
            const attempted = route ? routeAttempted(route) : [];
            return {
                agent: agent || null,
                selected: selected ? format(selected) : null,
                rule: rule?.id ?? null,
                disabled: rule?.disabled ?? false,
                chain,
                diagnostics: diagnostics(chain, models),
                ...(route?.lastFailure && { lastFailure: route.lastFailure }),
                ...(attempted.length && { attempted }),
                preferred: active && route && route.target !== route.preferred ? route.preferred : null,
                cooldowns: active
                    ? Object.fromEntries(Object.entries(route?.failed || {}).filter(([, until]) => until > Date.now()))
                    : {},
            };
        }

        function reset(id: string): Promise<Result<Status>> {
            return serialize(id, async () => {
                try {
                    await sync();
                    const epoch = catalogSource.epoch;
                    const defaults: DefaultCache = {};
                    const snapshot = await onPrompt(id, true, { synced: true, capture: true, defaults });
                    if (catalogSource.epoch !== epoch || appliedGeneration !== configGeneration())
                        return await status(id);
                    return await status(id, { synced: true, snapshot, defaults });
                } catch (error) {
                    return { error: error instanceof Error ? error.message : "Could not reset Fallback." };
                }
            });
        }

        const registration = await ctx.rpc.register(rpc, {
            report: async (input) => {
                if (!object(input) || typeof input.sessionID !== "string") throw new Error("Missing session ID.");
                return history.read(input as ReportQuery);
            },
            reportChange: async (input) => {
                if (!object(input) || typeof input.sessionID !== "string") throw new Error("Missing session ID.");
                return history.change(input as ReportChange);
            },
            read: () => settings(),
            save: async (input) => {
                if (!object(input) || typeof input.revision !== "string") return { error: "Missing revision." };
                try {
                    const reset = input.resetOverrides;
                    if (
                        reset !== undefined &&
                        reset !== true &&
                        !(Array.isArray(reset) && reset.length && reset.every((key) => typeof key === "string"))
                    )
                        return { error: "Invalid reset selection." };
                    return settings({
                        config: validate(input.config),
                        revision: input.revision,
                        ...(reset ? { resetOverrides: reset as true | string[] } : {}),
                    });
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
        async function notifyRetry(notice: SwitchNotice) {
            notifier.switched(notice);
            await notify(notice);
        }
        async function exhausted(input: Parameters<typeof notifier.fail>[0]) {
            notifier.fail(input);
        }
        await ctx.tool.transform((editor) =>
            registerTools(editor, { settings, status, usage: history.read, approve: command.approve }),
        );

        async function onPrompt(
            sessionID: string,
            reset = false,
            options: { synced?: boolean; capture?: boolean; defaults?: DefaultCache } = {},
        ): Promise<SelectionSnapshot | undefined> {
            if (!options.synced) {
                if (await inactive(sessionID)) return;
                await sync();
            }
            // Catalog lookups may themselves trigger saves. Only hold the
            // reader barrier for the final decision and the model switch.
            for (;;) {
                const result = await withReader(async () => {
                    if (appliedGeneration !== configGeneration()) return;
                    return { snapshot: await admit(sessionID, reset, options) };
                });
                if (result) return result.snapshot;
                await sync();
            }
        }

        async function admit(
            sessionID: string,
            reset: boolean,
            options: { capture?: boolean; defaults?: DefaultCache },
        ) {
            const info = await session(sessionID);
            const current = await selection(sessionID, info);
            const { stored, route, manual: pin } = current;
            const agent = info.agent;
            const done = (snapshot: SelectionSnapshot) => (options.capture ? snapshot : undefined);
            if (pin) {
                if (!stored && empty(config)) return done({ info, selection: current });
                const target = format(pin);
                await select(sessionID, info, stored, {
                    agent,
                    provider: pin.providerID,
                    source: target,
                    manual: true,
                    preferred: target,
                    target,
                    failed: {},
                    attempted: cleanAttempted([target]),
                });
                return options.capture ? await captureSnapshot(sessionID) : undefined;
            }
            if (!stored && !Object.hasOwn(config.agents, agent) && !hasRules(config.providers) && !config.patterns)
                return done({ info, selection: current });
            if (!stored && Object.hasOwn(config.agents, agent) && isDisabled(config, "agents", agent))
                return done({ info, selection: current });
            const selected = route?.manual ? undefined : await defaultModel(agent, options.defaults);
            // Keep the persisted origin across prompt admission so a backup's
            // own pattern or a changed default cannot replace the source chain.
            const provider = route ? route.provider : selected?.providerID;
            const source = route ? (route.source ?? route.preferred) : selected ? format(selected) : undefined;
            const chain = chainFor(config, agent, provider, source);
            const manual = route?.manual || false;
            const preferred = route?.manual
                ? route.preferred
                : chain.length
                  ? format(parseRef(chain[0]))
                  : selected && format(selected);
            if (!stored && !chain.length) return done({ info, selection: current });
            if (!provider || !preferred) throw new Unavailable("No default model is available. Select a model first.");
            const now = Date.now();
            const routeBilling = route?.billing;
            const { allowedRefs, failed, billing, next } = recoveryPlan(
                chain,
                models,
                preferred,
                reset ? undefined : route,
                now,
            );
            if (!next) {
                const cooling = Object.keys(failed).length > 0;
                throw new Unavailable(noModelReason({ cooling, billing: Boolean(billing) }));
            }
            if (reset && format(next) !== preferred) throw new Error(`Preferred model unavailable: ${preferred}`);
            if (!stored && selected && format(next) === format(selected) && format(next) === preferred)
                return done({ info, selection: current });
            const target = format(next);
            // A genuinely new user prompt resets the per-turn attempted set.
            // Keep active cooldowns and billing skips in both fields so none can be revisited.
            const skipped = billing ? allowedRefs.filter((entry) => billingSkipped(entry, billing)).map(key) : [];
            const attempted = reset
                ? cleanAttempted([target])
                : cleanAttempted([target, ...Object.keys(failed), ...skipped]);
            const priorAttempted = route?.attempted ? cleanAttempted(route.attempted) : undefined;
            const sameAttempted =
                priorAttempted?.length === attempted.length &&
                priorAttempted?.every((ref, index) => ref === attempted[index]);
            const sameBilling = JSON.stringify(routeBilling) === JSON.stringify(billing);
            if (
                route &&
                stored?.target === target &&
                route.target === target &&
                preferred === route.preferred &&
                route.provider === provider &&
                route.source === source &&
                Object.keys(failed).length === Object.keys(route.failed).length &&
                sameAttempted &&
                sameBilling &&
                !(reset && route.lastFailure)
            )
                return done({ info, selection: current });
            const nextRoute: Route = {
                agent,
                provider,
                source,
                preferred,
                manual,
                target,
                failed,
                attempted,
                ...(!reset && route?.lastFailure && { lastFailure: route.lastFailure }),
                ...(billing ? { billing } : {}),
            };
            const applied = await select(sessionID, info, stored, nextRoute);
            if (!applied) throw new Unavailable("Session selection changed. Retry with your selected model.");
            if (!reset && route && route.target !== target) {
                if (route.failed[key(next)] && target === preferred) history.mark(sessionID, "cooldown");
                await notify({
                    sessionID,
                    agent,
                    from: route.target,
                    to: target,
                    reason: route.failed[key(next)] && target === preferred ? "Cooldown ended" : "Routing updated",
                });
            }
            return options.capture ? await captureSnapshot(sessionID) : undefined;
        }

        await ctx.session.hook("prompt", async ({ sessionID, messageID }) => {
            notifier.turn(sessionID, messageID);
            // Do not admit a prompt on a stale pin when its rule no longer permits it.
            try {
                await serialize(sessionID, () => onPrompt(sessionID));
            } catch (error) {
                // OpenCode 2.6.4 hides the cause of prompt-hook failures in HTTP responses.
                const reason =
                    error instanceof Unavailable
                        ? error.message
                        : "Could not apply Fallback settings. Check /fallback edit.";
                await notifier.blocked({ sessionID, reason, kind: "blocked" });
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
                const chain = chainFor(current, agent, route.provider, route.source ?? route.preferred);
                if (!chain.some((entry) => format(parseRef(entry)) === route.target)) return false;
                const active = await session(sessionID);
                return active.agent === agent && ref(active.model) === route.target;
            });
            if (allowed) return;
            const reason = "Fallback selection changed. Retry with the updated settings.";
            notifier.fail({ sessionID, agent, model: format(model), reason, kind: "blocked" });
            await registration.events.emit("blocked", { sessionID, reason }).catch(() => {});
            throw new Unavailable(reason);
        });

        async function inactive(id: string) {
            // Check storage across projects. A stored pin still needs recovery
            // or a retry veto after the last rule has been removed.
            if (!empty(config)) return false;
            return withConfig(async (current) => empty(current) && (await ctx.storage.get(routeKey(id))) === undefined);
        }

        const { retry } = serverRetry({
            observe: history.hop,
            inactive,
            primary,
            inventory: retryCatalog,
            withConfig,
            session,
            selection,
            select,
            notify: notifyRetry,
            exhausted,
        });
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
