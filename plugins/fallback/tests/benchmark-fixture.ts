import { validate } from "../src/lib/chains.ts";
import type { ModelEntry, Settings } from "../src/lib/types.ts";

export type Scale = {
    providers: number;
    modelsPerProvider: number;
    agents: number;
    ruleChains: number;
    providerRules: number;
    chainLength: number;
};

export type Profile = Scale & {
    name: string;
    warmup: number;
    iterations: number;
};

export const profiles: Profile[] = [
    {
        name: "small",
        providers: 8,
        modelsPerProvider: 6,
        agents: 40,
        ruleChains: 12,
        providerRules: 4,
        chainLength: 3,
        warmup: 5,
        iterations: 30,
    },
    {
        name: "medium",
        providers: 16,
        modelsPerProvider: 12,
        agents: 120,
        ruleChains: 48,
        providerRules: 12,
        chainLength: 4,
        warmup: 3,
        iterations: 15,
    },
    {
        name: "large",
        providers: 24,
        modelsPerProvider: 20,
        agents: 200,
        ruleChains: 80,
        providerRules: 16,
        chainLength: 5,
        warmup: 2,
        iterations: 8,
    },
];

function random(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function variant(next: () => number) {
    const roll = next();
    return roll < 0.2 ? "#low" : roll < 0.4 ? "#high" : "";
}

export function makeSettings(scale: Scale): Settings {
    const next = random(0xfa11bac + scale.providers * 1009 + scale.agents);
    const providerIDs = Array.from({ length: scale.providers }, (_, i) => `provider-${String(i).padStart(2, "0")}`);
    const models: ModelEntry[] = [];
    for (const [p, providerID] of providerIDs.entries()) {
        for (let m = 0; m < scale.modelsPerProvider; m++) {
            const free = (p * 3 + m) % 5 === 0;
            const suffix = free ? (p % 2 === 0 ? ":free" : "-free") : "";
            models.push({ providerID, id: `model-${p}-${m}${suffix}`, variants: ["low", "high"] });
        }
    }
    const chainLength = Math.min(scale.chainLength, models.length);
    const ref = (index: number, withVariant: boolean) => {
        const model = models[index];
        return `${model.providerID}/${model.id}${withVariant ? variant(next) : ""}`;
    };
    const chain = (primary: number, length: number) => {
        const indexes = [primary];
        const used = new Set(indexes);
        while (indexes.length < length && used.size < models.length) {
            const candidate = Math.floor(next() * models.length);
            if (used.has(candidate)) continue;
            used.add(candidate);
            indexes.push(candidate);
        }
        return indexes.map((index, position) => ref(index, position === 0 || next() < 0.25));
    };

    const agentRules: Record<string, string[]> = {};
    for (let i = 0; i < scale.ruleChains; i++) {
        agentRules[`rule-${String(i).padStart(3, "0")}`] = chain(Math.floor(next() * models.length), chainLength);
    }
    const providerRules: Record<string, string[]> = {};
    const sourceProviders = Math.max(1, Math.floor(scale.providers / 2));
    for (let i = 0; i < scale.providerRules; i++) {
        const p = i % sourceProviders;
        const primary = p * scale.modelsPerProvider + Math.floor(next() * scale.modelsPerProvider);
        providerRules[providerIDs[p]] = chain(primary, chainLength);
    }

    const agents: string[] = [];
    const agentModels: Record<string, string> = {};
    const targetProviders = Math.max(1, scale.providers - sourceProviders);
    for (let i = 0; i < scale.agents; i++) {
        const name = `agent-${String(i).padStart(3, "0")}`;
        const p = sourceProviders + (i % targetProviders);
        const target =
            p * scale.modelsPerProvider + (Math.floor(next() * scale.modelsPerProvider) % scale.modelsPerProvider);
        agents.push(name);
        agentModels[name] = ref(target, true);
    }

    return {
        revision: "bench",
        config: validate({ agents: agentRules, providers: providerRules, cooldownSeconds: 600 }),
        models,
        agents,
        agentModels,
    };
}
