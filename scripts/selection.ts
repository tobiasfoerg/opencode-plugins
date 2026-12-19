export function affected(plugins: string[], paths: string[]) {
    const selected = new Set<string>();
    for (const path of paths) {
        const [dir, name] = path.split("/");
        if (dir !== "plugins" || !plugins.includes(name)) return plugins;
        selected.add(name);
    }
    return selected.size ? [...selected].sort() : plugins;
}
