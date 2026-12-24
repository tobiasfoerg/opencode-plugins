import { defineConfig } from "vite-plus";

export default defineConfig({
    create: {
        templates: [
            {
                name: "plugin",
                description: "OpenCode server plugin with optional TUI, Rune GUI, tools, RPC and Tear tests",
                template: "./generators/plugin",
            },
        ],
    },
    staged: {
        "*.{ts,mjs,js}": "vp check --deny-warnings",
        "*.{json,md,yml,yaml}": "vp fmt --check",
    },
    fmt: {
        // Release Please writes its own Markdown spacing and bullet style.
        ignorePatterns: ["plugins/*/CHANGELOG.md"],
        singleQuote: false,
        tabWidth: 4,
        printWidth: 120,
        sortPackageJson: false,
        overrides: [{ files: ["**/*.{json,yml,yaml,md}"], options: { tabWidth: 2 } }],
    },
    test: {
        include: ["tests/**/*.test.{mjs,ts}", "plugins/*/tests/**/*.test.{mjs,ts}"],
        coverage: {
            enabled: process.env.VITEST_COVERAGE === "true",
            provider: "v8",
            include: [`plugins/${process.env.COVERAGE_PLUGIN || "*"}/src/lib/*.ts`],
            exclude: ["**/types.ts"],
            reporter: ["text", "html", "lcov"],
        },
    },
    lint: {
        jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
        rules: { "vite-plus/prefer-vite-plus-imports": "error" },
        overrides: [
            // These validators deliberately reject ASCII control characters in model IDs.
            {
                files: ["plugins/fallback/src/lib/chains.ts", "plugins/fallback/src/lib/patterns.ts"],
                rules: { "no-control-regex": "off" },
            },
        ],
        options: { typeAware: true, typeCheck: true },
    },
});
