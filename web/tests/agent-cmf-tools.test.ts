import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("agent CMF tools query color books, manage assets, and normalize canvas operations", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/agent-resource-tools.fixture.ts", import.meta.url));
    // Module mocks stay in the child process so other suites can use the real stores and media services.
    const child = Bun.spawn([process.execPath, "test", fixture, "--test-name-pattern", "^agent CMF"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        stdout: "pipe",
        stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
    expect(`${stdout}\n${stderr}`).toMatch(/\b11 pass\b/);
});
