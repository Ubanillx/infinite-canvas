import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("shared previews bypass current-workspace image keys and preserve tinting", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/assets-sharing-preview.fixture.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "test", fixture], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(`${stdout}\n${stderr}`).toMatch(/\b2 pass\b/);
});
