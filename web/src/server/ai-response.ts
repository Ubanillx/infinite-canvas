import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ServerResponse } from "node:http";

export async function forwardAiResponse(upstream: Response, res: ServerResponse, observe?: (chunk: Uint8Array) => void) {
    // fetch decodes compressed bodies; the upstream byte count is no longer valid.
    res.removeHeader("content-length");
    res.removeHeader("content-encoding");
    if (!upstream.body) { res.end(); return; }
    // Bun 1.3.13's fromWeb bridge leaks errors from interrupted response bodies.
    const source = Readable.from(upstream.body as unknown as AsyncIterable<Uint8Array>, { objectMode: false });
    if (!observe) return pipeline(source, res);
    await pipeline(source, new Transform({ transform(chunk: Buffer, _encoding, callback) {
        try { observe(chunk); } catch { /* Statistics must not affect the provider response. */ }
        callback(null, chunk);
    } }), res);
}

export function failAiResponse(res: ServerResponse) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) { res.destroy(); return; }
    res.removeHeader("content-length");
    res.removeHeader("content-encoding");
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    // Upstream transport failures cannot prove the request was not billed; clients must not retry them.
    res.setHeader("X-Infinite-Canvas-Ai-Failure", "transport");
    res.end(JSON.stringify({ error: "AI provider connection failed or was interrupted" }));
}
