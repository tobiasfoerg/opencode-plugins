import { Rpc } from "@opencode/plugin/rpc";

const object = { type: "object" } as const;
const resetOverrides = {
    anyOf: [
        { type: "boolean", enum: [true] },
        { type: "array", items: { type: "string" }, minItems: 1 },
    ],
} as const;
const session = {
    input: {
        ...object,
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
    },
    output: object,
} as const;
export default Rpc.define({
    id: "fallback",
    methods: {
        read: { input: { ...object, additionalProperties: false }, output: object },
        status: session,
        report: {
            ...session,
            input: {
                ...session.input,
                properties: {
                    ...session.input.properties,
                    scope: { type: "string", enum: ["session", "project"] },
                    range: { type: "string", enum: ["today", "7d", "30d", "custom"] },
                    from: { type: "integer" },
                    to: { type: "integer" },
                },
            },
        },
        reportChange: {
            ...session,
            input: {
                ...session.input,
                properties: {
                    ...session.input.properties,
                    enabled: { type: "boolean" },
                    days: { type: "integer", minimum: 1, maximum: 90 },
                    clear: { type: "boolean" },
                    resetOverrides,
                },
            },
        },
        reset: session,
        save: {
            input: {
                ...object,
                properties: {
                    revision: { type: "string" },
                    resetOverrides,
                    config: { ...object, required: ["agents", "providers", "cooldownSeconds"] },
                },
                required: ["revision", "config"],
                additionalProperties: false,
            },
            output: object,
        },
    },
    events: {
        blocked: {
            schema: {
                ...object,
                properties: { sessionID: { type: "string" }, reason: { type: "string" } },
                required: ["sessionID", "reason"],
                additionalProperties: false,
            },
        },
        switched: {
            schema: {
                ...object,
                properties: {
                    sessionID: { type: "string" },
                    agent: { type: "string" },
                    from: { type: "string" },
                    to: { type: "string" },
                    reason: { type: "string" },
                },
                required: ["sessionID", "agent", "from", "to", "reason"],
                additionalProperties: false,
            },
        },
    },
});
