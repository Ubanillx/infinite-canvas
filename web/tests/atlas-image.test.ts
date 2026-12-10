import { expect, test } from "bun:test";
import { ATLAS_BARE_MODELS, ATLAS_IMAGE_ENDPOINTS, ATLAS_IMAGE_PARAMS } from "../src/lib/atlas-image-models";
import { atlasAspect, atlasImageRequest, atlasInputError, atlasModelLabel, atlasModelName, atlasModelType, atlasNamedSize, atlasPngHasAlpha, atlasResolution, atlasSize, atlasTransparentError } from "../src/lib/atlas-image";
import { imageSizePresets } from "../src/lib/media-size";
import { providerFailureKind, submitImage, type GenerationRequest, type ProviderRequest, type ResolvedGenerationChannel } from "../src/server/generation-provider";

test.each([
    ["bytedance/seedream-v5.0-pro", 0, "bytedance/seedream-v5.0-pro/text-to-image"],
    ["bytedance/seedream-v5.0-pro", 1, "bytedance/seedream-v5.0-pro/edit"],
    ["google/nano-banana-2", 2, "google/nano-banana-2/edit"],
    ["microsoft/mai-image-2.6", 0, "microsoft/mai-image-2.6/text-to-image"],
    ["microsoft/mai-image-2.6", 1, "microsoft/mai-image-2.6/edit"],
    ["qwen-image-3.0", 1, "qwen-image-3.0/edit"],
    // 裸名文生图家族：0 张保持裸名，带图改走 /edit。
    ["bytedance/seedream-v4.5", 0, "bytedance/seedream-v4.5"],
    ["bytedance/seedream-v4.5", 1, "bytedance/seedream-v4.5/edit"],
    // 目录里只有裸名的模型：任何参考图数量都不改写。
    ["black-forest-labs/flux-kontext-dev", 1, "black-forest-labs/flux-kontext-dev"],
    ["z-image/turbo", 0, "z-image/turbo"],
    // 显式完整端点优先，绝不改写。
    ["google/nano-banana-2/reference-to-image", 0, "google/nano-banana-2/reference-to-image"],
    ["google/nano-banana-pro/edit-ultra", 0, "google/nano-banana-pro/edit-ultra"],
    ["bytedance/seedream-v5.0-pro/text-to-image-developer", 1, "bytedance/seedream-v5.0-pro/text-to-image-developer"],
    ["minimax/h3-image-developer/edit-lora", 0, "minimax/h3-image-developer/edit-lora"],
    // 专用工具端点带参考图也不能被改写成 /edit。
    ["atlascloud/image-upscaler", 1, "atlascloud/image-upscaler"],
    ["meshy-v7/text-to-3d", 1, "meshy-v7/text-to-3d"],
    ["bytedance/seedream-v5.0-pro/layer-decomposition", 1, "bytedance/seedream-v5.0-pro/layer-decomposition"],
    // 目录外家族：带图时不拼不存在的编辑端点，原样交给 Atlas 报错。
    ["vendor/unknown-model", 0, "vendor/unknown-model/text-to-image"],
    ["vendor/unknown-model", 1, "vendor/unknown-model"],
    // alibaba/wan 系列的编辑端点叫 /image-edit，而不是 /edit。
    ["alibaba/wan-2.5", 1, "alibaba/wan-2.5/image-edit"],
    ["alibaba/wan-2.7-pro", 1, "alibaba/wan-2.7-pro/image-edit"],
    // kling 的文生图端点自身接受参考图，没有编辑端点时带图走文生图端点。
    ["kwaivgi/kling-image-v4.0", 1, "kwaivgi/kling-image-v4.0/text-to-image"],
    // 没有任何编辑端点的家族带图：原样返回，由输入校验在提交前拦住。
    ["ideogram/v4/turbo", 1, "ideogram/v4/turbo"],
] as const)("routes Atlas model %s with %i reference images", (model, count, expected) => {
    expect(atlasModelName(model, count)).toBe(expected);
});

test("routes every family in the catalog to an existing model id", () => {
    // 裸名家族自身就是合法的文生图目标。
    const ids = new Set([...ATLAS_IMAGE_ENDPOINTS["text-to-image"], ...ATLAS_IMAGE_ENDPOINTS.edit, ...ATLAS_BARE_MODELS]);
    const standard = new Set([...ATLAS_IMAGE_ENDPOINTS["text-to-image"], ...ATLAS_IMAGE_ENDPOINTS.edit]);
    for (const id of standard) {
        const family = id.replace(/\/[^/]*$/, "");
        expect(ids.has(atlasModelName(family, 0))).toBe(true);
        if (standard.has(`${family}/edit`)) expect(standard.has(atlasModelName(family, 1))).toBe(true);
    }
});

test.each([
    ["bytedance/seedream-v5.0-pro/text-to-image", "bytedance/seedream-v5.0-pro"],
    ["google/nano-banana-2/edit", "google/nano-banana-2"],
    ["openai/gpt-image-2.6-flare", "openai/gpt-image-2.6-flare"],
    ["qwen-image-3.0-pro/text-to-image", "qwen-image-3.0-pro"],
    ["bytedance/seedream-v4.5/edit-sequential", "bytedance/seedream-v4.5"],
    ["google/nano-banana-2/reference-to-image", "google/nano-banana-2"],
    ["bytedance/seedream-v4.5/sequential", "bytedance/seedream-v4.5"],
    ["qwen-image/layer-decomposition", "qwen-image"],
    ["google/nano-banana-2-lite/text-to-image-developer", "google/nano-banana-2-lite"],
    ["google/nano-banana-pro/text-to-image-ultra", "google/nano-banana-pro"],
    ["google/nano-banana-pro/edit-ultra", "google/nano-banana-pro"],
    // text-to-3d / image-to-3d 是这类工具的身份，不是可剥的能力后缀。
    ["meshy-v7/text-to-3d", "meshy-v7/text-to-3d"],
    ["tripo-h3.1/image-to-3d", "tripo-h3.1/image-to-3d"],
    // -developer / -ultra 是独立型号，不是能力后缀。
    ["minimax/h3-image-developer/text-to-image", "minimax/h3-image-developer"],
])("labels Atlas model %s", (model, expected) => {
    expect(atlasModelLabel(model)).toBe(expected);
});

test.each([
    ["vendor/model/text-to-image", "text-to-image"],
    ["vendor/model/edit", "edit"],
    ["vendor/model/edit-developer", "edit"],
    ["vendor/model/reference-to-image", "reference-to-image"],
    ["vendor/model/edit-sequential", ""],
    ["vendor/model", ""],
])("identifies the Atlas capability of %s", (model, expected) => {
    expect(atlasModelType(model)).toBe(expected);
});

test.each([
    ["bytedance/seedream-v5.0-pro/text-to-image", "1024x1024", "1024*1024"],
    ["bytedance/seedream-v5.0-pro/text-to-image", "1536x1536", "1536*1536"],
    ["bytedance/seedream-v5.0-pro/text-to-image", "1920x1080", "2048*1152"],
    // v4.5 的枚举与 pro 不同，没有 1024 档：必须落到它自己的枚举里。
    ["bytedance/seedream-v4.5", "1024x1024", "2048*2048"],
    ["openai/gpt-image-2.6-flare/text-to-image", "1920x1080", "2048x1152"],
    ["tencent/vega-image-1.0-pro/text-to-image", "1024x1024", "1K"],
    ["tencent/vega-image-1.0-pro/text-to-image", "3840x2160", "4K"],
    // 范围型尺寸：目标已满足约束时原样使用（仅做步长对齐），否则在可行域里取最接近的。
    ["bytedance/seedream-v4", "3840x2160", "3840*2160"],
    // 短边 896 低于下限 1024：放大到最接近原比例的可行尺寸（1064/1368 与 896/1152 同比例）。
    ["bytedance/seedream-v4", "896x1152", "1064*1368"],
    ["bytedance/seedream-v4", "6000x3000", "4096*2048"],
    ["z-image/turbo", "3840x2160", "2048*1152"],
    // 对齐步长为 32 的模型：只把不整除的一边对齐，另一边保持不变。
    ["minimax/h3-image-developer/edit", "3840x2160", "3840*2176"],
    ["minimax/h3-image-developer/edit", "896x1152", "896*1152"],
    // 低于总面积下限：做最小幅度的放大。
    ["minimax/h3-image-developer/edit", "512x512", "832*832"],
    // 每边上限 1360 且总像素不超过 1,049,088：等比缩放无解，必须在可行域里改比例。
    ["microsoft/mai-image-2.5/text-to-image", "3840x2160", "1360*768"],
    // 总像素上限 2,359,296：超出时缩到刚好不超。
    ["microsoft/mai-image-2.6/text-to-image", "2048x2048", "1536*1536"],
    // 范围只写在 schema 说明文字里的模型。
    ["qwen-image-3.0/text-to-image", "1920x1080", "1920*1080"],
    ["qwen-image-3.0/edit", "1920x1080", "1408*792"],
    // 只有 default / auto 的枚举无法表达具体尺寸，不发。
    ["microsoft/mai-image-2.6/edit", "1024x1024", undefined],
])("maps size %s for %s", (model, target, expected) => {
    expect(atlasSize(target, ATLAS_IMAGE_PARAMS[model])).toBe(expected);
});

test("never lets the auto option swallow the requested aspect ratio", () => {
    // 19 个模型的比例枚举含 auto；auto 表示不指定比例，不能参与比例比较。
    expect(atlasAspect("2048x1152", ATLAS_IMAGE_PARAMS["kwaivgi/kling-image-v4.0/text-to-image"])).toBe("16:9");
    expect(atlasAspect("1152x2048", ATLAS_IMAGE_PARAMS["black-forest-labs/flux-3/text-to-image"])).toBe("9:16");
    expect(atlasNamedSize("1080x1920", ATLAS_IMAGE_PARAMS["ideogram/v4/turbo/text-to-image"])).toBe("portrait_9_16");
});

test("maps every workbench preset to the resolution level of the same name", () => {
    const levels = ["google/nano-banana-2/text-to-image", "black-forest-labs/flux-3/text-to-image", "xai/grok-imagine-image-2.0/text-to-image", "tencent/vega-image-1.0-pro/text-to-image"];
    for (const [level, ratios] of Object.entries(imageSizePresets)) for (const size of Object.values(ratios)) for (const model of levels) {
        const params = ATLAS_IMAGE_PARAMS[model];
        // 模型没有该档位时取不超过目标的最高档（如 grok 只有 1k / 2k）；有该档位时必须精确命中，
        // 因为宽幅画面的总像素偏小，按像素划分会被错误降档。
        const supported = (params.resolution ?? params.sizes ?? []).map((option) => option.toLowerCase());
        const got = (atlasResolution(size, params) ?? atlasSize(size, params))?.toLowerCase();
        if (supported.includes(level)) expect(got).toBe(level);
        else expect(got).toBe(supported.filter((option) => Number.parseFloat(option) <= Number.parseFloat(level)).pop());
    }
});

test("maps aspect ratio and named sizes into each model's own enum", () => {
    expect(atlasAspect("1920x1080", ATLAS_IMAGE_PARAMS["google/nano-banana-2/text-to-image"])).toBe("16:9");
    expect(atlasAspect("1080x1920", ATLAS_IMAGE_PARAMS["xai/grok-imagine-image-2.0/text-to-image"])).toBe("9:16");
    expect(atlasAspect("1080x2400", ATLAS_IMAGE_PARAMS["xai/grok-imagine-image-2.0/text-to-image"])).toBe("9:20");
    expect(atlasNamedSize("1080x1920", ATLAS_IMAGE_PARAMS["ideogram/v4/turbo/text-to-image"])).toBe("portrait_9_16");
    expect(atlasNamedSize("1024x1024", ATLAS_IMAGE_PARAMS["ideogram/v4/turbo/text-to-image"])).toBe("square_hd");
});

test.each([
    // 每家的参考图字段名与上限不同，必须按 schema 发送。
    ["google/nano-banana-2/edit", ["a", "b"], { images: ["a", "b"] }],
    ["qwen-image-3.0/edit", ["a", "b"], { reference_image_urls: ["a", "b"] }],
    ["xai/grok-imagine-image-2.0/edit", ["a", "b"], { image_urls: ["a", "b"] }],
    ["minimax/h3-image/edit", ["a", "b"], { reference_images: ["a", "b"] }],
    ["openai/gpt-image-2.6-flare/edit", ["a", "b"], { images: ["a", "b"] }],
    // luma 只接受单数 image：多张参考图只发第一张。
    ["luma/uni-1/edit", ["a", "b"], { image: "a" }],
    // vega：image 是必填主图，其余进 images 附加图。
    ["tencent/vega-image-1.0-pro/edit", ["a", "b", "c"], { image: "a", images: ["b", "c"] }],
    ["tencent/vega-image-1.0-pro/edit", ["a"], { image: "a" }],
    // flux-kontext 是裸名工具端点，参考图走单数 image。
    ["black-forest-labs/flux-kontext-dev", ["a"], { image: "a" }],
])("sends reference images in the field %s declares", (model, images, expected) => {
    const { model: _model, prompt: _prompt, ...rest } = atlasImageRequest(model, "A chair", images, undefined, undefined, undefined);
    const referenceKeys = Object.keys(expected);
    expect(Object.fromEntries(Object.entries(rest).filter(([key]) => referenceKeys.includes(key)))).toEqual(expected);
});

test.each([
    // 没有任何编辑端点的家族带图：必须在提交前拦住，不能让用户为必然失败的请求付费。
    ["ideogram/v4/turbo", 1, "该 AtlasCloud 模型没有可用的图生图端点"],
    ["krea-2-turbo", 1, "该 AtlasCloud 模型没有可用的图生图端点"],
    // 文生图端点自己声明了参考图字段时，带图是允许的。
    ["kwaivgi/kling-image-v4.0/text-to-image", 1, undefined],
    ["google/nano-banana-2/edit", 15, "该 AtlasCloud 模型最多支持 14 张参考图"],
    ["qwen-image-3.0/edit", 4, "该 AtlasCloud 模型最多支持 3 张参考图"],
    ["luma/uni-1/edit", 2, undefined],
    ["bytedance/seedream-v5.0-pro/text-to-image", 1, "该 AtlasCloud 文生图模型不接受参考图"],
    ["bytedance/seedream-v5.0-pro/edit", 0, "该 AtlasCloud 图生图模型需要参考图"],
    ["alibaba/wan-2.5/text-to-image", 1, "该 AtlasCloud 文生图模型不接受参考图"],
    ["bytedance/seedream-v5.0-pro/text-to-image", 0, undefined],
])("validates %s with %i reference images", (model, count, expected) => {
    expect(atlasInputError(model, ATLAS_IMAGE_PARAMS[model], count)).toBe(expected);
});

const pngWith = (colorType: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 4, 0, 0, 0, 4, 0, 8, colorType, 0, 0, 0]);
const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

test("detects whether a PNG carries an alpha channel", () => {
    expect(atlasPngHasAlpha(pngWith(6))).toBe(true);
    expect(atlasPngHasAlpha(pngWith(4))).toBe(true);
    expect(atlasPngHasAlpha(pngWith(2))).toBe(false);
    expect(atlasPngHasAlpha(jpegBytes)).toBe(false);
});

test("rejects transparent requests the schema does not allow", () => {
    const pro = ATLAS_IMAGE_PARAMS["bytedance/seedream-v5.0-pro/edit"];
    // 官方说明：透明模式只在恰好一张输入图、且该输入本身是带 alpha 的 PNG 时接受。
    expect(atlasTransparentError(pro, [pngWith(6)])).toBeUndefined();
    expect(atlasTransparentError(pro, [pngWith(2)])).toBe("该 AtlasCloud 模型的透明背景要求参考图是带透明通道的 PNG");
    expect(atlasTransparentError(pro, [jpegBytes])).toBe("该 AtlasCloud 模型的透明背景要求参考图是带透明通道的 PNG");
    expect(atlasTransparentError(pro, [pngWith(6), pngWith(6)])).toBe("该 AtlasCloud 模型的透明背景只在恰好一张参考图时可用");
    // v5.5 明确不要求输入带 alpha 且支持 1–10 张；gpt-image 只约束输出格式。
    expect(atlasTransparentError(ATLAS_IMAGE_PARAMS["bytedance/seedream-v5.5/edit"], [pngWith(2), pngWith(2)])).toBeUndefined();
    expect(atlasTransparentError(ATLAS_IMAGE_PARAMS["openai/gpt-image-2.6-flare/edit"], [pngWith(2)])).toBeUndefined();
});

test.each([
    ["hi3d/v3.0-master/image-to-3d", 1, "该 AtlasCloud 模型输出 3D 文件，图片工作台暂不支持"],
    ["meta/sam-3/video-segmentation-rle", 0, "该 AtlasCloud 模型需要视频参考，图片工作台暂不支持"],
    ["atlascloud/studio/image-clone", 1, "该 AtlasCloud 模型需要多张语义不同的图片，图片工作台暂不支持"],
    // 出图片的模型不得被误伤。
    ["google/nano-banana-2/edit", 1, undefined],
    ["tencent/vega-image-1.0-pro/edit", 1, undefined],
    ["openai/gpt-image-2.6-flare/text-to-image", 0, undefined],
])("marks %s as usable or not for the image workbench", (model, count, expected) => {
    expect(atlasInputError(model, ATLAS_IMAGE_PARAMS[model], count)).toBe(expected);
});

test("sends transparent background only where the schema allows it", () => {
    const seedream = "bytedance/seedream-v5.0-pro/edit";
    expect(atlasImageRequest(seedream, "p", ["a"], "1024x1024", undefined, "transparent").background).toBe("transparent");
    // 官方说明：透明模式只在恰好一张输入图时接受。
    expect(atlasImageRequest(seedream, "p", ["a", "b"], "1024x1024", undefined, "transparent").background).toBeUndefined();
    expect(atlasImageRequest("openai/gpt-image-2.6-flare/text-to-image", "p", [], "1024x1024", undefined, "transparent").background).toBe("transparent");
    // schema 没有背景参数的模型不发该字段。
    expect(atlasImageRequest("alibaba/wan-2.5/text-to-image", "p", [], "1024x1024", undefined, "transparent").background).toBeUndefined();
});

test("sends output_format only where the schema allows png", () => {
    // seedream-v4.5 的 schema 没有 output_format：发了会被忽略，上游返回默认的 JPEG。
    expect("output_format" in atlasImageRequest("bytedance/seedream-v4.5/edit", "p", ["a"], "1024x1024", undefined, undefined)).toBe(false);
    expect(atlasImageRequest("bytedance/seedream-v5.0-pro/text-to-image", "p", [], "1024x1024", undefined, undefined).output_format).toBe("png");
    expect(atlasImageRequest("google/nano-banana-2/text-to-image", "p", [], "2048x1152", undefined, undefined).output_format).toBe("png");
    // alibaba/wan-2.5 文生图既没有 output_format 也没有 base64 开关。
    expect(atlasImageRequest("alibaba/wan-2.5/text-to-image", "p", [], "1024x1024", undefined, undefined)).toEqual({ model: "alibaba/wan-2.5/text-to-image", prompt: "p", size: "1024*1024" });
});

test("omits values the model does not declare", () => {
    // qwen-image-3.0 文生图没有 base64、质量、背景参数；尺寸范围（512–2048）写在 schema 说明里，目标在范围内所以照常发送。
    expect(atlasImageRequest("qwen-image-3.0/text-to-image", "p", [], "1024x1024", "high", "transparent")).toEqual({ model: "qwen-image-3.0/text-to-image", prompt: "p", size: "1024*1024" });
    // gpt-image 的 quality 取自它自己的枚举。
    expect(atlasImageRequest("openai/gpt-image-2.6-flare/text-to-image", "p", [], "1024x1024", "standard", undefined).quality).toBeUndefined();
    expect(atlasImageRequest("openai/gpt-image-2.6-flare/text-to-image", "p", [], "1024x1024", "xhigh", undefined).quality).toBe("xhigh");
});

const channel: ResolvedGenerationChannel = { id: "atlas", baseUrl: "https://atlas.example.test/api/v1", apiKey: "test", apiFormat: "atlas", model: "vendor/unknown-model" };
const job: GenerationRequest = { kind: "image", prompt: "A chair", settings: { size: "1024x1024" }, references: [] };
const png = { kind: "image" as const, mimeType: "image/png", bytes: Buffer.from([0]) };

test("submits an unknown Atlas family with reference images unchanged and with only the supplied fields", async () => {
    const calls: unknown[] = [];
    const request: ProviderRequest = async (url, { method, body }) => {
        calls.push({ path: url.pathname, method, body: body && JSON.parse(body.toString()) });
        const data = method === "POST" ? { id: "sample" } : { status: "completed", outputs: ["https://example.test/image.png"] };
        return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ code: 200, data })) };
    };
    expect(await submitImage(channel, { ...job, references: [png] }, undefined, request)).toEqual([{ kind: "remote", url: "https://example.test/image.png" }]);
    expect(calls).toEqual([
        { path: "/api/v1/model/generateImage", method: "POST", body: { model: "vendor/unknown-model", prompt: expect.any(String), images: ["data:image/png;base64,AA=="] } },
        { path: "/api/v1/model/prediction/sample", method: "GET", body: undefined },
    ]);
});

test("routes a bare family to /edit and uses that endpoint's own size enum", async () => {
    const bodies: unknown[] = [];
    const request: ProviderRequest = async (_url, { method, body }) => {
        if (method === "POST") bodies.push(body && JSON.parse(body.toString()));
        const data = method === "POST" ? { id: "sample" } : { status: "completed", outputs: ["data:image/png;base64,AA=="] };
        return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ code: 200, data })) };
    };
    const outputs = await submitImage({ ...channel, model: "bytedance/seedream-v4.5" }, { ...job, references: [png] }, undefined, request);
    expect(outputs[0]).toMatchObject({ kind: "inline" });
    // 1024x1024 不在 v4.5 的枚举里，必须落到它自己的档位；该 schema 没有 output_format，不能发送。
    expect(bodies).toEqual([{ model: "bytedance/seedream-v4.5/edit", prompt: expect.any(String), images: ["data:image/png;base64,AA=="], size: "2048*2048", enable_base64_output: true }]);
});

test("rejects contradictory reference images before any request is sent", async () => {
    const request: ProviderRequest = async () => { throw new Error("must not be called"); };
    const error = await submitImage({ ...channel, model: "bytedance/seedream-v5.0-pro/text-to-image" }, { ...job, references: [png] }, undefined, request).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "该 AtlasCloud 文生图模型不接受参考图" });
    expect(providerFailureKind(error)).toBe("definitive");
});

test("preserves a definitive provider rejection without retrying", async () => {
    const methods: string[] = [];
    const request: ProviderRequest = async (_url, { method }) => {
        methods.push(method);
        return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ code: 400, message: "Model rejected this request" })) };
    };
    const error = await submitImage({ ...channel, model: "bytedance/seedream-v4.5" }, job, undefined, request).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "Model rejected this request" });
    expect(providerFailureKind(error)).toBe("definitive");
    expect(methods).toEqual(["POST"]);
});

test("treats an unconfirmed submission as uncertain so it is never retried", async () => {
    const methods: string[] = [];
    const request: ProviderRequest = async (_url, { method }) => {
        methods.push(method);
        // 任务可能已创建，但回执不完整。
        return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ code: 200, data: {} })) };
    };
    const error = await submitImage({ ...channel, model: "bytedance/seedream-v5.0-pro" }, job, undefined, request).catch((failure: unknown) => failure);
    expect(providerFailureKind(error)).toBe("uncertain");
    expect(methods).toEqual(["POST"]);
});
