import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("browser script ledger serializes claims and verifies receipts", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/generation-script-ledger.fixture.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "test", fixture], {
        cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
});
