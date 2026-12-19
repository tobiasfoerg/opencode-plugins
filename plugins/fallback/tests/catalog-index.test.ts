import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { modelIndex } from "../src/lib/catalog-index.ts";
import { available, parseRef } from "../src/lib/chains.ts";
import { diagnostics } from "../src/lib/rules.ts";

const entry = gen.record({
    providerID: gen.constantFrom("a", "b"),
    id: gen.constantFrom("one", "two", "other/manual"),
    variants: gen.array(gen.constantFrom("fast", "slow", "default"), { maxLength: 3 }),
});
const variants = ["fast", "slow", "default", "missing"] as const;

propTest(
    "model index keeps the first duplicate while availability checks every duplicate",
    property(gen.array(entry, { minLength: 0, maxLength: 8 }), (models) => {
        const index = modelIndex(models);
        const bases = new Set(models.map((model) => `${model.providerID}/${model.id}`));
        assert.equal(index.size, bases.size, "index-size-matches-unique-refs");
        for (const base of bases) {
            const first = models.find((model) => `${model.providerID}/${model.id}` === base);
            assert.ok(first, "first-model-exists");
            assert.equal(index.get(base), first, "index-keeps-first-duplicate");
            const union = new Set<string>(
                models.filter((model) => `${model.providerID}/${model.id}` === base).flatMap((model) => model.variants),
            );
            for (const variant of variants) {
                const want = variant === "default" || union.has(variant);
                assert.equal(available(models, parseRef(`${base}#${variant}`)), want, "available-checks-any-duplicate");
                assert.equal(
                    available(models, parseRef(`${base}#${variant}`), index),
                    want,
                    "indexed-available-checks-any-duplicate",
                );
            }
            const firstVariants = new Set<string>(first.variants);
            const laterOnly = [...union].find((variant) => variant !== "default" && !firstVariants.has(variant));
            if (laterOnly) {
                assert.deepEqual(
                    diagnostics([`${base}#${laterOnly}`], models, index),
                    [`Unsupported variant: ${base}#${laterOnly}`, "No usable model in this chain."],
                    "diagnostics-uses-first-duplicate",
                );
            }
        }
    }),
);
