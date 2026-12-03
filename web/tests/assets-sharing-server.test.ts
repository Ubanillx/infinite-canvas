import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("shared asset middleware enforces authentication, revocation and isolated media copies", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/assets-sharing-server.fixture.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "test", fixture], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(`${stdout}\n${stderr}`).toMatch(/\b12 pass\b/);
});
