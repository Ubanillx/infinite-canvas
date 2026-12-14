export type Position = {
    x: number;
    y: number;
};

export type ViewportTransform = {
    x: number;
    y: number;
    k: number;
};

export enum CanvasNodeType {
    Image = "image",
    Text = "text",
    Config = "config",
    Video = "video",
    Audio = "audio",
    Group = "group",
    Palette = "palette",
    Material = "material",
}

export type MaterialTintColor = { hex: string; code?: string; book?: string; name?: string; nameZh?: string };
export type PaletteSwatch = MaterialTintColor & { id: string; name: string; ratio: number; role?: string };
export type CanvasPaletteData = { swatches: PaletteSwatch[]; note?: string };

export type MaterialCategory = "fabric" | "leather" | "wood" | "stone" | "metal";
export type MaterialFinish = "matte" | "soft" | "satin" | "brushed" | "glossy";
export type MaterialScale = "fine" | "medium" | "coarse";
export type CanvasMaterialData = {
    category: MaterialCategory;
    finish: MaterialFinish;
    scale: MaterialScale;
    dyeable: boolean;
    followUpstreamPalette?: boolean;
    code?: string;
    promptHint?: string;
    tintColor?: MaterialTintColor;
    sourceAssetId?: string;
};

// Node types are open strings: built-ins use CanvasNodeType and plugins use "<pluginId>:<name>".
export type CanvasNodeTypeId = CanvasNodeType | (string & {});

export type CanvasNodeStatus = "idle" | "success" | "loading" | "error";
export type CanvasGenerationMode = "text" | "image" | "video" | "audio";
export type CanvasImageGenerationType = "generation" | "edit";

export type CanvasNodeImage = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
    storageKey?: string;
    naturalWidth: number;
    naturalHeight: number;
    bytes: number;
    mimeType: string;
};

export type CanvasNodeText = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
};

export type CanvasGenerationTaskBinding = {
    requestId: string;
    taskId?: string;
    workspaceId: string;
    projectId: string;
    nodeId: string;
    originNodeId?: string;
    kind: CanvasGenerationMode;
    status?: import("./generation-task").GenerationTaskStatus;
    slotIds: string[];
    preservePrimary?: boolean;
    submissionState?: "not_submitted";
    requestFingerprint?: string;
    references?: import("./generation-task").GenerationTaskReference[];
    retryInput?: { prompt: string; model: string; systemPrompt: string; reasoningEffort: import("../stores/use-config-store").ReasoningEffort; audioVoice: string; audioFormat: string; audioSpeed: string; audioInstructions: string };
};

export type CanvasNodeMetadata = {
    backgroundReference?: { placement?: string; tags: string[] };
    palette?: CanvasPaletteData;
    material?: CanvasMaterialData;
    pluginScene?: { data: unknown; attachments: Array<{ slot: string; storageKey: string }> };
    generationTask?: CanvasGenerationTaskBinding;
    generationDispatchError?: { requestId?: string; kind: CanvasGenerationMode; message: string; createdAt: string };
    templateInput?: { name: string; description: string; required: boolean };
    content?: string;
    composerContent?: string;
    prompt?: string;
    status?: CanvasNodeStatus;
    errorDetails?: string;
    fontSize?: number;
    generationMode?: CanvasGenerationMode;
    generationType?: CanvasImageGenerationType;
    model?: string;
    reasoningEffort?: "auto" | "low" | "medium" | "high" | "xhigh";
    size?: string;
    quality?: string;
    background?: string;
    count?: number;
    textCount?: number;
    texts?: CanvasNodeText[];
    primaryTextId?: string;
    seconds?: string;
    vquality?: string;
    generateAudio?: string;
    watermark?: string;
    videoMode?: string;
    audioVoice?: string;
    audioFormat?: string;
    audioSpeed?: string;
    audioInstructions?: string;
    references?: string[];
    naturalWidth?: number;
    naturalHeight?: number;
    freeResize?: boolean;
    images?: CanvasNodeImage[];
    primaryImageId?: string;
    storageKey?: string;
    mimeType?: string;
    bytes?: number;
    durationMs?: number;
    videoTaskId?: string;
    videoTaskProvider?: "openai" | "gemini" | "seedance" | "custom";
    groupId?: string;
    interactive?: boolean; // Plugin node interaction/move state; see CanvasNodeDefinition.interactionToggle.
};

export type CanvasNodeData = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    position: Position;
    width: number;
    height: number;
    metadata?: CanvasNodeMetadata;
};

export type CanvasConnection = {
    id: string;
    fromNodeId: string;
    toNodeId: string;
};

export type CanvasAssistantReference = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    dataUrl?: string;
    storageKey?: string;
    text?: string;
};

export type CanvasAssistantImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    prompt: string;
};

export type CanvasAssistantMessage = {
    id: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    meta?: string;
    detail?: unknown;
    references?: CanvasAssistantReference[];
};

export type CanvasAssistantSession = {
    id: string;
    title: string;
    messages: CanvasAssistantMessage[];
    createdAt: string;
    updatedAt: string;
};

export type ConnectionHandle = {
    nodeId: string;
    handleType: "source" | "target";
};

export type SelectionBox = {
    startWorldX: number;
    startWorldY: number;
    currentWorldX: number;
    currentWorldY: number;
    additive: boolean;
    initialSelectedNodeIds: string[];
};

export type ContextMenuState =
    | {
          type: "node";
          x: number;
          y: number;
          nodeId: string;
      }
    | {
          type: "connection";
          x: number;
          y: number;
          connectionId: string;
      };
