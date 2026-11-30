import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const local = join(root, ".local", "upstream-v1");
const source = join(local, "source");
const upstreamHome = join(local, "home");
const workspace = join(local, "workspace");
const commit = "4c67f1ece4f4edaef81e58e964eb78abb1e9809d";
const mode = process.argv[2];

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { stdio: "inherit", ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
}

function gitOutput(...args) {
    const result = spawnSync("git", args, { cwd: source, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || "Git command failed");
    return result.stdout.trim();
}

try {
    if (!["setup", "cli", "desktop", "web", "mcp"].includes(mode) || process.argv.length !== 3) {
        throw new Error("Usage: node scripts/upstream-local.mjs setup|cli|desktop|web|mcp");
    }
    if (mode === "setup" && !existsSync(source)) {
        mkdirSync(local, { recursive: true });
        run("git", ["clone", "--no-checkout", "https://github.com/basketikun/infinite-canvas.git", source]);
        run("git", ["checkout", "--detach", commit], { cwd: source });
    }
    if (!existsSync(join(source, ".git"))) throw new Error("Run npm run upstream:setup first, or inspect the incomplete source directory.");
    if (gitOutput("rev-parse", "HEAD") !== commit || gitOutput("status", "--porcelain", "--untracked-files=no")) {
        throw new Error("Upstream source is modified or at a different commit. Inspect it before continuing.");
    }
    if (mode === "setup") {
        const command = process.platform === "win32" ? "cmd.exe" : "corepack";
        const args = process.platform === "win32" ? ["/d", "/s", "/c", "corepack pnpm install --frozen-lockfile"] : ["pnpm", "install", "--frozen-lockfile"];
        run(command, args, { cwd: source });
    } else {
        if (!existsSync(join(source, "node_modules"))) throw new Error("Run npm run upstream:setup first.");
        const appData = join(upstreamHome, "AppData", "Roaming");
        const localAppData = join(upstreamHome, "AppData", "Local");
        mkdirSync(upstreamHome, { recursive: true });
        mkdirSync(workspace, { recursive: true });
        if (process.platform === "win32") {
            mkdirSync(appData, { recursive: true });
            mkdirSync(localAppData, { recursive: true });
        }
        const env = { ...process.env, HOME: upstreamHome, USERPROFILE: upstreamHome, APPDATA: appData, LOCALAPPDATA: localAppData, XDG_CONFIG_HOME: join(upstreamHome, ".config"), XDG_DATA_HOME: join(upstreamHome, ".local", "share") };
        for (const key of Object.keys(env)) if (key.startsWith("INFINITE_CANVAS_")) delete env[key];
        if (mode !== "mcp") console.log(`Upstream source: ${source}\nLocal workspace: ${workspace}\nLocal configuration: ${upstreamHome}`);
        if (mode === "cli" || mode === "mcp") {
            const cliArgs = mode === "mcp" ? ["mcp"] : ["serve", "--data-dir", workspace, "--port", "17381"];
            run(process.execPath, [join(source, "node_modules", "tsx", "dist", "cli.mjs"), join(source, "apps", "cli", "src", "dev.ts"), ...cliArgs], { cwd: source, env });
        } else if (mode === "desktop") {
            run(process.execPath, [join(source, "apps", "desktop", "node_modules", "electron", "cli.js"), ".", "--data-dir", workspace, "--port", "17381"], { cwd: join(source, "apps", "desktop"), env });
        } else {
            run(process.execPath, [join(source, "apps", "web", "node_modules", "vite", "bin", "vite.js"), "--host", "127.0.0.1", "--port", "17382", "--strictPort"], { cwd: join(source, "apps", "web"), env });
        }
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
