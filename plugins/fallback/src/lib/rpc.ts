import { Rpc } from "@opencode/plugin/rpc";

const object = { type: "object" } as const;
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
        reset: session,
        save: {
            input: {
                ...object,
                properties: {
                    revision: { type: "string" },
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
