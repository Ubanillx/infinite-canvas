import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("creation scripts claim once and recover saved results without generation", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/creation-script.fixture.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "test", fixture], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe" });
    const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${output}\n${error}`).toBe(0);
});

test("creation workbench renders promptly and recovers only the opened history", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/create-workbench.fixture.tsx", import.meta.url));
    const child = Bun.spawn([process.execPath, "test", fixture], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe" });
    const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${output}\n${error}`).toBe(0);
    expect(`${output}\n${error}`).toMatch(/\b8 pass\b/);
});
