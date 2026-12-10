import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { AGENT_PROMPT, CODEX_AGENT_PROMPT, CONFIG_DIR, CONFIG_FILE, ensureRequestWorkspace, ensureSiteWorkspace, loadConfig, normalizeUuid, PI_AGENT_PROMPT, SHARED_AGENT_PROMPT, updateRequestWorkspace, writeConfigFile, type CanvasAgentConfig } from "./config.js";

const sample: CanvasAgentConfig = { url: "http://127.0.0.1:17371", token: "test-token" };

function makeTempBase(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "canvas-agent-config-test-"));
}

// POSIX-only: chmod semantics differ on Windows, where these modes are advisory.
const posix = process.platform === "win32" ? { skip: true } : {};

test("Pi and Codex prompts share platform rules and keep local tool instructions separate", () => {
    assert.match(SHARED_AGENT_PROMPT, /^# Infinite Canvas Agent/);
    assert.match(SHARED_AGENT_PROMPT, /`viewer` 时只调用只读工具/);
    assert.match(SHARED_AGENT_PROMPT, /`requestId`.*`canvas_generate_\*`/);
    assert.match(SHARED_AGENT_PROMPT, /避免连续高频轮询.*当前状态与任务 ID/);
    assert.ok(PI_AGENT_PROMPT.startsWith(SHARED_AGENT_PROMPT.trimEnd()));
    assert.ok(CODEX_AGENT_PROMPT.startsWith(SHARED_AGENT_PROMPT.trimEnd()));
    assert.match(PI_AGENT_PROMPT, /你是 Pi/);
    assert.match(PI_AGENT_PROMPT, /没有 Shell、本地文件读写、Python 或 Office 执行能力，也不支持非图片附件/);
    assert.doesNotMatch(PI_AGENT_PROMPT, /canvas_export_image|canvas_import_artifact|canvas-image-info|office-tools\.md|\.infinite-canvas\/files|## Codex 引擎/);
    assert.equal(AGENT_PROMPT, CODEX_AGENT_PROMPT);
    assert.match(CODEX_AGENT_PROMPT, /`infinite-canvas` MCP 工具，禁止用 Shell 绕过 MCP/);
    assert.match(CODEX_AGENT_PROMPT, /`cwd` 是隔离的会话工作区/);
    assert.match(CODEX_AGENT_PROMPT, /`networkAccess: false`/);
    assert.match(CODEX_AGENT_PROMPT, /`artifacts\/`.*`canvas_import_artifact`/);
    assert.match(CODEX_AGENT_PROMPT, /`canvas_import_artifact`.*图片或文本类文件.*PDF 或 Office.*PNG.*Markdown/);
});

test("Only Codex receives installed Office runtime instructions when enabled", async (t) => {
    const previous = process.env.INFINITE_CANVAS_OFFICE_TOOLS;
    t.after(() => {
        if (previous === undefined) delete process.env.INFINITE_CANVAS_OFFICE_TOOLS;
        else process.env.INFINITE_CANVAS_OFFICE_TOOLS = previous;
    });
    process.env.INFINITE_CANVAS_OFFICE_TOOLS = "1";
    const enabled = await import(new URL("./config.ts?office-tools-enabled", import.meta.url).href) as typeof import("./config.js");
    delete process.env.INFINITE_CANVAS_OFFICE_TOOLS;
    const disabled = await import(new URL("./config.ts?office-tools-disabled", import.meta.url).href) as typeof import("./config.js");
    assert.match(enabled.CODEX_AGENT_PROMPT, /容器已预装 Python\/Pillow.*office-tools\.md/);
    assert.doesNotMatch(disabled.CODEX_AGENT_PROMPT, /office-tools\.md/);
    assert.equal(enabled.PI_AGENT_PROMPT, disabled.PI_AGENT_PROMPT);
    assert.doesNotMatch(enabled.PI_AGENT_PROMPT, /office-tools\.md|canvas-image-info/);
});

test("Workspace initialization installs the Codex prompt and preserves custom instructions", (t) => {
    const base = makeTempBase();
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    for (const [dir, initial, expected] of [
        ["empty", "", CODEX_AGENT_PROMPT],
        ["generated", "# Infinite Canvas Agent\n旧说明", CODEX_AGENT_PROMPT],
        ["custom", "# 自定义工作区说明", "# 自定义工作区说明"],
    ]) {
        const workspacePath = path.join(base, dir);
        const instructions = path.join(workspacePath, "AGENTS.md");
        fs.mkdirSync(workspacePath);
        fs.writeFileSync(instructions, initial);
        ensureSiteWorkspace({ ...sample, workspace: { workspacePath } });
        assert.equal(fs.readFileSync(instructions, "utf8"), expected);
    }
});

test("writeConfigFile creates directory 0700 and file 0600", posix, () => {
    const base = makeTempBase();
    const dir = path.join(base, "nested-config");
    const file = path.join(dir, "canvas-agent.json");
    try {
        writeConfigFile(dir, file, sample);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("writeConfigFile tightens existing loose permissions", posix, () => {
    const base = makeTempBase();
    const dir = path.join(base, "existing-config");
    const file = path.join(dir, "canvas-agent.json");
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(file, "{}", { mode: 0o644 });
    try {
        writeConfigFile(dir, file, sample);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("writeConfigFile persists the config content", () => {
    const base = makeTempBase();
    const file = path.join(base, "canvas-agent.json");
    try {
        writeConfigFile(base, file, sample);
        assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), sample);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("normalizeUuid rejects malformed values and lowercases valid UUIDs", () => {
    assert.equal(normalizeUuid("------------------------------------"), "");
    assert.equal(normalizeUuid("11111111-1111-4111-8111-ABCDEFABCDEF"), "11111111-1111-4111-8111-abcdefabcdef");
});

test("loadConfig creates only for ENOENT and preserves malformed existing content", (t) => {
    const base = makeTempBase();
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const file = path.join(base, "nested", "canvas-agent.json");
    const dir = path.dirname(file);
    const created = loadConfig(true, file, dir);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), created);

    const malformed = "{broken-json";
    fs.writeFileSync(file, malformed);
    assert.throws(() => loadConfig(true, file, dir), SyntaxError);
    assert.equal(fs.readFileSync(file, "utf8"), malformed);
});

test("updateRequestWorkspace leaves in-memory config unchanged when persistence fails", (t) => {
    const workspaceId = crypto.randomUUID();
    const root = path.join(CONFIG_DIR, "codex-workspaces", workspaceId);
    const config: CanvasAgentConfig = { ...sample };
    const originalRename = fsSync.renameSync;
    const failure = t.mock.method(fsSync, "renameSync", (source: fsSync.PathLike, destination: fsSync.PathLike) => {
        if (String(destination) === CONFIG_FILE) throw new Error("disk commit failed");
        return originalRename(source, destination);
    });
    t.after(() => {
        failure.mock.restore();
        fs.rmSync(root, { recursive: true, force: true });
    });

    assert.throws(() => updateRequestWorkspace(config, workspaceId, { activeThreadId: "thread-1" }), /disk commit failed/);
    assert.equal(config.workspaces, undefined);
});

test("writeConfigFile atomic replacements remain readable during concurrent reads", async () => {
    const base = makeTempBase();
    const file = path.join(base, "canvas-agent.json");
    const stop = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const worker = new Worker(`
        const { parentPort, workerData } = require("node:worker_threads");
        const fs = require("node:fs");
        const stop = new Int32Array(workerData.stop);
        let reads = 0;
        try {
            while (Atomics.load(stop, 0) === 0) {
                JSON.parse(fs.readFileSync(workerData.file, "utf8"));
                reads += 1;
            }
            parentPort.postMessage({ reads });
        } catch (error) {
            parentPort.postMessage({ error: error.message });
        }
    `, { eval: true, workerData: { file, stop } });
    try {
        writeConfigFile(base, file, sample);
        await new Promise((resolve) => setImmediate(resolve));
        let successfulWrites = 0;
        let current = sample;
        for (let revision = 0; revision < 30; revision += 1) {
            const next = { ...sample, token: `token-${revision}` };
            try {
                writeConfigFile(base, file, next);
                successfulWrites += 1;
                current = next;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
            }
            assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), current);
        }
        assert.ok(successfulWrites > 0);
        Atomics.store(new Int32Array(stop), 0, 1);
        const result = await new Promise<{ reads?: number; error?: string }>((resolve, reject) => {
            worker.once("message", resolve);
            worker.once("error", reject);
        });
        assert.equal(result.error, undefined);
        assert.ok((result.reads || 0) > 0);
    } finally {
        Atomics.store(new Int32Array(stop), 0, 1);
        await worker.terminate();
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("request users in one workspace receive distinct Codex directories", (t) => {
    const workspaceId = crypto.randomUUID();
    const firstUserId = crypto.randomUUID();
    const secondUserId = crypto.randomUUID();
    const root = path.join(CONFIG_DIR, "codex-workspaces", workspaceId);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const config = { ...sample };
    const first = ensureRequestWorkspace(config, workspaceId, firstUserId);
    const second = ensureRequestWorkspace(config, workspaceId, secondUserId);
    assert.notEqual(first.workspacePath, second.workspacePath);
    assert.equal(first.workspacePath, path.join(root, "users", firstUserId));
    assert.equal(second.workspacePath, path.join(root, "users", secondUserId));
});
