import { imageQualityOptions } from "@/components/image-settings-panel";
import { videoResolutionOptions } from "@/components/video-settings-panel";
import { audioFormatOptions, audioVoiceOptions, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { computeMediaSize, computeVideoSize, inferMediaRatio, inferMediaScale, inferVideoRatio, mediaRatioOptions, mediaScaleOptions, VIDEO_SECONDS_MAX, VIDEO_SECONDS_MIN, videoRatioOptions } from "@/lib/media-size";
import { isSeedanceVideoConfig, normalizeResolutionToken, normalizeSeedanceDuration, seedanceRatioOptions, seedanceResolutionOptions } from "@/lib/seedance-video";
import type { ResponseFunctionTool } from "@/services/api/image";
import { modelOptionName, selectableModelsByCapability, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { isGenerationTaskActive, type GenerationTask, type GenerationTaskOutput } from "@/types/generation-task";

export const mediaKinds = ["image", "video", "audio"] as const;
export const mediaLabels = { image: "图片", video: "视频", audio: "音频" };
export const imageCountLimit = 10;
export type MediaKind = typeof mediaKinds[number];
type Suggestion = {
    model?: string; ratio?: string; scale?: string; quality?: string; count?: number; background?: string;
    resolution?: string; seconds?: number; generateAudio?: boolean; watermark?: boolean; mode?: string;
    voice?: string; format?: string; speed?: number;
};
export type GenerationProposal = { kind: MediaKind; prompt: string; suggestion: Suggestion };
export type CreationStep = GenerationProposal & { title: string; referenceStep?: number };
export type CreationPlan = { sourceId: string; steps: CreationStep[]; entryIds: string[]; stopped?: boolean };

const imageQualities = imageQualityOptions.map(({ value }) => value);
const imageRatios = mediaRatioOptions.map(({ value }) => value);
const videoRatios = [...new Set([...videoRatioOptions, ...seedanceRatioOptions].map(({ value }) => value))];
const videoResolutions = videoResolutionOptions.map(({ value }) => value);
const option = (values: readonly string[]) => ({ type: "string", enum: values });
const text = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const common = { prompt: { ...text, description: "详细生成提示词" }, model: { ...text, description: "可选，工作区现有模型的名称或 ID" } };
const properties = {
    image: { ...common, ratio: option(imageRatios), scale: option(mediaScaleOptions), quality: option(imageQualities), count: { ...integer, minimum: 1, maximum: imageCountLimit }, background: option(["auto", "transparent"]) },
    video: { ...common, ratio: option(videoRatios), resolution: option(videoResolutionOptions.map(({ label }) => label)), seconds: integer, generateAudio: boolean, watermark: boolean, mode: option(["frames", "reference"]) },
    audio: { ...common, voice: option(audioVoiceOptions.map(({ value }) => value)), format: option(audioFormatOptions.map(({ value }) => value)), speed: { type: "number" } },
};
const parameters = (fields: Record<string, unknown>, required: string[]) => ({ type: "object", properties: fields, required, additionalProperties: false });
const tool = (name: string, description: string, input: Record<string, unknown>): ResponseFunctionTool => ({ type: "function", function: { name, description, parameters: input } });

export const creationAgentTools = [
    ...mediaKinds.map((kind) => tool(`generate_${kind}`, `准备一张${mediaLabels[kind]}生成卡。按用户要求填写模型和参数建议，由用户确认后提交。`, parameters(properties[kind], ["prompt"]))),
    tool("create_plan", "用户需要按顺序进行两项或更多媒体生成时，准备完整步骤。每一步生成前都会等待用户确认；需要使用前面步骤的结果时，填写 referenceStep。", parameters({
        steps: { type: "array", minItems: 2, items: parameters({ ...properties.image, ...properties.video, ...properties.audio, ratio: option([...new Set([...imageRatios, ...videoRatios])]), kind: option(mediaKinds), title: text, referenceStep: { ...integer, description: "引用之前第几个步骤的结果，从 1 开始；无需引用则省略" } }, ["kind", "title", "prompt"]) },
    }, ["steps"])),
];

export function parseToolArguments(raw: string): unknown {
    try { return JSON.parse(raw); } catch { return null; }
}

function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringValue(value: unknown) { return typeof value === "string" ? value.trim() : ""; }
function readNumber(value: unknown) {
    if (typeof value !== "number" && (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value.trim()))) return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
}
function readOption(value: unknown, choices: readonly string[]) {
    const option = stringValue(value).toLowerCase();
    return choices.includes(option) ? option : undefined;
}
function boundedInteger(value: unknown, min: number, max: number) {
    const number = readNumber(value);
    return number !== undefined && Number.isInteger(number) && number >= min && number <= max ? number : undefined;
}

export function readGenerationProposal(kind: MediaKind, input: unknown): GenerationProposal | null {
    const args = record(input);
    const prompt = stringValue(args?.prompt);
    if (!args || !prompt) return null;
    const model = stringValue(args.model) || undefined;
    if (kind === "image") return { kind, prompt, suggestion: {
        model, ratio: readOption(args.ratio, imageRatios), scale: readOption(args.scale, mediaScaleOptions), quality: readOption(args.quality, imageQualities),
        count: boundedInteger(args.count, 1, imageCountLimit), background: readOption(args.background, ["auto", "transparent"]),
    } };
    if (kind === "video") {
        const resolution = (typeof args.resolution === "number" ? String(args.resolution) : stringValue(args.resolution)).toLowerCase().replace(/p$/, "");
        const seconds = readNumber(args.seconds);
        return { kind, prompt, suggestion: {
            model, ratio: readOption(args.ratio, videoRatios), resolution: readOption(resolution, videoResolutions),
            seconds: seconds === -1 ? seconds : boundedInteger(seconds, VIDEO_SECONDS_MIN, VIDEO_SECONDS_MAX),
            generateAudio: typeof args.generateAudio === "boolean" ? args.generateAudio : undefined, watermark: typeof args.watermark === "boolean" ? args.watermark : undefined,
            mode: readOption(args.mode, ["frames", "reference"]),
        } };
    }
    const speed = readNumber(args.speed);
    return { kind, prompt, suggestion: {
        model, voice: readOption(args.voice, audioVoiceOptions.map(({ value }) => value)), format: readOption(args.format, audioFormatOptions.map(({ value }) => value)),
        speed: speed !== undefined && Number(normalizeAudioSpeedValue(String(speed))) === speed ? speed : undefined,
    } };
}

export function readCreationPlan(input: unknown): CreationStep[] | null {
    const steps = record(input)?.steps;
    if (!Array.isArray(steps) || steps.length < 2) return null;
    const result: CreationStep[] = [];
    for (const inputStep of steps) {
        const step = record(inputStep);
        if (!step || !mediaKinds.some((kind) => kind === step.kind)) return null;
        const title = stringValue(step.title);
        const proposal = readGenerationProposal(step.kind as MediaKind, step);
        const referenceStep = boundedInteger(step.referenceStep, 1, result.length);
        if (!title || !proposal) return null;
        if (step.referenceStep !== undefined && (!referenceStep || !acceptsReference(proposal.kind, result[referenceStep - 1].kind))) return null;
        result.push({ ...proposal, title, referenceStep });
    }
    return result;
}

export function acceptsReference(kind: MediaKind, reference: MediaKind) {
    return kind === "video" || kind === "image" && reference === "image";
}

export function suggestedModel(kind: MediaKind, config: AiConfig, value?: string) {
    const fallback = kind === "image" ? config.imageModel : kind === "video" ? config.videoModel : config.audioModel;
    if (!value) return fallback;
    const models = selectableModelsByCapability(config, kind).filter((model) => useConfigStore.getState().isAiConfigReady(config, model));
    if (models.includes(value)) return value;
    const names = models.filter((model) => modelOptionName(model) === value);
    return names.length === 1 ? names[0] : fallback;
}

export function suggestedSettings(kind: MediaKind, config: AiConfig, model: string, suggestion?: Suggestion): Partial<AiConfig> {
    if (!suggestion) return {};
    const { ratio, scale, quality, count, background, resolution, seconds, generateAudio, watermark, mode, voice, format, speed } = suggestion;
    const settings: Partial<AiConfig> = {};
    if (kind === "image") {
        if (ratio || scale) settings.size = computeMediaSize(scale || inferMediaScale(config.size), ratio || (config.size === "auto" ? "1:1" : inferMediaRatio(config.size)));
        if (quality) settings.quality = quality;
        if (count) settings.count = String(count);
        if (background) settings.background = background === "transparent" ? background : "";
    } else if (kind === "video") {
        const seedance = isSeedanceVideoConfig({ ...config, model });
        const seedanceResolution = resolution && readOption(normalizeResolutionToken(resolution), seedanceResolutionOptions.map(({ value }) => value));
        if (seedance) {
            const selectedRatio = ratio && readOption(ratio === "auto" ? "adaptive" : ratio, seedanceRatioOptions.map(({ value }) => value));
            if (selectedRatio) settings.size = selectedRatio;
            if (seedanceResolution) settings.vquality = seedanceResolution;
            if (seconds !== undefined && normalizeSeedanceDuration(String(seconds)) === seconds) settings.videoSeconds = String(seconds);
        } else {
            const selectedRatio = ratio === "adaptive" ? "auto" : ratio;
            if (selectedRatio || resolution) settings.size = computeVideoSize(resolution || config.vquality, selectedRatio || inferVideoRatio(config.size));
            if (resolution) settings.vquality = resolution;
            if (seconds !== undefined && seconds !== -1) settings.videoSeconds = String(seconds);
        }
        if (generateAudio !== undefined) settings.videoGenerateAudio = String(generateAudio);
        if (watermark !== undefined) settings.videoWatermark = String(watermark);
        if (mode) settings.videoMode = mode;
    } else {
        if (voice) settings.audioVoice = voice;
        if (format) settings.audioFormat = format;
        if (speed !== undefined) settings.audioSpeed = String(speed);
    }
    return settings;
}

export type StepEntry = { id: string; draft?: boolean; cancelled?: boolean; requestId?: string; submissionError?: string };
type StepState = "pending" | "confirm" | "receipt" | "running" | "done" | "halted";

export function getStepState(id: string | undefined, entries: StepEntry[], tasks: GenerationTask[]): StepState {
    if (!id) return "pending";
    const entry = entries.find((item) => item.id === id);
    if (!entry || entry.cancelled) return "halted";
    if (entry.draft) return "confirm";
    const task = tasks.find((task) => task.requestId === entry.requestId);
    if (!task) return entry.submissionError ? "halted" : "receipt";
    if (isGenerationTaskActive(task)) return "running";
    return (task.status === "succeeded" || task.status === "partial") && task.outputs.length ? "done" : "halted";
}

export function getNextStep(plan: CreationPlan, entries: StepEntry[], tasks: GenerationTask[]) {
    if (plan.stopped) return null;
    const index = plan.steps.findIndex((_, index) => getStepState(plan.entryIds[index], entries, tasks) !== "done");
    if (index < 0 || plan.entryIds[index]) return null;
    const step = plan.steps[index];
    const source = step.referenceStep ? entries.find((entry) => entry.id === plan.entryIds[step.referenceStep! - 1]) : null;
    const outputs: GenerationTaskOutput[] = source?.requestId ? tasks.find((task) => task.requestId === source.requestId)?.outputs || [] : [];
    return { index, step, outputs };
}
