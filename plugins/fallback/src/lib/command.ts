import { randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { configure, type Dialog } from "./editor.ts";
import { isDisabled, statusLines } from "./setup.ts";
import type { Config, Result, Save, Settings, Status } from "./types.ts";

type Forms = Plugin.Context["session"]["form"];
type Field = Parameters<Forms["create"]>[0]["fields"][number];
type Answer = string | string[];
type Pending = { id: string; finish: (value?: Answer) => void };
type Actions = {
    report(sessionID: string): Promise<void>;
    settings(input?: Save): Promise<Result<Settings>>;
    status(id: string): Promise<Status>;
    reset(id: string): Promise<Result<Status>>;
};

class Cancelled extends Error {}

export function globalReport(config: Config) {
    const lines = ["Fallback · Global configuration", `Minimum cooldown: ${config.cooldownSeconds}s`];
    for (const scope of ["agents", "patterns", "providers"] as const) {
        const rules = Object.entries(config[scope] ?? {});
        const label = { agents: "Agents", patterns: "Model patterns", providers: "Provider defaults" }[scope];
        lines.push("", !rules.length ? `${label}: none` : scope === "patterns" ? `${label} · backups only` : label);
        for (const [name, refs] of rules) {
            lines.push(`${name}${isDisabled(config, scope, name) ? " (disabled)" : ""}: ${refs.join(" → ")}`);
        }
    }
    return lines.join("\n");
}

export function fallbackCommand(forms: Forms, actions: Actions) {
    const pending = new Map<string, Pending>();
    let disposed = false;

    function settle(sessionID: string, id: string, answer?: unknown) {
        const entry = pending.get(sessionID);
        if (entry?.id !== id) return;
        pending.delete(sessionID);
        const valid =
            typeof answer === "string" || (Array.isArray(answer) && answer.every((v) => typeof v === "string"));
        entry.finish(valid ? answer : undefined);
    }

    // Both entry points share one pending form per session. Only an answer
    // for the original session and server-generated form ID can resolve it.
    async function present(sessionID: string, title: string, field: Field, ready?: () => void, signal?: AbortSignal) {
        if (disposed || signal?.aborted) return;
        if (pending.has(sessionID)) throw new Error("Finish or dismiss the open Fallback form first.");
        const id = `frm_${randomUUID()}`;
        const result = new Promise<Answer | undefined>((finish) => pending.set(sessionID, { id, finish }));
        const abort = () => {
            settle(sessionID, id);
            void forms.cancel({ sessionID, formID: id }).catch(() => {});
        };
        try {
            await forms.create({ id, sessionID, title, fields: [field] });
            if (disposed || signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
            ready?.();
            return await result;
        } finally {
            signal?.removeEventListener("abort", abort);
            settle(sessionID, id);
        }
    }

    function review(message: string): Extract<Field, { type: "string" }> {
        return {
            key: "choice",
            type: "string",
            required: true,
            title: "Review changes",
            description: message,
            options: [
                { value: "cancel", label: "Cancel" },
                { value: "save", label: "Save" },
            ],
        };
    }

    async function approve(sessionID: string, summary: string, signal: AbortSignal) {
        const message = `${summary}\n\nApplies to all projects on this server. Listed providers may receive conversation context and charge for usage.`;
        const answer = await present(
            sessionID,
            "Save Fallback changes proposed by the agent?",
            review(message),
            undefined,
            signal,
        );
        return answer === "save" && !disposed && !signal.aborted;
    }

    async function execute({ sessionID, prompt }: { sessionID: string; prompt: { text: string } }) {
        const [verb, ...args] = prompt.text.trim().split(/\s+/);
        if (verb.toLowerCase() === "show") return actions.report(sessionID);
        if (pending.has(sessionID)) throw new Error("Finish or dismiss the open Fallback form first.");
        // Return the command response as soon as the first form is visible.
        // A mobile client may wait for that response before accepting input.
        let ready!: () => void;
        const opened = new Promise<void>((resolve) => {
            ready = resolve;
        });
        async function ask(title: string, field: Extract<Field, { type: "multiselect" }>): Promise<string[]>;
        async function ask(title: string, field: Extract<Field, { type: "string" }>): Promise<string>;
        async function ask(title: string, field: Field) {
            const answer = await present(sessionID, title, field, ready);
            if (answer === undefined || Array.isArray(answer) !== (field.type === "multiselect")) throw new Cancelled();
            return answer;
        }
        const dialog: Dialog = {
            multi: (title, options, description) =>
                ask(title, {
                    key: "choice",
                    type: "multiselect",
                    title: "Select one or more to review",
                    description,
                    required: true,
                    minItems: 1,
                    options,
                }),
            async select({ title, options, current }) {
                const answer = await ask(title, {
                    key: "choice",
                    type: "string",
                    required: true,
                    title: "Choose an option",
                    ...(current !== undefined && { default: current }),
                    options: options.map(({ value, title: label, description }) => ({ value, label, description })),
                });
                return options.find((option) => option.value === answer)?.value;
            },
            prompt: ({ title, value, description }) =>
                ask(title, {
                    key: "choice",
                    type: "string",
                    title: title.startsWith("Cooldown") ? "Seconds" : "Model pattern",
                    description,
                    required: true,
                    ...(value && { default: value }),
                }),
            confirm: async ({ title, message }) => (await ask(title, review(message))) === "save",
        };
        const show = (message: string) =>
            ask("Fallback", {
                key: "choice",
                type: "string",
                required: true,
                title: message,
                description: message,
                options: [{ value: "done", label: "Done" }],
            });

        async function run() {
            let action = verb.toLowerCase();
            if (action === "reset") {
                if (args.length) {
                    await show("Use /fallback edit <agent> or /fallback edit <provider/model pattern>.");
                    return;
                }
                const result = await actions.reset(sessionID);
                await show("error" in result ? result.error : `Restored ${result.selected || "the preferred model"}.`);
                return;
            }
            if (action && action !== "show" && action !== "init" && action !== "edit") {
                await show("Use /fallback show, /fallback init, /fallback edit or /fallback reset.");
                return;
            }
            if (args.length && (action !== "edit" || args.length !== 1)) {
                await show("Use /fallback edit <agent> or /fallback edit <provider/model pattern>.");
                return;
            }
            if (action === "show") return actions.report(sessionID);
            const status =
                !action || action === "init" || action === "edit" ? await actions.status(sessionID) : undefined;
            if (!action) {
                action = await ask("Fallback", {
                    key: "choice",
                    type: "string",
                    required: true,
                    title: `${status!.agent || "Session"} · ${status!.selected || "Server default"}`,
                    description: statusLines(status!, Date.now()).join("\n"),
                    options: [
                        { value: "show", label: "Show global configuration" },
                        { value: "init", label: "Review suggested chains" },
                        { value: "edit", label: "Edit settings" },
                        { value: "reset", label: "Reset this agent’s cooldowns" },
                        { value: "done", label: "Done" },
                    ],
                });
                if (action === "show") return actions.report(sessionID);
                if (action === "done") return;
            }
            if (action !== "init" && action !== "edit") {
                await show("Use /fallback show, /fallback init, /fallback edit or /fallback reset.");
                return;
            }
            const sessionStatus = status ?? (await actions.status(sessionID));
            const settings = await actions.settings();
            if ("error" in settings) return show(settings.error);
            const draft = await configure(dialog, settings, action, sessionStatus.agent ?? undefined, args[0]);
            if (!draft || disposed) return;
            const saved = await actions.settings(draft.input);
            if ("error" in saved) await show(saved.error);
        }
        const task = run().catch(async (error) => {
            if (error instanceof Cancelled || disposed) return;
            await show(error instanceof Error ? error.message : "Could not load Fallback settings.");
        });
        await Promise.race([opened, task]);
    }

    async function cancel(sessionID: string) {
        const entry = pending.get(sessionID);
        if (!entry) return;
        settle(sessionID, entry.id);
        await forms.cancel({ sessionID, formID: entry.id }).catch(() => {});
    }

    async function dispose() {
        disposed = true;
        await Promise.all([...pending.keys()].map(cancel));
    }
    return { execute, approve, settle, cancel, dispose };
}
