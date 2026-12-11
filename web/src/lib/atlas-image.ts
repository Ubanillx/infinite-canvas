import { ATLAS_BARE_MODELS, ATLAS_IMAGE_ENDPOINTS, ATLAS_IMAGE_PARAMS, ATLAS_NON_IMAGE_MODELS, ATLAS_PASSTHROUGH_MODELS, ATLAS_TOOL_ENDPOINTS, type AtlasImageParams } from "./atlas-image-models";
import { imageSizePresets } from "./media-size";

const STANDARD_ENDPOINTS = ["text-to-image", "edit", "image-edit"] as const;
const EDIT_ENDPOINTS = ["edit", "image-edit"] as const;
/** 文生图与编辑由参考图数量决定取舍；reference-to-image 只在用户显式写出时使用。 */
const CAPABILITY_ENDPOINTS = [...STANDARD_ENDPOINTS, "reference-to-image"] as const;
export type AtlasModelType = (typeof CAPABILITY_ENDPOINTS)[number] | "";
const family = (model: string) => model.slice(0, model.lastIndexOf("/"));
const bareModels = new Set(ATLAS_BARE_MODELS);
const passthroughModels = new Set(ATLAS_PASSTHROUGH_MODELS);
const toolEndpoints = new Set(ATLAS_TOOL_ENDPOINTS);
const nonImageModels = new Set(ATLAS_NON_IMAGE_MODELS);

/** 末段是能力端点（文生图 / 编辑 / 参考生成）时返回其类型；-developer / -ultra 变体同样识别。 */
export function atlasModelType(model: string): AtlasModelType {
    const last = model.slice(model.lastIndexOf("/") + 1).replace(/-(developer|ultra)$/, "");
    return (CAPABILITY_ENDPOINTS as readonly string[]).includes(last) ? (last as AtlasModelType) : "";
}

/** 目录里已有的完整端点（标准或专用工具）一律不改写。 */
function atlasIsEndpoint(model: string) {
    const last = model.slice(model.lastIndexOf("/") + 1).replace(/-(developer|ultra|lora)$/, "");
    return atlasModelType(model) !== "" || toolEndpoints.has(last) || (STANDARD_ENDPOINTS as readonly string[]).includes(last);
}

/**
 * 按参考图数量选择端点：0 张走文生图，1 张以上走编辑。
 * 只改写家族名输入；目录里的完整端点、flux-dev / z-image 等只能原样发送的模型保持不变。
 * 目录里没有对应端点时原样返回，交给 Atlas 返回真实原因并判为明确失败，不重试、不扣费。
 */
export function atlasModelName(model: string, referenceCount: number): string {
    if (atlasIsEndpoint(model) || passthroughModels.has(model)) return model;
    const text = `${model}/text-to-image`;
    // 带参考图时依次尝试两种编辑端点命名。
    if (referenceCount) {
        // 个别家族的文生图端点自身就接受参考图（kling-image-v4.0），没有编辑端点时走它。
        if (!EDIT_ENDPOINTS.some((endpoint) => ATLAS_IMAGE_ENDPOINTS[endpoint].includes(`${model}/${endpoint}`)) && ATLAS_IMAGE_PARAMS[text]?.images && ATLAS_IMAGE_ENDPOINTS["text-to-image"].includes(text)) return text;
        for (const endpoint of EDIT_ENDPOINTS) {
            const candidate = `${model}/${endpoint}`;
            if (ATLAS_IMAGE_ENDPOINTS[endpoint].includes(candidate)) return candidate;
        }
        return model;
    }
    return ATLAS_IMAGE_ENDPOINTS["text-to-image"].includes(text) ? text : bareModels.has(model) ? model : text;
}

/** 下拉显示名：去掉能力后缀，保留厂商前缀，避免 meshy-v7/text-to-3d 与 tripo-h3.1/text-to-3d 显示成同一个名字。 */
export function atlasModelLabel(model: string): string {
    return model.replace(/\/(?:text-to-image|edit|reference-to-image|edit-sequential|sequential|layer-decomposition)(?:-(?:developer|ultra))?$/, "");
}

/** 下拉显示名（带端点区分）：当同一渠道配置了多个端点时，去掉后缀会导致选项重名，保留一个简短的中文端点标记。 */
export function atlasModelOptionLabel(model: string, hasSiblingEndpoints: boolean): string {
    const stripped = atlasModelLabel(model);
    if (!hasSiblingEndpoints || stripped === model) return stripped;
    const suffix = model.slice(stripped.length + 1); // 去掉 "/"
    const kind = suffix.replace(/-(?:developer|ultra)$/, "");
    const labels: Record<string, string> = {
        "text-to-image": "文生图",
        "edit": "编辑",
        "reference-to-image": "参考图生图",
        "image-edit": "图片编辑",
        "edit-sequential": "顺序编辑",
        "sequential": "顺序生成",
        "layer-decomposition": "图层分解",
    };
    return `${stripped} · ${labels[kind] || kind}`;
}

/** 解析后的完整模型 ID 对应的官方请求参数；目录外或无公开 schema 的模型返回 undefined。 */
export function atlasParams(model: string): AtlasImageParams | undefined {
    return ATLAS_IMAGE_PARAMS[model];
}

const parse = (value: string, separator: string) => value.split(separator).map(Number);
const ratioOf = (value: string, separator: string) => { const [w, h] = parse(value, separator); return w / h; };
/** 枚举里的具体比例项；auto 表示不指定比例，不是可用比例。 */
const concreteRatios = (options: string[]) => options.filter((option) => /^\d+(?:\.\+)?:\d+(?:\.\d+)?$/.test(option));
const areaOf = (value: string, separator: string) => { const [w, h] = parse(value, separator); return w * h; };

/** 在枚举里选比例最接近的一项；比例相同时比较总像素，避免静默升到更贵的档位。 */
export function atlasClosest(target: string, options: string[], separator: string): string {
    const distance = (option: string) => Math.abs(ratioOf(option, separator) - ratioOf(target, "x"));
    return options.reduce((best, option) => {
        const difference = distance(option) - distance(best);
        if (Math.abs(difference) > 1e-9) return difference < 0 ? option : best;
        return Math.abs(areaOf(option, separator) - areaOf(target, "x")) < Math.abs(areaOf(best, separator) - areaOf(target, "x")) ? option : best;
    });
}

/**
 * 判断目标尺寸属于工作台的哪个分辨率档位（1 / 1.5 / 2 / 4 / 8）。
 * 直接以工作台预设为准：找出各档位中比例最接近的预设，比较谁的面积最接近目标。不使用估算的像素阈值，
 * 因为各档位的短边区间彼此重叠（2K 的 1:1 是 2048，4K 的 21:9 短边只有 1648）。
 */
function atlasLevel(target: string): number {
    // 预设表的键形如 "1k" / "2k" / "4k"；每个档位先选出与目标比例最接近的那个预设。
    const closest = Object.entries(imageSizePresets).map(([name, sizes]) => ({
        level: Number.parseFloat(name),
        preset: Object.values(sizes).reduce((best, size) => (Math.abs(ratioOf(size, "x") - ratioOf(target, "x")) < Math.abs(ratioOf(best, "x") - ratioOf(target, "x")) ? size : best)),
    }));
    // 再比较这些预设与目标的面积差，取最接近的档位。
    return closest.reduce((best, entry) => (Math.abs(areaOf(entry.preset, "x") - areaOf(target, "x")) < Math.abs(areaOf(best.preset, "x") - areaOf(target, "x")) ? entry : best), closest[0]).level;
}

function atlasLevelOption(options: string[], target: string): string | undefined {
    const level = atlasLevel(target);
    // 优先精确档位，否则取不超过目标像素的最大档位，都没有就不发送。
    return options.find((option) => Number.parseFloat(option) === level) ?? options.filter((option) => Number.parseFloat(option) < level).pop();
}

/** 尺寸是否满足模型的全部范围约束：每边上下限、对齐步长、总像素上下限。 */
function atlasSizeAllowed(width: number, height: number, range: AtlasImageParams["range"] & object): boolean {
    const area = width * height;
    if (width < (range.min ?? 1) || height < (range.min ?? 1)) return false;
    if (range.max !== undefined && (width > range.max || height > range.max)) return false;
    if (range.step && (width % range.step || height % range.step)) return false;
    if (range.minArea !== undefined && area < range.minArea) return false;
    if (range.maxArea !== undefined && area > range.maxArea) return false;
    return true;
}

/**
 * 为范围型尺寸的模型求一个满足全部约束、且最接近目标的尺寸。
 * 不依赖等比缩放之类的假设：目标尺寸按步长对齐后若已满足全部约束，原样使用（绝大多数情况）；
 * 否则在每边上下限界定的可行域里，逐个高度取比例最接近目标的宽度及其相邻值，选出比例偏差最小、
 * 其次面积偏差最小的一组。没有任何可行尺寸时返回 undefined，交给上游默认值。
 */
function atlasRangedSize(target: string, range: NonNullable<AtlasImageParams["range"]>): string | undefined {
    const [targetWidth, targetHeight] = parse(target, "x");
    const targetRatio = targetWidth / targetHeight;
    const targetArea = targetWidth * targetHeight;
    const step = range.step ?? 8;
    const align = (value: number) => Math.max(step, Math.round(value / step) * step);
    const aligned: [number, number] = [align(targetWidth), align(targetHeight)];
    if (atlasSizeAllowed(aligned[0], aligned[1], range)) return `${aligned[0]}*${aligned[1]}`;

    let best: [number, number] | undefined;
    let bestDistance = Infinity;
    for (let height = align(range.min ?? step); height <= (range.max ?? targetHeight); height += step) {
        if (range.minArea !== undefined && height * (range.max ?? height) < range.minArea) continue;
        const width = align(height * targetRatio);
        for (const candidate of [width - step, width, width + step]) {
            if (candidate < step || !atlasSizeAllowed(candidate, height, range)) continue;
            const distance = Math.abs(candidate / height - targetRatio) * 1e6 + Math.abs(candidate * height - targetArea) / targetArea;
            if (distance < bestDistance) { best = [candidate, height]; bestDistance = distance; }
        }
    }
    return best ? `${best[0]}*${best[1]}` : undefined;
}

/** 把工作台的 WxH 目标尺寸映射成该模型的 size；无法安全映射时返回 undefined，让上游使用默认值。 */
export function atlasSize(target: string | undefined, params: AtlasImageParams): string | undefined {
    if (!target) return undefined;
    if (params.range) return atlasRangedSize(target, params.range);
    if (!params.sizes) return undefined;
    const numeric = params.sizes.filter((option) => /^\d+[x*]\d+$/.test(option));
    if (numeric.length) return atlasClosest(target, numeric, numeric[0].includes("*") ? "*" : "x");
    return atlasLevelOption(params.sizes.filter((option) => /^\d+(\.\d+)?[km]$/i.test(option)), target);
}

// ideogram / krea 的命名画幅；square_hd 与 square 同为 1:1，只差分辨率，这里统一按比例取最接近项。
const NAMED_RATIOS: Record<string, number> = { square_hd: 1, square: 1, portrait_3_4: 3 / 4, portrait_9_16: 9 / 16, landscape_4_3: 4 / 3, landscape_16_9: 16 / 9 };

/** ideogram / krea 用 image_size 的命名比例表达画幅；没有枚举时不发送。 */
export function atlasNamedSize(target: string | undefined, params: AtlasImageParams): string | undefined {
    if (!target || !params.namedSizes) return undefined;
    const [width, height] = parse(target, "x");
    const ratio = width / height;
    return params.namedSizes.filter((option) => option in NAMED_RATIOS).reduce((best, option) => (Math.abs(NAMED_RATIOS[option] - ratio) < Math.abs(NAMED_RATIOS[best] - ratio) ? option : best));
}

/** nano-banana / grok / vega 用 aspect_ratio 表达比例；没有枚举时不发送。 */
export function atlasAspect(target: string | undefined, params: AtlasImageParams): string | undefined {
    if (!target || !params.aspects) return undefined;
    const [width, height] = parse(target, "x");
    const options = concreteRatios(params.aspects);
    if (!options.length) return params.aspects.includes("auto") ? "auto" : undefined;
    return options.reduce((best, option) => (Math.abs(ratioOf(option, ":") - width / height) < Math.abs(ratioOf(best, ":") - width / height) ? option : best));
}

/** 1k / 2k / 4k 分辨率档位；目标像素超过某档位上限时才升档。 */
export function atlasResolution(target: string | undefined, params: AtlasImageParams): string | undefined {
    if (!target || !params.resolution) return undefined;
    const level = atlasLevel(target);
    // 只在纯数字档位里选；768sq 这类命名档位不参与比较。
    const options = params.resolution.map((option, index) => ({ option, index, value: /^\d+(?:\.\d+)?k$/i.test(option) ? Number.parseFloat(option) : Number.NaN }));
    const numeric = options.filter((entry) => !Number.isNaN(entry.value));
    const best = numeric.reduce((chosen, entry) => (entry.value <= level && entry.value > chosen.value ? entry : chosen), numeric[0] ?? options[0]);
    return params.resolution[best.index];
}

/** 构造参考图字段：数组字段整体发送，单数字段只发第一张，vega 的 image 主图之外另发 images 附加图。 */
export function atlasReferenceFields(params: AtlasImageParams | undefined, images: string[]): Record<string, unknown> {
    if (!images.length || !params?.images) return images.length ? { images } : {};
    if (params.extra) return { [params.images]: images[0], ...(images.length > 1 ? { [params.extra]: images.slice(1) } : {}) };
    return params.single ? { [params.images]: images[0] } : { [params.images]: images };
}

/**
 * 请求体中除 model / prompt / 参考图以外的字段。只发送该模型 schema 声明过的参数，
 * 工作台的值不在枚举里时不发送，交给上游默认值。output_format 固定 png 便于归档。
 */
export function atlasOptionFields(params: AtlasImageParams | undefined, target: string | undefined, quality: string | undefined, background: string | undefined): Record<string, unknown> {
    if (!params) return {};
    const size = atlasSize(target, params);
    const aspect = atlasAspect(target, params);
    const named = atlasNamedSize(target, params);
    const resolution = atlasResolution(target, params);
    const pick = (allowed: string[] | undefined, value: string | undefined) => (allowed && value && allowed.includes(value) ? value : undefined);
    const pickedQuality = pick(params.quality, quality);
    const pickedBackground = pick(params.background, background && ["opaque", "transparent"].includes(background) ? background : undefined);
    return {
        ...(size ? { size } : {}),
        ...(aspect ? { aspect_ratio: aspect } : {}),
        ...(named ? { image_size: named } : {}),
        ...(resolution ? { resolution } : {}),
        ...(pickedQuality ? { quality: pickedQuality } : {}),
        ...(pickedBackground ? { background: pickedBackground } : {}),
        ...(params.base64 ? { enable_base64_output: true } : {}),
        // 只有 schema 声明了 output_format 且允许 png 的模型才指定 png；其余模型没有该字段，发了也会被忽略。
        ...(params.outputFormat?.includes("png") ? { output_format: "png" } : {}),
    };
}

/**
 * PNG 是否带 alpha 通道。依据 IHDR 的 color type：6 为 RGB+alpha，4 为灰度+alpha。
 * MIME 无法区分（有无 alpha 的 PNG 都是 image/png），只能看文件头。
 */
export function atlasPngHasAlpha(bytes: Uint8Array): boolean {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 26 || !signature.every((byte, index) => bytes[index] === byte)) return false;
    const colorType = bytes[25];
    return colorType === 4 || colorType === 6;
}

/** 本地可判定的输入错误；两端在发送前调用，避免为必然失败的请求付费。 */
/**
 * 透明背景对参考图的约束：恰好一张、且该参考图本身是带 alpha 的 PNG。
 * referenceBytes 为参考图原始字节；仅在用户请求透明背景时调用。
 */
export function atlasTransparentError(params: AtlasImageParams | undefined, referenceBytes: Uint8Array[]): string | undefined {
    if (!params?.transparentSingle && !params?.transparentAlphaInput) return undefined;
    if (params.transparentSingle && referenceBytes.length !== 1) return "该 AtlasCloud 模型的透明背景只在恰好一张参考图时可用";
    if (params.transparentAlphaInput && !referenceBytes.every(atlasPngHasAlpha)) return "该 AtlasCloud 模型的透明背景要求参考图是带透明通道的 PNG";
    return undefined;
}

export function atlasInputError(model: string, params: AtlasImageParams | undefined, referenceCount: number): string | undefined {
    // 产物不是图片、必填视频或必填多张语义不同的图片：图片工作台无法发出可用请求，提交前拦住。
    if (params?.unusable === "3d-output") return "该 AtlasCloud 模型输出 3D 文件，图片工作台暂不支持";
    if (params?.unusable === "video-input") return "该 AtlasCloud 模型需要视频参考，图片工作台暂不支持";
    if (params?.unusable === "multi-image-input") return "该 AtlasCloud 模型需要多张语义不同的图片，图片工作台暂不支持";
    const type = atlasModelType(model);
    // 文生图端点里也有声明了参考图字段的（如 kling-image-v4.0），能否带图以 schema 为准而不是端点名。
    if (type === "text-to-image" && referenceCount && !params?.images) return "该 AtlasCloud 文生图模型不接受参考图";
    // 家族名带图却没有任何编辑端点（ideogram、krea 等）：在提交前拦住，不让用户为必然失败的请求付费。
    if (referenceCount && !type && !passthroughModels.has(model) && !params?.images && ATLAS_IMAGE_ENDPOINTS["text-to-image"].includes(`${model}/text-to-image`)) return "该 AtlasCloud 模型没有可用的图生图端点";
    if (type === "edit" && !referenceCount) return "该 AtlasCloud 图生图模型需要参考图";
    if (!referenceCount || !params) return undefined;
    if (!params.images) return "该 AtlasCloud 模型不支持参考图";
    if (params.maxImages && referenceCount > params.maxImages) return `该 AtlasCloud 模型最多支持 ${params.maxImages} 张参考图`;
    return undefined;
}

/**
 * 构造 Atlas generateImage 的完整请求体，浏览器端与服务端共用，保证两端发出完全相同的参数。
 * images 为 data URL。透明背景遵循各模型的官方约束：声明了 transparentSingle 的模型只在恰好一张参考图时发送。
 */
export function atlasImageRequest(model: string, prompt: string, images: string[], target: string | undefined, quality: string | undefined, background: string | undefined): Record<string, unknown> {
    const params = atlasParams(model);
    const wantsTransparent = background === "transparent";
    const transparentBlocked = wantsTransparent && params?.transparentSingle && images.length !== 1;
    const pickedBackground = transparentBlocked ? undefined : wantsTransparent ? "transparent" : background === "opaque" ? "opaque" : undefined;
    return { model, prompt, ...atlasReferenceFields(params, images), ...atlasOptionFields(params, target, quality, pickedBackground) };
}
