import { afterAll, beforeEach, expect, test } from "bun:test";
import axios from "axios";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
const { defaultConfig, useConfigStore } = await import("../src/stores/use-config-store");
const { createVideoGenerationTask, pollVideoGenerationTask } = await import("../src/services/api/video");
const { requestGeneration, requestEdit } = await import("../src/services/api/image");
const { requestAudioGeneration } = await import("../src/services/api/audio");
const { getPluginTemplates, runModelPlugin } = await import("../src/services/api/model-plugin");
const { dataUrlToFile } = await import("../src/lib/image-utils");

const originalPost = axios.post;
const originalGet = axios.get;
const originalRequest = axios.request;
const calls: Array<{ method: string; url: string; data?: any; options?: any }> = [];
let response: any;
beforeEach(() => {
    calls.length = 0;
    useConfigStore.setState({ config: { ...defaultConfig, proxyEnabled: true } });
    axios.post = (async (url: string, data: unknown, options: unknown) => { calls.push({ method: "post", url, data, options }); return { data: response }; }) as typeof axios.post;
    axios.get = (async (url: string, options: unknown) => { calls.push({ method: "get", url, options }); return { data: response }; }) as typeof axios.get;
});
afterAll(() => {
    axios.post = originalPost;
    axios.get = originalGet;
    axios.request = originalRequest;
    useConfigStore.setState({ config: defaultConfig });
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

const configured = (apiFormat: "openai" | "gemini" | "ark" | "custom", capability: "video" | "image" | "audio" = "video") => ({
    ...defaultConfig,
    model: "managed::model",
    videoModel: "managed::model",
    imageModel: "managed::model",
    audioModel: "managed::model",
    size: "2048x2048",
    channels: [{ id: "managed", name: "Managed", apiFormat, baseUrl: "https://provider.example", apiKey: "", hasApiKey: true, models: [{ name: "model", capability }] }],
});

test("a cancelled model script cannot enter the user-authored body", async () => {
    const controller = new AbortController();
    controller.abort();
    const script = "throw new Error('The model script body ran');";
    await expect(runModelPlugin({ capability: "image", script, config: configured("openai", "image"), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
});

test("Gemini create and polling use the authenticated channel instead of a local proxy", async () => {
    response = { name: "models/model/operations/task" };
    const task = await createVideoGenerationTask(configured("gemini"), "prompt");
    expect(task.provider).toBe("gemini");
    expect(calls[0].url).toBe("/api/ai/managed/models/model:predictLongRunning");
    expect(calls[0].options.headers["x-goog-api-key"]).toBeUndefined();
    response = { done: false };
    expect(await pollVideoGenerationTask(configured("gemini"), task)).toEqual({ status: "pending" });
    expect(calls[1].url).toBe("/api/ai/managed/models/model/operations/task");
});

test("Gemini download stays on the channel and never places a secret in a URL", async () => {
    axios.get = (async (url: string, options: unknown) => {
        calls.push({ method: "get", url, options });
        return { data: calls.length === 1 ? { done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: "https://provider.example/v1beta/files/result:download?alt=media" } }] } } } : new Blob(["video"], { type: "video/mp4" }) };
    }) as typeof axios.get;
    const result = await pollVideoGenerationTask(configured("gemini"), { id: "operations/task", provider: "gemini", model: "managed::model" });
    expect(result.status).toBe("completed");
    expect(calls[1].url).toBe("/api/ai/managed/files/result:download?alt=media");
});

test("OpenAI reference mode submits images and preserves ratio fields", async () => {
    response = { id: "task" };
    const image = { id: "ref", name: "ref.png", type: "image/png", dataUrl: "data:image/png;base64,aA==" };
    await createVideoGenerationTask({ ...configured("openai"), videoMode: "reference" }, "prompt", [image]);
    const body = calls[0].data as FormData;
    expect(calls[0].url).toBe("/api/ai/managed/videos");
    expect(body.get("mode")).toBe("reference");
    expect(body.getAll("image[]").length).toBe(1);
    expect(body.getAll("images").length).toBe(1);
    expect(body.get("ratio")).toBe("1:1");
});

test("custom and Ark video integrations remain available", async () => {
    for (const [format, provider, path] of [["custom", "custom", "/video/generations"], ["ark", "seedance", "/contents/generations/tasks"]] as const) {
        response = { id: "task" };
        const task = await createVideoGenerationTask(configured(format), "prompt");
        expect(task.provider).toBe(provider);
        expect(calls.at(-1)?.url).toBe(`/api/ai/managed${path}`);
    }
});

test("Gemini image resolution, Ark editing timeout and audio retain server-owned credentials", async () => {
    response = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "aA==" } }] } }] };
    await requestGeneration(configured("gemini", "image"), "prompt");
    expect(calls[0].data.generationConfig.imageConfig.imageSize).toBe("2K");
    expect(calls[0].options.timeout).toBe(600000);
    response = { data: [{ b64_json: "aA==" }] };
    await requestEdit(configured("ark", "image"), "prompt", []);
    expect(calls.at(-1)?.url).toBe("/api/ai/managed/images/generations");
    expect(calls.at(-1)?.data.size).toBe("2048x2048");
    expect(calls.at(-1)?.options.timeout).toBe(600000);
    response = new Blob(["audio"], { type: "audio/mpeg" });
    await requestAudioGeneration(configured("openai", "audio"), "prompt");
    expect(calls.at(-1)?.url).toBe("/api/ai/managed/audio/speech");
    expect(calls.at(-1)?.options.headers.Authorization).toBeUndefined();
});

test("image generation accepts temporary download links in common response shapes", async () => {
    const url = "https://downloads.example/result?signature=test&expires=123";
    for (const payload of [url, [url], { url }, { data: url }, { data: { url } }, { data: [{ url }] }, { images: [url] }, { results: [{ url }] }]) {
        response = payload;
        const images = await requestGeneration(configured("openai", "image"), "prompt");
        expect(images.map((image) => image.dataUrl)).toEqual([url]);
    }
});

test("image editing accepts URL results and keeps base64 support", async () => {
    response = { images: ["https://downloads.example/result?signature=test", { b64_json: "aA==" }] };
    for (const format of ["openai", "ark"] as const) {
        const images = await requestEdit(configured(format, "image"), "prompt", []);
        expect(images.map((image) => image.dataUrl)).toEqual([response.images[0], "data:image/png;base64,aA=="]);
    }
});

test("invalid image responses retry empty payloads, fail over across channels, and keep definitive rejections single-shot", async () => {
    const options = { retryDelaysMs: [0, 0] };
    for (const payload of [null, { data: {} }]) {
        calls.length = 0;
        response = payload;
        await expect(requestGeneration(configured("openai", "image"), "prompt", options)).rejects.toThrow(/接口.*(没有返回图片|未知格式)/);
        expect(calls).toHaveLength(3);
    }
    calls.length = 0;
    response = { error: { message: "provider failed" } };
    await expect(requestGeneration(configured("openai", "image"), "prompt", options)).rejects.toThrow("provider failed");
    expect(calls).toHaveLength(3);

    calls.length = 0;
    response = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "only text" }] } }] };
    await expect(requestGeneration(configured("gemini", "image"), "prompt", options)).rejects.toThrow();
    expect(calls).toHaveLength(3);

    for (const payload of [
        { promptFeedback: { blockReason: "SAFETY" } },
        { candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] },
        { candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }] },
        { candidates: [{ finishReason: "PROHIBITED_CONTENT", content: { parts: [] } }] },
    ]) {
        calls.length = 0;
        response = payload;
        await expect(requestGeneration(configured("gemini", "image"), "prompt", options)).rejects.toThrow();
        expect(calls).toHaveLength(1);
    }

    const dual = {
        ...configured("openai", "image"),
        model: "primary::model",
        imageModel: "primary::model",
        channels: [
            { id: "primary", name: "Primary", baseUrl: "https://primary.example", apiKey: "", hasApiKey: true, apiFormat: "openai" as const, models: [{ name: "model", capability: "image" as const }] },
            { id: "backup", name: "Backup", baseUrl: "https://backup.example", apiKey: "", hasApiKey: true, apiFormat: "openai" as const, models: [{ name: "model", capability: "image" as const }] },
        ],
    };
    calls.length = 0;
    axios.post = (async (url: string, data: unknown, opts: unknown) => {
        calls.push({ method: "post", url, data, options: opts });
        return calls.length === 1 ? { data: { data: [] } } : { data: { data: [{ b64_json: "aA==" }] } };
    }) as typeof axios.post;
    const recovered = await requestGeneration(dual, "prompt", options);
    expect(recovered.map((image) => image.dataUrl)).toEqual(["data:image/png;base64,aA=="]);
    expect(calls.map((call) => call.url)).toEqual(["/api/ai/primary/images/generations", "/api/ai/backup/images/generations"]);

    calls.length = 0;
    axios.post = (async (url: string, data: unknown, opts: unknown) => {
        calls.push({ method: "post", url, data, options: opts });
        throw Object.assign(new Error("bad request"), { isAxiosError: true, response: { status: 400, data: { error: { message: "bad request" } } } });
    }) as typeof axios.post;
    await expect(requestGeneration(dual, "prompt", options)).rejects.toThrow("bad request");
    expect(calls).toHaveLength(1);

    const file = dataUrlToFile({ id: "1", name: '【文本1】\n"a/b".png', type: "image/png", dataUrl: "data:image/png;base64,aA==" });
    expect(file.name).toBe("【文本1】 a b .png");
});

test("image provider failures retry on the same model in another channel", async () => {
    const dual = {
        ...configured("openai", "image"),
        model: "primary::model",
        imageModel: "primary::model",
        channels: [
            { id: "primary", name: "Primary", baseUrl: "https://primary.example", apiKey: "", hasApiKey: true, apiFormat: "openai" as const, models: [{ name: "model", capability: "image" as const }] },
            { id: "backup", name: "Backup", baseUrl: "https://backup.example", apiKey: "", hasApiKey: true, apiFormat: "openai" as const, models: [{ name: "model", capability: "image" as const }] },
        ],
    };
    axios.post = (async (url: string, data: unknown, options: unknown) => {
        calls.push({ method: "post", url, data, options });
        if (calls.length === 1) throw Object.assign(new Error("provider busy"), { isAxiosError: true, response: { status: 503, data: { error: { message: "provider busy" } } } });
        return { data: { data: [{ b64_json: "aA==" }] } };
    }) as typeof axios.post;
    const images = await requestGeneration(dual, "prompt", { retryDelaysMs: [0, 0] });
    expect(images.map((image) => image.dataUrl)).toEqual(["data:image/png;base64,aA=="]);
    expect(calls.map((call) => call.url)).toEqual(["/api/ai/primary/images/generations", "/api/ai/backup/images/generations"]);
});

test("network failures are not retried after an uncertain request", async () => {
    axios.post = (async (url: string, data: unknown, options: unknown) => {
        calls.push({ method: "post", url, data, options });
        throw new TypeError("network failed");
    }) as typeof axios.post;
    await expect(requestGeneration(configured("openai", "image"), "prompt")).rejects.toThrow("network failed");
    expect(calls).toHaveLength(1);
});

test("proxy transport failures are not retried", async () => {
    axios.post = (async (url: string, data: unknown, options: unknown) => {
        calls.push({ method: "post", url, data, options });
        throw Object.assign(new Error("AI provider connection failed or was interrupted"), {
            isAxiosError: true,
            response: { status: 502, headers: { "x-infinite-canvas-ai-failure": "transport" }, data: { error: "AI provider connection failed or was interrupted" } },
        });
    }) as typeof axios.post;
    await expect(requestGeneration(configured("openai", "image"), "prompt")).rejects.toThrow("AI provider connection failed");
    expect(calls).toHaveLength(1);
});

test("proxy configuration failures are not retried", async () => {
    axios.post = (async (url: string, data: unknown, options: unknown) => {
        calls.push({ method: "post", url, data, options });
        throw Object.assign(new Error("AI channel is not configured"), {
            isAxiosError: true,
            response: { status: 503, headers: { "x-infinite-canvas-ai-failure": "configuration" }, data: { error: "AI channel is not configured" } },
        });
    }) as typeof axios.post;
    await expect(requestGeneration(configured("openai", "image"), "prompt")).rejects.toThrow("AI channel is not configured");
    expect(calls).toHaveLength(1);
});

test("Gemini video script template downloads through its request helper", async () => {
    const template = getPluginTemplates().video.find((item) => item.script.includes("predictLongRunning"))!;
    axios.request = (async (request: any) => {
        calls.push({ method: request.method, url: request.url });
        if (request.method === "post") return { data: { name: "operations/task" } };
        if (request.url.includes("operations/")) return { data: { done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: "https://provider.example/v1beta/files/result:download?alt=media" } }] } } } };
        return { data: new Blob(["video"], { type: "video/mp4" }) };
    }) as typeof axios.request;
    const result = await runModelPlugin({ capability: "video", script: template.script, config: { ...configured("gemini"), apiFormat: "gemini", model: "model", channelId: "managed" }, params: { mode: "frames", ratio: "16:9" } });
    expect(result).toBeInstanceOf(Blob);
    expect(calls.at(-1)?.url).toBe("/api/ai/managed/files/result:download?alt=media");
});
