import type { Report, ReportChange, ReportQuery } from "./report-types.ts";

export type Rules = Record<string, string[]>;
export type Scope = "agents" | "providers" | "patterns";
export type Config = {
    agents: Rules;
    providers: Rules;
    patterns?: Rules;
    cooldownSeconds: number;
    disabled?: { agents: string[]; providers: string[]; patterns?: string[] };
};
export type ModelRef = { providerID: string; id: string; variant?: string };
export type ModelEntry = { providerID: string; id: string; variants: string[] };
export type Save = {
    revision: string;
    config: Config;
    sources?: Record<string, "ui" | "options" | "default">;
    legacy?: boolean;
    resetOverrides?: true | string[];
};
export type Settings = Save & {
    agents: string[];
    models: ModelEntry[];
    agentModels?: Record<string, string>;
    hiddenAgents?: string[];
};
export type Cooldowns = Record<string, number>;
export type SwitchNotice = { sessionID: string; agent: string; from: string; to: string; reason: string };
export type BlockedNotice = { sessionID: string; reason: string };
export type LastFailure = { model: string; reason: string; at: number };
export type Status = {
    agent: string | null;
    selected: string | null;
    rule: string | null;
    chain: string[];
    preferred: string | null;
    cooldowns: Cooldowns;
    disabled?: boolean;
    lastFailure?: LastFailure;
    attempted?: string[];
    diagnostics?: string[];
};
export type Methods = {
    report: { input: ReportQuery; output: Report };
    reportChange: { input: ReportChange; output: Report };
    read: { input: Record<string, never>; output: Settings };
    save: { input: Save; output: Settings };
    status: { input: { sessionID: string }; output: Status };
    reset: { input: { sessionID: string }; output: Status };
};
export type Result<T> = T | { error: string };
