import { expect, spyOn, test } from "bun:test";
import { Agent, createServer, type RequestListener, type Server } from "node:http";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forwardCanvasAgent } from "../src/server/canvas-agent-gateway";

async function listen(server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function setup(handler: RequestListener, options: { rpcAgent?: Agent; sseAgent?: Agent } = {}) {
    const dir = await fs.mkdtemp(join(tmpdir(), "canvas-agent-gateway-"));
    const file = join(dir, "config.json");
    const upstream = createServer(handler);
    const target = await listen(upstream);
    const gateway = createServer((req, res) => { void forwardCanvasAgent(req, res, file, options); });
    const base = await listen(gateway);
    return {
        file, target, base,
        async close() {
            gateway.closeAllConnections();
            upstream.closeAllConnections();
            await Promise.all([new Promise((resolve) => gateway.close(resolve)), new Promise((resolve) => upstream.close(resolve))]);
            await fs.rm(dir, { recursive: true });
        },
    };
}

test("gateway rotates credentials, forwards trusted identity headers, strips browser credentials, and streams SSE", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fixture = await setup((req, res) => {
        seen.push({ token: req.headers["x-canvas-agent-token"], cookie: req.headers.cookie, authorization: req.headers.authorization,
            workspace: req.headers["x-infinite-canvas-workspace"], user: req.headers["x-infinite-canvas-user"], url: req.url });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: hello\ndata: {}\n\n");
        res.end("event: ready\ndata: {}\n\n");
    });
    try {
        // Equal-length rewrites must be visible without waiting for the next millisecond.
        for (const token of ["first", "other", "third"]) {
            await fs.writeFile(fixture.file, JSON.stringify({ url: fixture.target, token }));
            const response = await fetch(`${fixture.base}/api/canvas-agent/events?token=browser&workspaceId=abc`, { headers: {
                cookie: "session=test-session", authorization: "Bearer test-credential", "x-canvas-agent-token": "forged",
                "x-infinite-canvas-workspace": "abc", "x-infinite-canvas-user": "user-abc",
            } });
            expect(response.status).toBe(200);
            expect(await response.text()).toContain("event: ready");
            expect(seen.at(-1)).toEqual({ token, cookie: undefined, authorization: undefined, workspace: "abc", user: "user-abc", url: "/events?workspaceId=abc" });
        }
    } finally { await fixture.close(); }
});

test("gateway reuses parsed config after stat and isolates cache entries by config path", async () => {
    const first = await setup((req, res) => { res.end(String(req.headers["x-canvas-agent-token"])); });
    const second = await setup((req, res) => { res.end(String(req.headers["x-canvas-agent-token"])); });
    const readFile = spyOn(fs, "readFile");
    const stat = spyOn(fs, "stat");
    try {
        await fs.writeFile(first.file, JSON.stringify({ url: first.target, token: "first" }));
        await fs.writeFile(second.file, JSON.stringify({ url: second.target, token: "second" }));
        for (let index = 0; index < 3; index++) {
            expect(await (await fetch(`${first.base}/api/canvas-agent/health`)).text()).toBe("first");
            expect(await (await fetch(`${second.base}/api/canvas-agent/health`)).text()).toBe("second");
        }
        expect(readFile.mock.calls.filter(([path]) => path === first.file)).toHaveLength(1);
        expect(readFile.mock.calls.filter(([path]) => path === second.file)).toHaveLength(1);
        expect(stat.mock.calls.filter(([path]) => path === first.file)).toHaveLength(3);
        expect(stat.mock.calls.filter(([path]) => path === second.file)).toHaveLength(3);
    } finally {
        readFile.mockRestore();
        stat.mockRestore();
        await Promise.all([first.close(), second.close()]);
    }
});

test("gateway rejects missing, malformed, and unsafe configs and recovers after replacement", async () => {
    const fixture = await setup((req, res) => { res.end(String(req.headers["x-canvas-agent-token"])); });
    try {
        expect((await fetch(`${fixture.base}/api/canvas-agent/health`)).status).toBe(503);
        for (const invalid of ["{", "{}", { url: "https://127.0.0.1:80", token: "secret" }, { url: "http://example.com", token: "secret" }, { url: fixture.target, token: "" }]) {
            await fs.writeFile(fixture.file, JSON.stringify({ url: fixture.target, token: "valid" }));
            expect(await (await fetch(`${fixture.base}/api/canvas-agent/health`)).text()).toBe("valid");
            await fs.writeFile(fixture.file, typeof invalid === "string" ? invalid : JSON.stringify(invalid));
            expect((await fetch(`${fixture.base}/api/canvas-agent/health`)).status).toBe(503);
        }
        await fs.writeFile(fixture.file, JSON.stringify({ url: fixture.target, token: "recovered" }));
        expect(await (await fetch(`${fixture.base}/api/canvas-agent/health`)).text()).toBe("recovered");
        await fs.rm(fixture.file);
        expect((await fetch(`${fixture.base}/api/canvas-agent/health`)).status).toBe(503);
    } finally { await fixture.close(); }
});

test("concurrent SSE streams remain open while ordinary requests complete independently", async () => {
    const finishStreams: Array<() => void> = [];
    const rpcAgent = new Agent({ keepAlive: true, maxSockets: 2 });
    const sseAgent = new Agent({ keepAlive: true, maxSockets: 8 });
    const fixture = await setup((req, res) => {
        const url = new URL(req.url!, "http://localhost");
        const id = url.searchParams.get("id");
        const user = req.headers["x-infinite-canvas-user"];
        if (url.pathname === "/events") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${id}:${user}\n\n`);
            finishStreams.push(() => res.end(`data: done-${id}\n\n`));
        } else {
            res.end(`${id}:${user}`);
        }
    }, { rpcAgent, sseAgent });
    try {
        await fs.writeFile(fixture.file, JSON.stringify({ url: fixture.target, token: "secret" }));
        const streams = await Promise.all(Array.from({ length: 4 }, (_, id) => fetch(`${fixture.base}/api/canvas-agent/events?id=${id}`, {
            headers: { "x-infinite-canvas-user": `user-${id}`, "x-infinite-canvas-workspace": `workspace-${id}` },
        })));
        let finished = 0;
        const bodies = streams.map(async (response) => { const body = await response.text(); finished++; return body; });
        const responses = await Promise.all(Array.from({ length: 12 }, async (_, id) => {
            const endpoint = id % 2 ? "/canvas/result" : "/agent/codex/interrupt";
            const response = await fetch(`${fixture.base}/api/canvas-agent${endpoint}?id=${id}`, { headers: { "x-infinite-canvas-user": `user-${id}` } });
            expect(response.status).toBe(200);
            return response.text();
        }));
        expect(responses).toEqual(Array.from({ length: 12 }, (_, id) => `${id}:user-${id}`));
        expect(finished).toBe(0);
        expect(finishStreams).toHaveLength(4);
        finishStreams.forEach((finish) => finish());
        expect(await Promise.all(bodies)).toEqual(Array.from({ length: 4 }, (_, id) => `data: ${id}:user-${id}\n\ndata: done-${id}\n\n`));
    } finally {
        rpcAgent.destroy();
        sseAgent.destroy();
        await fixture.close();
    }
});

test("gateway does not start an upstream request after the client disconnects during config stat", async () => {
    let upstreamRequests = 0;
    const fixture = await setup((_req, res) => { upstreamRequests++; res.end("unexpected"); });
    const originalStat = fs.stat;
    let releaseStat!: (value: Awaited<ReturnType<typeof fs.stat>>) => void;
    let statStarted!: () => void;
    const started = new Promise<void>((resolve) => { statStarted = resolve; });
    const delayedStat = new Promise<Awaited<ReturnType<typeof fs.stat>>>((resolve) => { releaseStat = resolve; });
    const stat = spyOn(fs, "stat").mockImplementation(async (...args) => {
        if (args[0] === fixture.file) {
            statStarted();
            return delayedStat as never;
        }
        return originalStat(...args);
    });
    const controller = new AbortController();
    try {
        await fs.writeFile(fixture.file, JSON.stringify({ url: fixture.target, token: "secret" }));
        const request = fetch(`${fixture.base}/api/canvas-agent/health`, { signal: controller.signal });
        await started;
        controller.abort();
        await expect(request).rejects.toHaveProperty("name", "AbortError");
        releaseStat(await originalStat(fixture.file, { bigint: true }) as never);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(upstreamRequests).toBe(0);
    } finally {
        stat.mockRestore();
        await fixture.close();
    }
});

test("gateway does not start an upstream request after the client disconnects during config read", async () => {
    let upstreamRequests = 0;
    const fixture = await setup((_req, res) => { upstreamRequests++; res.end("unexpected"); });
    const originalReadFile = fs.readFile;
    let releaseRead!: (value: string) => void;
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => { readStarted = resolve; });
    const delayedRead = new Promise<string>((resolve) => { releaseRead = resolve; });
    const readFile = spyOn(fs, "readFile").mockImplementation(async (...args) => {
        if (args[0] === fixture.file) {
            readStarted();
            return delayedRead as never;
        }
        return originalReadFile(...args);
    });
    const controller = new AbortController();
    try {
        await fs.writeFile(fixture.file, JSON.stringify({ url: fixture.target, token: "secret" }));
        const request = fetch(`${fixture.base}/api/canvas-agent/health`, { signal: controller.signal });
        await started;
        controller.abort();
        await expect(request).rejects.toHaveProperty("name", "AbortError");
        releaseRead(await originalReadFile(fixture.file, "utf8"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(upstreamRequests).toBe(0);
    } finally {
        readFile.mockRestore();
        await fixture.close();
    }
});
