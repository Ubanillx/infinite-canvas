import { readFile, stat } from "node:fs/promises";
import { Agent, request, type IncomingMessage, type ServerResponse } from "node:http";

import { envPositiveInt } from "./env";

export const canvasAgentProxyPath = "/api/canvas-agent";

const configCache = new Map<string, { signature: string; target: URL; token: string }>();
const rpcAgent = new Agent({ keepAlive: true, maxSockets: envPositiveInt("CANVAS_AGENT_GATEWAY_MAX_SOCKETS", 256) });
const sseAgent = new Agent({ keepAlive: true, maxSockets: Infinity });

export type ForwardCanvasAgentOptions = { rpcAgent?: Agent; sseAgent?: Agent };

/** Refresh credentials when the Agent starts or rotates its token. */
export async function forwardCanvasAgent(req: IncomingMessage, res: ServerResponse, configFile: string, options: ForwardCanvasAgentOptions = {}) {
    let closed = res.destroyed || req.aborted;
    let upstream: ReturnType<typeof request> | undefined;
    let upstreamResponse: IncomingMessage | undefined;
    const onDisconnect = () => {
        if (res.writableEnded) return;
        closed = true;
        upstream?.destroy();
        upstreamResponse?.destroy();
    };
    const cleanupDisconnect = () => {
        res.off("close", onDisconnect);
        req.off("aborted", onDisconnect);
    };
    res.on("close", onDisconnect);
    req.on("aborted", onDisconnect);
    let target: URL;
    let token: string;
    try {
        const info = await stat(configFile, { bigint: true });
        const signature = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
        let cached = configCache.get(configFile);
        if (cached?.signature !== signature) {
            const config = JSON.parse(await readFile(configFile, "utf8"));
            const target = new URL(config.url);
            const token = config.token;
            if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !token) throw new Error("Invalid Agent config");
            cached = { signature, target, token };
            configCache.set(configFile, cached);
        }
        ({ target, token } = cached);
    } catch {
        cleanupDisconnect();
        configCache.delete(configFile);
        if (!closed && !res.destroyed && !res.headersSent) unavailable(res);
        return;
    }
    if (closed || res.destroyed || req.aborted) {
        cleanupDisconnect();
        return;
    }
    const url = new URL(req.url || "/", "http://localhost");
    url.searchParams.delete("token");
    const upstreamPath = url.pathname.slice(canvasAgentProxyPath.length) || "/";
    const isSse = (req.method || "GET").toUpperCase() === "GET" && upstreamPath === "/events";
    const agent = isSse ? (options.sseAgent || sseAgent) : (options.rpcAgent || rpcAgent);
    const headers = { ...req.headers, "x-canvas-agent-token": token, host: target.host };
    delete headers.cookie;
    delete headers.authorization;
    upstream = request(target, { agent, method: req.method, path: `${upstreamPath}${url.search}`, headers }, (response) => {
        upstreamResponse = response;
        if (closed || res.destroyed || req.aborted) {
            response.destroy();
            return;
        }
        res.writeHead(response.statusCode || 502, response.headers);
        response.on("error", () => res.destroy());
        response.pipe(res);
    });
    upstream.setTimeout(0);
    upstream.on("error", () => {
        cleanupDisconnect();
        if (!res.headersSent) unavailable(res);
        else res.destroy();
    });
    res.once("finish", cleanupDisconnect);
    req.pipe(upstream);
}

function unavailable(res: ServerResponse) {
    res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Canvas Agent 未启动，请运行 npm run dev 或 npm run dev:agent 后重新连接" }));
}
