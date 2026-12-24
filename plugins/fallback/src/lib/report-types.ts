export type ReportQuery = {
    sessionID: string;
    scope?: "session" | "project";
    range?: "today" | "7d" | "30d" | "custom";
    from?: number;
    to?: number;
};
export type ReportChange = { sessionID: string; enabled?: boolean; days?: number; clear?: boolean };
export type Usage = {
    steps: number;
    tokens: number | null;
    cost: number | null;
    tokenSamples: number;
    costSamples: number;
};
export type Report = Usage & {
    scope: "session" | "project";
    from: number;
    to: number;
    enabled: boolean;
    days: number;
    since: number | null;
    gaps: number;
    executions: number;
    affected: number;
    hops: number;
    recovered: number;
    failed: number;
    interrupted: number;
    unknown: number;
    recoveryMs: number | null;
    nativeRetries: number;
    manual: number;
    cooldown: number;
    exhausted: number;
    models: (Usage & { model: string; selected: string | null })[];
    agents: (Usage & { agent: string; child: boolean })[];
    fallbacks: { agent: string; from: string; to: string | null; reason: string; count: number }[];
};
