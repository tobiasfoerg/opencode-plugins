export function affected(plugins: string[], paths: string[]) {
    const selected = new Set<string>();
    for (const path of paths) {
        const [dir, name] = path.split("/");
        if (dir !== "plugins" || !plugins.includes(name)) return plugins;
        selected.add(name);
    }
    return selected.size ? [...selected].sort() : plugins;
}

// Keep the original headings readable alongside Release Please's dated
// compare links. A patch release can use H3, as can sections within a release.
export function releaseNotes(changelog: string, slug: string, version: string) {
    const sections = changelog.split(/^(?=## |### \[?\d+\.\d+\.\d+)/m);
    const compare = `https://github.com/tobiasfoerg/opencode-plugins/compare/${slug}-v`;
    const matches = sections.filter((section) => {
        const heading = section.split("\n", 1)[0];
        if (heading === `## ${version}`) return true;
        const link = /^###? \[([^\]]+)\]\(([^)]+)\) \(\d{4}-\d{2}-\d{2}\)$/.exec(heading);
        return link?.[1] === version && link[2].startsWith(compare) && link[2].endsWith(`...${slug}-v${version}`);
    });
    if (matches.length !== 1) return;
    const body = matches[0].split("\n").slice(1).join("\n").trim().replace(/^\* /gm, "- ");
    if (/^- \S/m.test(body)) return `${body}\n`;
}
