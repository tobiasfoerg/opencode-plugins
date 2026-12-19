import assert from "node:assert/strict";
import { suggestions } from "../src/lib/suggestions.ts";
import { makeSettings, profiles } from "./benchmark-fixture.ts";
import { openServer, unwrap } from "./plugin-host.ts";

// pnpm --filter opencode-fallback run benchmark --json
// Copy this file and benchmark-fixture.ts to the baseline checkout for comparison.
function summarize(samples: number[]) {
    const sorted = samples.sort((a, b) => a - b);
    const ms = (value: number) => Number(value.toFixed(4));
    const n = samples.length;
    return {
        iterations: n,
        medianMs: ms((sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2),
        meanMs: ms(samples.reduce((sum, value) => sum + value, 0) / n),
        p95Ms: ms(sorted[Math.ceil(n * 0.95) - 1]),
    };
}

const catalogs = profiles.map((profile) => {
    const settings = makeSettings(profile);
    const samples = [];
    for (let i = -profile.warmup; i < profile.iterations; i++) {
        const start = performance.now();
        const result = suggestions(settings);
        const elapsed = performance.now() - start;
        assert.equal(result.length, profile.agents);
        assert(result.some((item) => item.backups.length > 0));
        if (i >= 0) samples.push(elapsed);
    }
    return { profile: profile.name, models: settings.models.length, agents: profile.agents, ...summarize(samples) };
});

async function benchmark(scenario: "read" | "save" | "prompts", iterations: number) {
    const samples = [];
    let lists = 0;
    const { config } = makeSettings(profiles[2]);
    for (let i = -2; i < iterations; i++) {
        const app = await openServer(scenario === "save" ? new Map([["config", config]]) : undefined);
        try {
            const input = scenario === "save" ? unwrap(await app.rpc.read()) : undefined;
            app.before.list = async function count() {
                if (i >= 0) lists++;
                app.before.list = count;
                if (scenario === "prompts") await new Promise((resolve) => setTimeout(resolve, 10));
            };
            const start = performance.now();
            if (input) unwrap(await app.rpc.save({ revision: input.revision, config }));
            else if (scenario === "prompts") {
                await Promise.all(Array.from({ length: 8 }, (_, j) => app.prompt(`session-${j}`, "general")));
            } else unwrap(await app.rpc.read());
            if (i >= 0) samples.push(performance.now() - start);
        } finally {
            await app.close();
        }
    }
    return { scenario, catalogReads: lists / iterations, ...summarize(samples) };
}

const server = [await benchmark("read", 30), await benchmark("save", 20), await benchmark("prompts", 7)];
if (process.argv.includes("--json")) console.log(JSON.stringify({ catalogs, server }, null, 2));
else {
    console.log("Suggestions on synthetic catalogs");
    console.table(catalogs);
    console.log("Isolated server. Each prompts batch uses eight sessions and a simulated 10 ms catalog delay.");
    console.table(server);
}
