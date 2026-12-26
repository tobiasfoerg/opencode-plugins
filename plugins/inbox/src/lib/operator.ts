import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { policy } from "./scope.ts";

// Project config and plugin options must never choose the policy path.
export async function operatorPolicy(directory: string) {
    const env = process.env.OPENCODE_INBOX_POLICY;
    if (env !== undefined || !process.getuid) return policy(env);
    const uid = process.getuid();
    const home = homedir();
    const config = join(home, ".config");
    const root = join(config, "opencode");
    const privateDir = join(root, "inbox");
    const path = join(privateDir, "policy.json");
    try {
        const info = await lstat(path);
        if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || info.mode & 0o077) return policy(undefined);
        for (const dir of [home, config, root, privateDir]) {
            const stat = await lstat(dir);
            if (!stat.isDirectory() || stat.uid !== uid || stat.mode & (dir === privateDir ? 0o077 : 0o022))
                return policy(undefined);
        }
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const stat = await file.stat();
            if (
                stat.ino !== info.ino ||
                stat.dev !== info.dev ||
                stat.uid !== uid ||
                stat.nlink !== 1 ||
                !stat.isFile() ||
                stat.mode & 0o077 ||
                stat.size > 65536
            )
                return policy(undefined);
            const raw = await file.readFile("utf8");
            const parsed: unknown = JSON.parse(raw);
            if (
                directory &&
                parsed &&
                typeof parsed === "object" &&
                "directory" in parsed &&
                parsed.directory === directory
            )
                return policy(raw);
        } finally {
            await file.close();
        }
    } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT"))
            throw new Error("Cannot load private Inbox operator policy.");
    }
    return policy(undefined);
}
