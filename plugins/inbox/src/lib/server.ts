import { Plugin } from "@opencode/plugin";
import { capture, type Sink } from "./capture.ts";
import { registerCommands } from "./command.ts";
import { createCleanup } from "./cleanup.ts";
import { approvedModel } from "./decision.ts";
import { preferences } from "./preferences.ts";
import { registerHandoffs } from "./handoff.ts";
import rpc from "./rpc.ts";
import { operatorPolicy } from "./operator.ts";
import { service, type OutputPolicy } from "./service.ts";
import { createStore } from "./store.ts";
import type { BulkInput, Change, Query, SubscriptionInput, PreferenceInput } from "./types.ts";

export default Plugin.define({
    id: rpc.id,
    async setup(ctx) {
        const scope = JSON.stringify([ctx.location.project.id, ctx.location.directory, ctx.location.workspaceID]);
        const initial = await operatorPolicy(ctx.location.directory);
        const { trusted, enrollment, cleanup, ...config } = initial;
        const controller = new AbortController();
        const { signal } = controller;
        let changed: (() => void) | undefined;
        let invalidate: (() => Promise<void>) | undefined;
        const store = createStore(
            {
                get: (key) => ctx.storage.get(key),
                async set(key, value) {
                    if (signal.aborted) throw new Error("Inbox closed.");
                    await ctx.storage.set(key, value);
                    changed?.();
                },
            },
            scope,
        );
        const { review, sink, allowed, preference, output } = await service(
            ctx,
            store,
            config,
            signal,
            trusted,
            enrollment,
        );
        const model = trusted && approvedModel(cleanup);
        if (model) {
            review.cleanup = createCleanup({
                store,
                signal,
                model,
                enabled: (state, id) =>
                    config.sessions.includes(id) &&
                    state.settings.sessions.includes(id) &&
                    preferences(state, ctx.options ?? {}).previewReplies,
                allowed: async (id) => {
                    if (!config.sessions.includes(id) || !(await allowed(id))) return false;
                    const current = await operatorPolicy(ctx.location.directory);
                    return JSON.stringify(current) === JSON.stringify(initial);
                },
            });
        }
        try {
            // Register /inbox before slower capture/handoff/RPC setup so a
            // freshly connected mobile client sees the command as early as
            // possible in the plugin's activation window.
            invalidate = await registerCommands(ctx, review, signal);
            const registration = await ctx.rpc.register(rpc, {
                list: async (input) => review.list(input as Query),
                preferences: async (input) => ({
                    applied: await preference(input as PreferenceInput).catch(() => false),
                }),
                subscription: async (input) => ({
                    applied: review.subscription
                        ? await review.subscription(input as SubscriptionInput).catch(() => false)
                        : false,
                }),
                change: async (input) => {
                    if (!review.change) return { applied: false };
                    const { sessionID, ...change } = input as Change & { sessionID: string };
                    return { applied: await review.change(sessionID, change).catch(() => false) };
                },
                bulk: async (input) => {
                    if (!review.bulk) return { applied: false };
                    const { sessionID, ...bulk } = input as BulkInput;
                    return { applied: await review.bulk(sessionID, bulk).catch(() => false) };
                },
                undoBulk: async (input) => {
                    if (!review.undoBulk) return { applied: false };
                    const { sessionID, ...bulk } = input as BulkInput;
                    return { applied: await review.undoBulk(sessionID, bulk).catch(() => false) };
                },
            });
            changed = () => {
                void registration.events.emit("changed", {}).catch(() => {});
                void invalidate?.().catch(() => {});
            };
            if (enrollment || config.sessions.length || config.grants.length) {
                const start: (
                    ctx: Plugin.Context,
                    signal: AbortSignal,
                    sink: Sink,
                    output: OutputPolicy,
                ) => Promise<void> = capture;
                void start(ctx, signal, sink, output)
                    .then(sink.gap, sink.gap)
                    .catch(() => {});
            }
            if (config.grants.length) await registerHandoffs(ctx, store, allowed);
            return () => controller.abort();
        } catch (error) {
            controller.abort();
            throw error;
        }
    },
});
