import { describe, expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import { downloadOutput, pollVideo, providerFailureKind, ProviderRequestError, submitImage, submitVideo, type ProviderRequest, type ResolvedGenerationChannel } from "../src/server/generation-provider";
import { normalizeGenerationRequest, safeGenerationErrorLogFields } from "../src/server/generation-tasks";

const channel: ResolvedGenerationChannel = { id: "channel-1", baseUrl: "https://provider.example/v1", apiKey: "secret", apiFormat: "openai", model: "image-or-video" };
const imageJob = { kind: "image" as const, prompt: "test", settings: { count: 1 }, references: [] };
const videoJob = { kind: "video" as const, prompt: "test", settings: {}, references: [] };
const reply = (payload: unknown, contentType = "application/json") => ({ status: 200, headers: { "content-type": contentType }, bytes: Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)) });
const jpeg = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
const webp = Buffer.from("524946461000000057454250565038200400000000000000", "hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a03sAAAAASUVORK5CYII=", "base64");
// A single 16×16 black MPEG-4 frame in an MP4 container.
const mp4 = Buffer.from([
    "AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAGW1kYXQAAAGzABAHAAABthYFGCPbfgAAAvdtb292AAAAbG12aGQA",
    "AAAAAAAAAAAAAAAAAAPoAAAD6AABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAA",
    "AAAAAAAAAAAAAAAAAAAAAAAAAAACAAACRnRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAD6AAAAAAAAAAAAAAAAAAAAAAA",
    "AQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAA+gAAAAAAAEA",
    "AAAAAb5tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAABAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVv",
    "SGFuZGxlcgAAAAFpbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABKXN0",
    "YmwAAADFc3RzZAAAAAAAAAABAAAAtW1wNHYAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEAAAAAAAAAAAAA",
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAABPZXNkcwAAAAADgICAPgABAASAgIAwIBEAAAAAAw1AAAAAiAWAgIAeAAABsAEAAAG1",
    "iRMAAAEAAAABIADEjYgADQCEAhRjBoCAgAECAAAAEHBhc3AAAAABAAAAAQAAABhzdHRzAAAAAAAAAAEAAAABAABAAAAAABxzdHNjAAAA",
    "AAAAAAEAAAABAAAAAQAAAAEAAAAUc3RzegAAAAAAAAARAAAAAQAAABRzdGNvAAAAAAAAAAEAAAAsAAAAPXVkdGEAAAA1bWV0YQAAAAAA",
    "AAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdA==",
].join(""), "base64");

describe("server generation adapter", () => {
    const aixoras: ResolvedGenerationChannel = { ...channel, baseUrl: "https://api.aixoras.com", apiFormat: "openai-async" };

    test.each(["task_id", "id"])("Aixoras submits OpenAI JSON and polls using %s", async (idField) => {
        const calls: string[] = [];
        const request: ProviderRequest = async (url, init) => {
            calls.push(`${init.method} ${url.pathname}`);
            expect(init.headers.authorization).toBe("Bearer secret");
            if (init.method === "POST") {
                expect(JSON.parse(init.body!.toString())).toEqual({ model: channel.model, prompt: "system\n\n参考图片编号：图片1。请按这些编号理解提示词中的图片引用。\n\ntest", n: 1, size: "1024x1024", quality: "high", background: "transparent", response_format: "url", input_images: ["data:image/png;base64,c291cmNl"] });
                return { ...reply({ [idField]: "task /1", status: "queued", progress: "0%" }), status: 202 };
            }
            return reply({ status: "completed", progress: "100%", data: [{ url: "https://cdn.example/image.png", b64_json: "ignored" }, { b64_json: "aW1hZ2U=" }, {}] });
        };
        const outputs = await submitImage(aixoras, { ...imageJob, settings: { size: "1:1", quality: " HIGH ", background: "transparent", systemPrompt: "system" }, references: [{ kind: "image", mimeType: "image/png", bytes: Buffer.from("source") }] }, undefined, request);
        expect(calls).toEqual(["POST /v1/images/generations/async", "GET /v1/images/tasks/task%20%2F1"]);
        expect(outputs).toEqual([{ kind: "remote", url: "https://cdn.example/image.png" }, { kind: "inline", dataUrl: "data:image/png;base64,aW1hZ2U=" }]);
    });

    test.each([401, 403, 404, 400, 408, 429, 500])("Aixoras classifies submission HTTP %s without resubmitting", async (status) => {
        let calls = 0;
        const request: ProviderRequest = async () => { calls++; return { ...reply({ error: { message: "submission failed" } }), status }; };
        await expect(submitImage(aixoras, imageJob, undefined, request).catch(providerFailureKind)).resolves.toBe([401, 403, 404].includes(status) ? "retryable" : status === 400 ? "definitive" : "uncertain");
        expect(calls).toBe(1);
    });

    test.each([401, 403, 404, 400, 429, 500])("Aixoras classifies polling HTTP %s as uncertain", async (status) => {
        const request: ProviderRequest = async (_url, init) => init.method === "POST" ? reply({ task_id: "task-1" }) : { ...reply({ error: "poll failed" }), status };
        await expect(submitImage(aixoras, imageJob, undefined, request).catch(providerFailureKind)).resolves.toBe("uncertain");
    });

    test.each(["upstream failed", { message: "upstream failed" }, undefined])("Aixoras preserves definitive failed tasks (%#)", async (error) => {
        const request: ProviderRequest = async (_url, init) => reply(init.method === "POST" ? { id: "task-1" } : { status: "failed", error });
        await expect(submitImage(aixoras, imageJob, undefined, request).catch(providerFailureKind)).resolves.toBe("definitive");
    });

    test.each([{ status: "queued" }, "malformed", { error: "submission failed" }, { error: { message: "submission failed" } }])("Aixoras keeps missing or damaged receipts uncertain (%#)", async (receipt) => {
        await expect(submitImage(aixoras, imageJob, undefined, async () => reply(receipt)).catch(providerFailureKind)).resolves.toBe("uncertain");
    });

    test.each([{ status: "completed", data: [] }, { status: "completed", data: [{}] }, "malformed", { error: "poll failed" }])("Aixoras keeps unreadable polling results uncertain (%#)", async (state) => {
        const request: ProviderRequest = async (_url, init) => reply(init.method === "POST" ? { task_id: "task-1" } : state);
        await expect(submitImage(aixoras, imageJob, undefined, request).catch(providerFailureKind)).resolves.toBe("uncertain");
    });

    test("Aixoras polls pending tasks at the existing interval, defaults auto size and omits unsupported quality", async () => {
        let polls = 0;
        const request: ProviderRequest = async (_url, init) => {
            if (init.method === "POST") {
                const body = JSON.parse(init.body!.toString());
                expect(body).toEqual({ model: channel.model, prompt: "test", n: 1, size: "1024x1024", response_format: "url" });
                return reply({ task_id: "task-1" });
            }
            polls++;
            return reply(polls === 1 ? { status: "processing" } : { status: "completed", data: [{ url: "https://cdn.example/image.png" }] });
        };
        expect((await submitImage({ ...aixoras, baseUrl: "https://api.aixoras.com/v1" }, { ...imageJob, settings: { size: "auto", quality: "max" } }, undefined, request)).length).toBe(1);
        expect(polls).toBe(2);
    });

    test("Aixoras cancellation after acceptance interrupts polling and stays uncertain", async () => {
        const controller = new AbortController();
        const request: ProviderRequest = async (_url, init) => {
            if (init.method === "POST") return reply({ task_id: "task-1" });
            controller.abort();
            return reply({ status: "processing" });
        };
        await expect(submitImage(aixoras, imageJob, controller.signal, request).catch(providerFailureKind)).resolves.toBe("uncertain");
    });

    test.each(["POST", "GET"])("Aixoras transport failure during %s stays uncertain", async (method) => {
        let submissions = 0;
        const request: ProviderRequest = async (_url, init) => {
            if (init.method === "POST") submissions++;
            if (init.method === method) throw new Error("connection reset");
            return reply({ task_id: "task-1" });
        };
        await expect(submitImage(aixoras, imageJob, undefined, request).catch(providerFailureKind)).resolves.toBe("uncertain");
        expect(submissions).toBe(1);
    });

    test.each(["POST", "GET"])("Aixoras 180-second deadline interrupts %s and stays uncertain", async (method) => {
        const deadline = new AbortController();
        const timeoutSpy = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        let submissions = 0;
        const request: ProviderRequest = async (_url, init) => {
            if (init.method === "POST") submissions++;
            if (init.method !== method) return reply({ task_id: "task-1" });
            await new Promise<void>((_resolve, reject) => {
                init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
                deadline.abort(new DOMException("Timed out", "TimeoutError"));
            });
            throw new Error("unexpected completion");
        };
        try {
            const error = await submitImage(aixoras, imageJob, undefined, request).catch((error: unknown) => error);
            expect(providerFailureKind(error)).toBe("uncertain");
            expect((error as Error).message).toBe("Aixoras 图片生成超过 180 秒");
            expect(submissions).toBe(1);
            expect(timeoutSpy).toHaveBeenCalledWith(180_000);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    test.each([
        ["image/png", jpeg, "image/jpeg"],
        ["image/png", webp, "image/webp"],
        ["image/png", png, "image/png"],
        ["image/png", Buffer.from("base"), "image/png"],
        ["video/mp4", jpeg, "image/jpeg"],
        ["image/png", mp4, "video/mp4"],
        ["image/png", Buffer.from(" \r\n<!DOCTYPE html><html><body>Upstream error</body></html>"), "text/html"],
        ["image/png;charset=binary", jpeg, "image/jpeg"],
        ["application/octet-stream", jpeg, "image/jpeg"],
        ["", webp, "image/webp"],
    ] as const)("normalizes inline %s to the expected MIME type (%#)", async (declared, bytes, mimeType) => {
        const dataUrl = `data:${declared};base64,${bytes.toString("base64")}`;
        expect(await downloadOutput(channel, { kind: "inline", dataUrl })).toEqual({ bytes, mimeType });
    });

    test.each([
        [" Image/PNG ; charset=binary ", jpeg, "image/jpeg"],
        ["application/octet-stream", webp, "image/webp"],
        ["", jpeg, "image/jpeg"],
        ["", Buffer.from("video bytes"), "video/mp4"],
    ] as const)("normalizes provider download MIME %s (%#)", async (declared, bytes, mimeType) => {
        const request: ProviderRequest = async () => ({ status: 200, headers: { "content-type": declared }, bytes });
        expect(await downloadOutput(channel, { kind: "provider", path: "files/image:download?alt=media" }, undefined, request)).toEqual({ bytes, mimeType });
    });

    test("provider media downloads do not accept textual payloads declared as media", async () => {
        const body = Buffer.from("failed to instantiate the resolver: failed to set peer name: network is unreachable\n");
        const request: ProviderRequest = async () => ({ status: 200, headers: { "content-type": "image/jpeg" }, bytes: body });
        expect(await downloadOutput(channel, { kind: "provider", path: "files/image:download?alt=media" }, undefined, request)).toEqual({ bytes: body, mimeType: "text/plain" });
    });

    test("image submission returns replayable descriptor before media archive", async () => {
        let calls = 0;
        const request: ProviderRequest = async (_url, init) => { calls++; expect(init.method).toBe("POST"); return reply({ data: [{ b64_json: "aGVsbG8=" }] }); };
        const outputs = await submitImage(channel, imageJob, undefined, request);
        expect(calls).toBe(1);
        expect(outputs).toEqual([{ kind: "inline", dataUrl: "data:image/png;base64,aGVsbG8=" }]);
        expect(await downloadOutput({ ...channel, model: "image-or-video" }, outputs[0], undefined, request)).toEqual({ bytes: Buffer.from("hello"), mimeType: "image/png" });
        expect(calls).toBe(1);
    });

    test("video polling reuses upstream ID and downloads only after durable descriptor", async () => {
        const calls: string[] = [];
        const request: ProviderRequest = async (url, init) => {
            calls.push(`${init.method} ${url.pathname}`);
            if (init.method === "POST") return reply({ id: "up-1" });
            if (url.pathname.endsWith("/content")) return { status: 200, headers: { "content-type": "video/mp4" }, bytes: mp4 };
            return reply({ status: "completed" });
        };
        const task = await submitVideo(channel, videoJob, undefined, request);
        expect(task).toEqual({ id: "up-1", provider: "openai", model: "image-or-video", channelId: "channel-1" });
        const state = await pollVideo(channel, task, undefined, request);
        expect(state).toEqual({ status: "completed", output: { kind: "provider", path: "videos/up-1/content" } });
        if (state.status !== "completed") throw new Error("expected completion");
        expect(await downloadOutput(channel, state.output, undefined, request)).toEqual({ bytes: mp4, mimeType: "video/mp4" });
        expect(calls).toEqual(["POST /v1/videos", "GET /v1/videos/up-1", "GET /v1/videos/up-1/content"]);
    });

    test("missing video ID is uncertain and never resubmitted", async () => {
        let submits = 0;
        const request: ProviderRequest = async () => { submits++; return reply({ status: "queued" }); };
        expect(submitVideo(channel, videoJob, undefined, request)).rejects.toThrow("请勿自动重试");
        expect(submits).toBe(1);
    });

    test("custom scripts and cross-channel polling are rejected", async () => {
        const request: ProviderRequest = async () => { throw new Error("unexpected request"); };
        expect(submitImage({ ...channel, script: "return 1" }, imageJob, undefined, request)).rejects.toThrow("脚本模型");
        expect(pollVideo(channel, { id: "up-1", provider: "openai", model: channel.model, channelId: "another" }, undefined, request)).rejects.toThrow("不匹配");
    });

    test("Ark image edit sends references in JSON and Gemini image returns inline data", async () => {
        const reference = { kind: "image" as const, mimeType: "image/png", bytes: Buffer.from("source") };
        const ark = { ...channel, apiFormat: "ark" as const, baseUrl: "https://provider.example/api/v3" };
        const arkRequest: ProviderRequest = async (url, init) => {
            expect(url.pathname).toBe("/api/v3/images/generations");
            const body = JSON.parse(init.body!.toString());
            expect(body.image).toEqual(["data:image/png;base64,c291cmNl"]);
            expect(body.n).toBe(1);
            return reply({ data: [{ b64_json: "aW1hZ2U=" }] });
        };
        expect((await submitImage(ark, { ...imageJob, references: [reference] }, undefined, arkRequest)).length).toBe(1);
        const gemini = { ...channel, apiFormat: "gemini" as const, baseUrl: "https://provider.example/v1beta" };
        const geminiRequest: ProviderRequest = async (url) => {
            expect(url.pathname).toBe("/v1beta/models/image-or-video:generateContent");
            return reply({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "aW1hZ2U=" } }] } }] });
        };
        expect(await submitImage(gemini, imageJob, undefined, geminiRequest)).toEqual([{ kind: "inline", dataUrl: "data:image/jpeg;base64,aW1hZ2U=" }]);
    });

    test("Gemini strips MIME parameters before downloading the detected image format", async () => {
        const gemini = { ...channel, apiFormat: "gemini" as const, baseUrl: "https://provider.example/v1beta" };
        const data = jpeg.toString("base64");
        const request: ProviderRequest = async () => reply({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png; charset=binary", data } }] } }] });
        const outputs = await submitImage(gemini, imageJob, undefined, request);
        expect(outputs).toEqual([{ kind: "inline", dataUrl: `data:image/png;base64,${data}` }]);
        expect(await downloadOutput(gemini, outputs[0], undefined, request)).toEqual({ bytes: jpeg, mimeType: "image/jpeg" });
    });

    test("Gemini operation returns replayable provider path and terminal errors remain failed", async () => {
        const gemini = { ...channel, apiFormat: "gemini" as const, baseUrl: "https://provider.example/v1beta" };
        const task = { id: "operations/op-1", provider: "gemini" as const, model: gemini.model, channelId: gemini.id };
        const request: ProviderRequest = async (url) => {
            expect(url.pathname).toBe("/v1beta/operations/op-1");
            return reply({ done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: "https://provider.example/v1beta/files/f-1:download?alt=media" } }] } } });
        };
        expect(await pollVideo(gemini, task, undefined, request)).toEqual({ status: "completed", output: { kind: "provider", path: "files/f-1:download?alt=media" } });
        const failed: ProviderRequest = async () => reply({ status: "failed", error: { message: "upstream failed" } });
        expect(await pollVideo(channel, { id: "up-1", provider: "openai", model: channel.model, channelId: channel.id }, undefined, failed)).toEqual({ status: "failed", error: "upstream failed" });
    });

    test("Ark plan endpoint is preserved and reference labels match existing Seedance payload", async () => {
        const plan = { ...channel, apiFormat: "ark" as const, baseUrl: "https://provider.example/api/plan/v3" };
        const reference = { kind: "image" as const, mimeType: "image/png", bytes: Buffer.from("image") };
        const request: ProviderRequest = async (url, init) => {
            expect(url.pathname).toBe("/api/plan/v3/contents/generations/tasks");
            const body = JSON.parse(init.body!.toString());
            expect(body.content[0].text).toBe("参考素材编号：图片1。请按这些编号理解提示词中的素材引用。\n\ntest");
            expect(body.content[1].image_url.url).toBe("data:image/png;base64,aW1hZ2U=");
            return reply({ id: "ark-1" });
        };
        expect((await submitVideo(plan, { ...videoJob, references: [reference] }, undefined, request)).id).toBe("ark-1");
    });

    test("custom Seedance keeps custom endpoint and its duration normalization", async () => {
        const custom = { ...channel, apiFormat: "custom" as const, model: "seedance-v1" };
        const request: ProviderRequest = async (url, init) => {
            expect(url.pathname).toBe("/v1/video/generations");
            const body = JSON.parse(init.body!.toString());
            expect(body.duration).toBe(-1);
            expect(body.resolution).toBe("1080p");
            return reply({ data: { task_id: "custom-1" } });
        };
        expect(await submitVideo(custom, { ...videoJob, settings: { seconds: "-1", resolution: "1080" } }, undefined, request)).toEqual({ id: "custom-1", provider: "custom", model: "seedance-v1", channelId: "channel-1" });
    });

    test("image ratio, quality and Gemini imageConfig follow workbench request", async () => {
        const request: ProviderRequest = async (_url, init) => {
            const body = JSON.parse(init.body!.toString());
            expect(body.size).toBe("1024x1536");
            expect(body.quality).toBe("high");
            expect(body.prompt).toBe("system\n\ntest");
            return reply({ data: [{ b64_json: "aW1hZ2U=" }] });
        };
        await submitImage(channel, { ...imageJob, settings: { count: 1, size: "2:3", quality: " HIGH ", systemPrompt: "system" } }, undefined, request);
        const gemini = { ...channel, apiFormat: "gemini" as const };
        const geminiRequest: ProviderRequest = async (_url, init) => {
            const body = JSON.parse(init.body!.toString());
            expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: "2:3", imageSize: "1K" });
            expect(body.systemInstruction.parts[0].text).toBe("system");
            return reply({ candidates: [{ content: { parts: [{ inlineData: { data: "aW1hZ2U=" } }] } }] });
        };
        await submitImage(gemini, { ...imageJob, settings: { count: 1, size: "1024x1536", systemPrompt: "system" } }, undefined, geminiRequest);
    });

    test("OpenAI sync requests default auto size to 1024x1024", async () => {
        const request: ProviderRequest = async (_url, init) => {
            const body = JSON.parse(init.body!.toString());
            expect(body.size).toBe("1024x1024");
            expect(body).not.toHaveProperty("quality");
            return reply({ data: [{ b64_json: "aW1hZ2U=" }] });
        };
        await submitImage(channel, { ...imageJob, settings: { count: 1, size: "auto", quality: "auto" } }, undefined, request);
    });

    test("OpenAI reference mode duplicates images field and frames keep first and last", async () => {
        const reference = { kind: "image" as const, mimeType: "image/png", bytes: Buffer.from("image") };
        const request: ProviderRequest = async (_url, init) => {
            const form = await new Response(init.body, { headers: { "content-type": init.headers["content-type"] } }).formData();
            expect(form.getAll("image[]").length).toBe(2);
            expect(form.getAll("images").length).toBe(2);
            expect(form.get("first_frame")).toBeNull();
            return reply({ id: "video-1" });
        };
        await submitVideo(channel, { ...videoJob, references: [reference, reference], settings: { mode: "reference" } }, undefined, request);
        const frames: ProviderRequest = async (_url, init) => {
            const form = await new Response(init.body, { headers: { "content-type": init.headers["content-type"] } }).formData();
            expect(form.getAll("images").length).toBe(2);
            expect(form.get("first_frame")).toBeTruthy();
            expect(form.get("last_frame")).toBeTruthy();
            return reply({ id: "video-2" });
        };
        await submitVideo(channel, { ...videoJob, references: [reference, reference] }, undefined, frames);
    });

    test("multipart image edits sanitize multiline and header-breaking reference filenames", async () => {
        const reference = { kind: "image" as const, mimeType: "image/jpeg", bytes: jpeg, name: '【文本1】\n图片1\r\n\n"a/b\\c".png' };
        let rawMultipart = "";
        const request: ProviderRequest = async (_url, init) => {
            rawMultipart = init.body!.toString("utf8");
            const form = await new Response(init.body, { headers: { "content-type": init.headers["content-type"] } }).formData();
            expect(form.get("model")).toBe(channel.model);
            const uploaded = form.get("image") as File;
            expect(uploaded).toBeTruthy();
            expect(uploaded.name).toBe("【文本1】 图片1 a b c .png");
            return reply({ data: [{ b64_json: "aW1hZ2U=" }] });
        };
        await submitImage(channel, { ...imageJob, references: [reference] }, undefined, request);
        const disposition = rawMultipart.split("\r\n").find((line) => line.startsWith("Content-Disposition:") && line.includes('name="image"'));
        expect(disposition).toBe('Content-Disposition: form-data; name="image"; filename="【文本1】 图片1 a b c .png"');
    });

    test("empty image 200 responses are retryable while blockReason, safety finishReason and HTTP 400 stay definitive", async () => {
        const gemini = { ...channel, apiFormat: "gemini" as const };
        await expect(
            submitImage(channel, imageJob, undefined, async () => reply({ data: [] })).catch((error) => providerFailureKind(error)),
        ).resolves.toBe("retryable");
        await expect(
            submitImage(channel, imageJob, undefined, async () => reply({ data: [{}] })).catch((error) => providerFailureKind(error)),
        ).resolves.toBe("retryable");
        await expect(
            submitImage(gemini, imageJob, undefined, async () => reply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "only text" }] } }] })).catch((error) => providerFailureKind(error)),
        ).resolves.toBe("retryable");
        await expect(
            submitImage(gemini, imageJob, undefined, async () => reply({ promptFeedback: { blockReason: "SAFETY" } })).catch((error) => providerFailureKind(error)),
        ).resolves.toBe("definitive");
        for (const finishReason of ["SAFETY", "IMAGE_SAFETY", "PROHIBITED_CONTENT"]) {
            await expect(
                submitImage(gemini, imageJob, undefined, async () => reply({ candidates: [{ finishReason, content: { parts: [] } }] })).catch((error) => providerFailureKind(error)),
            ).resolves.toBe("definitive");
        }
        await expect(
            submitImage(channel, imageJob, undefined, async () => ({ status: 400, headers: { "content-type": "application/json" }, bytes: Buffer.from('{"error":{"message":"bad request"}}') })).catch((error) => providerFailureKind(error)),
        ).resolves.toBe("definitive");
    });

    test("mixed OpenAI image payloads preserve valid outputs without retrying", async () => {
        const outputs = await submitImage(channel, imageJob, undefined, async () => reply({ data: [{ b64_json: "aW1hZ2U=" }, {}, { url: "http://insecure.example/a.png" }] }));
        expect(outputs).toEqual([{ kind: "inline", dataUrl: "data:image/png;base64,aW1hZ2U=" }]);
    });

    test("reference name normalization and safe generation error log fields omit sensitive upstream text", () => {
        const normalized = normalizeGenerationRequest({
            requestId: "req-1",
            kind: "image",
            prompt: "edit",
            model: "channel-1::model",
            settings: { count: 1 },
            references: [{ kind: "image", storageKey: "image:ref_1", name: '【文本1】\n"a/b".png' }],
        });
        expect(normalized.references[0]?.name).toBe("【文本1】 a b .png");
        const leaked = new ProviderRequestError("Bearer sk-secret-123 prompt=topsecret data:image/png;base64,AAAA", 502, "retryable", "http_error");
        const fields = safeGenerationErrorLogFields(leaked);
        expect(fields).toEqual({ errorName: "ProviderRequestError", status: 502, reason: "http_error", failureKind: "retryable" });
        expect(JSON.stringify(fields)).not.toContain("sk-secret-123");
        expect(JSON.stringify(fields)).not.toContain("topsecret");
        expect(JSON.stringify(fields)).not.toContain("data:image/png");
    });
});
