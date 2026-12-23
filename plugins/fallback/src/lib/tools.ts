import type { ToolEditor } from "@opencode/plugin/promise/tool";
import { buildDraft } from "./configure.ts";
import { suggestions } from "./suggestions.ts";
import type { Report, ReportQuery } from "./report-types.ts";
import type { Result, Save, Settings, Status } from "./types.ts";

type Actions = {
    settings(input?: Save): Promise<Result<Settings>>;
    status(sessionID: string): Promise<Status>;
    approve(sessionID: string, summary: string, signal: AbortSignal): Promise<boolean>;
    usage?(query: ReportQuery): Promise<Report>;
};

const empty = { type: "object", properties: {}, additionalProperties: false } as const;
const output = (value: unknown) => ({ content: JSON.stringify(value) });

export function registerTools(editor: ToolEditor, actions: Actions) {
    editor.add({
        name: "fallback_report",
        options: { codemode: false },
        description:
            "Read-only aggregate Fallback usage report for the current session. Returns totals only, with no raw IDs or model/agent/fallback breakdown. No project-wide data.",
        input: {
            type: "object",
            additionalProperties: false,
            properties: {
                range: {
                    type: "string",
                    enum: ["today", "7d", "30d"],
                    description: "Reporting window (default 7d).",
                },
            },
        },
        execute: async (raw: unknown, { sessionID }) => {
            if (!actions.usage) return output({ error: "Fallback usage reporting is unavailable." });
            const input = raw as { range?: "today" | "7d" | "30d" };
            const report = await actions.usage({ sessionID, scope: "session", range: input.range ?? "7d" });
            const {
                models: _models,
                agents: _agents,
                fallbacks: _fallbacks,
                since: _since,
                gaps: _gaps,
                days: _days,
                ...totals
            } = report;
            return output({ ...totals, enabledByDefault: true });
        },
    });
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
            "Read server-wide Fallback rules and catalog. Catalog filtering/pagination is opt-in; omitted arguments return the full catalog and unsaved suggestions.",
        input: {
            type: "object",
            additionalProperties: false,
            properties: {
                catalog: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        kind: { type: "string", enum: ["agents", "models"] },
                        query: { type: "string", description: "Case-insensitive substring filter." },
                        offset: { type: "integer", minimum: 0 },
                        limit: { type: "integer", minimum: 1, maximum: 100 },
                    },
                },
                includeSuggestions: {
                    type: "boolean",
                    description: "Include unsaved suggested chains (default true).",
                },
            },
        },
        execute: async (raw: unknown) => {
            const input = raw as {
                catalog?: { kind?: "agents" | "models"; query?: string; offset?: number; limit?: number };
                includeSuggestions?: boolean;
            };
            const settings = await actions.settings();
            if ("error" in settings) return output(settings);
            const result: Record<string, unknown> = { ...settings };
            const catalog = input.catalog;
            if (catalog) {
                const kind = catalog.kind ?? "models";
                const query = catalog.query?.toLocaleLowerCase();
                const items = (kind === "agents" ? settings.agents : settings.models).filter(
                    (item) =>
                        !query ||
                        (typeof item === "string" ? item : `${item.providerID}/${item.id}`)
                            .toLocaleLowerCase()
                            .includes(query),
                );
                const offset = catalog.offset ?? 0;
                const limit = catalog.limit;
                const page = limit === undefined ? items.slice(offset) : items.slice(offset, offset + limit);
                result[kind] = page;
                result.catalog = {
                    kind,
                    offset,
                    count: page.length,
                    total: items.length,
                    hasMore: offset + page.length < items.length,
                    ...(offset + page.length < items.length && { nextOffset: offset + page.length }),
                };
            }
            if (input.includeSuggestions !== false) {
                result.suggestions = suggestions(settings).filter((item) => item.backups.length);
            }
            return output(result);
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
                compact: {
                    type: "boolean",
                    description: "Return only save status, revision and applied rule names (default false).",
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
        execute: async (raw: unknown, { sessionID, signal }) => {
            const input = raw as {
                changes: { scope: string; name: string }[];
                cooldownSeconds?: number;
                compact?: boolean;
            };
            const settings = await actions.settings();
            if ("error" in settings) return output(settings);
            let draft;
            try {
                const { compact: _compact, ...proposal } = input;
                draft = buildDraft(settings, proposal);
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
            if (input.compact) {
                return output({
                    saved: true,
                    revision: result.revision,
                    applied: input.changes.map(({ scope, name }) => `${scope}:${name}`),
                    ...(input.cooldownSeconds !== undefined && { cooldownSeconds: result.config.cooldownSeconds }),
                });
            }
            return output({ saved: true, config: result.config });
        },
    });
}
