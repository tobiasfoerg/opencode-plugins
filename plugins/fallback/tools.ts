import type { ToolEditor } from "@opencode/plugin/promise/tool";
import { buildDraft } from "./configure.ts";
import { suggestions } from "./gui/suggestions.ts";
import type { Result, Save, Settings, Status } from "./types.ts";

type Actions = {
    settings(input?: Save): Promise<Result<Settings>>;
    status(sessionID: string): Promise<Status>;
    approve(sessionID: string, summary: string, signal: AbortSignal): Promise<boolean>;
};

const empty = { type: "object", properties: {}, additionalProperties: false } as const;
const output = (value: unknown) => ({ content: JSON.stringify(value) });

export function registerTools(editor: ToolEditor, actions: Actions) {
    editor.add({
        name: "fallback_status",
        options: { codemode: false },
        description:
            "Show the selected model, fallback rule, last failure, diagnostics and cooldowns (Unix milliseconds). Read only.",
        input: empty,
        execute: async (_, { sessionID }) => output(await actions.status(sessionID)),
    });
    editor.add({
        name: "fallback_settings",
        options: { codemode: false },
        description:
            "Read server-wide Fallback rules, cooldown, agents, model IDs, variants and suggested chains. Suggestions are unsaved.",
        input: empty,
        execute: async () => {
            const settings = await actions.settings();
            if ("error" in settings) return output(settings);
            return output({ ...settings, suggestions: suggestions(settings).filter((item) => item.backups.length) });
        },
    });
    editor.add({
        name: "fallback_configure",
        options: { codemode: false },
        description:
            "Propose server-wide Fallback changes after reading fallback_settings. The user must approve the exact batch in a session form. Respect cancellation. Use this tool for agent-requested edits.",
        input: {
            type: "object",
            additionalProperties: false,
            required: ["changes"],
            properties: {
                cooldownSeconds: {
                    type: "integer",
                    minimum: 1,
                    maximum: 86400,
                    description: "Shared minimum cooldown.",
                },
                changes: {
                    type: "array",
                    maxItems: 32,
                    description: "One change per rule. Use [] for a cooldown-only change.",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["scope", "name", "action"],
                        properties: {
                            scope: { type: "string", enum: ["agents", "providers", "patterns"] },
                            name: {
                                type: "string",
                                description: "Agent ID, provider ID, or dynamic source pattern like openai/*.",
                            },
                            action: { type: "string", enum: ["set", "enable", "disable", "delete"] },
                            models: {
                                type: "array",
                                minItems: 1,
                                maxItems: 16,
                                items: { type: "string" },
                                description:
                                    "Only for set: full replacement in order. Agents/providers start with an exact primary. Patterns contain backups only. Use provider/model#variant or backup globs such as */*free, expanded once (16 models max).",
                            },
                        },
                    },
                },
            },
        },
        execute: async (input, { sessionID, signal }) => {
            const settings = await actions.settings();
            if ("error" in settings) return output(settings);
            let draft;
            try {
                draft = buildDraft(settings, input);
            } catch (error) {
                return output({ error: error instanceof Error ? error.message : "Invalid Fallback changes." });
            }
            if (!(await actions.approve(sessionID, draft.summary, signal)) || signal.aborted) {
                return output({ saved: false, cancelled: true });
            }
            // Save the reviewed snapshot and its original revision. Never
            // re-expand a glob or merge concurrent edits after approval.
            const result = await actions.settings(draft.input);
            if ("error" in result) return output({ error: result.error });
            return output({ saved: true, config: result.config });
        },
    });
}
