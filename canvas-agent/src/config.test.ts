import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_PROMPT, CODEX_AGENT_PROMPT, ensureSiteWorkspace, PI_AGENT_PROMPT, SHARED_AGENT_PROMPT, writeConfigFile, type CanvasAgentConfig } from "./config.js";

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
