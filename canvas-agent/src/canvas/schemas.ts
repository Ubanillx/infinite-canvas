import { z } from "zod";

const recordSchema = z.record(z.unknown());
const positionSchema = z.object({ x: z.number(), y: z.number() });
const viewportSchema = z.object({ x: z.number(), y: z.number(), k: z.number() });
const nodeTypeSchema = z.enum(["image", "text", "config", "video", "audio", "palette", "material"]);
const generationModeSchema = z.enum(["text", "image", "video", "audio"]);
const workspaceTarget = z.object({ workspaceId: z.string().min(1) });
const promptFields = z.object({ title: z.string().trim().min(1), prompt: z.string().trim().min(1), description: z.string().optional(), tags: z.array(z.string()).optional(), shared: z.boolean().optional(), coverDataUrl: z.string().nullable().optional() });
const hexSchema = z.string().regex(/^#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
const materialTintSchema = z.object({ hex: hexSchema, code: z.string().optional(), book: z.string().optional(), name: z.string().optional(), nameZh: z.string().optional() });
export const paletteSwatchSchema = materialTintSchema.extend({ id: z.string().optional(), name: z.string().trim().min(1), ratio: z.number().finite().positive().default(1), role: z.string().optional() });
const paletteDataSchema = z.object({ swatches: z.array(paletteSwatchSchema).min(1), note: z.string().optional() });
const materialDataSchema = z.object({
    category: z.enum(["fabric", "leather", "wood", "stone", "metal"]),
    finish: z.enum(["matte", "soft", "satin", "brushed", "glossy"]).optional(),
    scale: z.enum(["fine", "medium", "coarse"]).optional(),
    dyeable: z.boolean().optional(), followUpstreamPalette: z.boolean().optional(),
    code: z.string().optional(), promptHint: z.string().optional(), tintColor: materialTintSchema.nullable().optional(),
});
const nodePlacementSchema = z.object({ title: z.string().optional(), x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional() });
const imageSourceSchema = z.object({ imageUrl: z.string().optional(), storageKey: z.string().min(1).optional() });
const assetKinds = ["text", "image", "background", "palette", "material"] as const;
const assetFields = imageSourceSchema.extend({ title: z.string().trim().min(1), content: z.string().optional(), tags: z.array(z.string()).optional(), source: z.string().optional(), note: z.string().optional(), placement: z.string().optional(), shared: z.boolean().optional(), palette: paletteDataSchema.optional() });
const assetCreateSchema = workspaceTarget.merge(assetFields).extend({ kind: z.enum(assetKinds), material: materialDataSchema.optional() });
const templateSourceFields = z.object({ selectionNodeIds: z.array(z.string().min(1)).min(1).optional(), includeDependencies: z.boolean().optional(), inputSlots: z.record(z.object({ name: z.string().trim().min(1), description: z.string(), required: z.boolean() }).nullable()).optional() });
const templateUseFields = z.object({ keepExamples: z.boolean().optional(), inputs: z.record(z.union([z.string(), z.object({ storageKey: z.string().min(1), naturalWidth: z.number().positive(), naturalHeight: z.number().positive(), bytes: z.number().positive(), mimeType: z.string().min(1) })])).optional(), replacements: z.record(z.string().min(1)).optional() });
const generationReferences = z.array(z.object({ kind: z.enum(["image", "video", "audio"]), storageKey: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional(), width: z.number().nonnegative().optional(), height: z.number().nonnegative().optional(), durationMs: z.number().nonnegative().optional() })).optional();

/** 通过已认证网页执行的平台工具，不要求打开画布编辑器。 */
export const siteToolNames = [
    "site_navigate", "platform_get_context", "canvas_list_projects",
    "canvas_get_project", "canvas_create_project", "canvas_update_project", "canvas_delete_project",
    "canvas_list_folders", "canvas_create_folder", "canvas_update_folder", "canvas_delete_folder",
    "generation_get_status", "workbench_image_get_config", "workbench_image_generate", "workbench_video_get_config", "workbench_video_generate",
    "prompts_search", "prompts_list", "prompts_get", "prompts_create", "prompts_update", "prompts_delete",
    "color_books_query",
    "assets_list", "assets_add", "assets_get", "assets_prepare_background", "assets_create", "assets_update", "assets_delete",
    "templates_list", "templates_get", "templates_create", "templates_update", "templates_delete", "templates_instantiate", "templates_insert", "templates_export", "templates_import",
    "media_get", "media_import",
    "generation_list_results", "generation_get_result",
    "generation_resume_task",
] as const;

/** Canvas Agent 对外提供的工具名称。 */
export const toolNames = [
    ...siteToolNames,
    "canvas_get_state",
    "canvas_get_tool_result",
    "canvas_get_selection",
    "canvas_export_snapshot",
    "canvas_director_scene",
    "canvas_director_orbit",
    "canvas_apply_ops",
    "canvas_create_node",
    "canvas_create_attachment_nodes",
    "canvas_import_artifact",
    "canvas_export_image",
    "canvas_create_text_node",
    "canvas_create_text_nodes",
    "canvas_create_config_node",
    "canvas_create_palette_node",
    "canvas_create_material_node",
    "canvas_create_image_prompt_flow",
    "canvas_create_generation_flow",
    "canvas_generate_text",
    "canvas_generate_image",
    "canvas_generate_video",
    "canvas_generate_audio",
    "canvas_update_node",
    "canvas_update_node_text",
    "canvas_move_nodes",
    "canvas_resize_node",
    "canvas_delete_nodes",
    "canvas_connect_nodes",
    "canvas_select_nodes",
    "canvas_set_viewport",
    "canvas_run_generation",
] as const;
export type ToolName = (typeof toolNames)[number];
export const piUnsupportedToolNames = new Set<ToolName>(["canvas_export_image", "canvas_import_artifact"]);
export const piToolNames = toolNames.filter((name) => !piUnsupportedToolNames.has(name));

export const canvasOpSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("add_node"), nodeType: nodeTypeSchema.optional(), id: z.string().optional(), title: z.string().optional(), x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(), position: positionSchema.optional(), metadata: recordSchema.optional() }).passthrough(),
    z.object({ type: z.literal("update_node"), id: z.string(), patch: recordSchema.optional(), metadata: recordSchema.optional() }).passthrough(),
    z.object({ type: z.literal("delete_node"), id: z.string().optional(), ids: z.array(z.string()).optional() }).passthrough(),
    z.object({ type: z.literal("delete_connections"), id: z.string().optional(), ids: z.array(z.string()).optional(), all: z.boolean().optional() }).passthrough(),
    z.object({ type: z.literal("connect_nodes"), id: z.string().optional(), fromNodeId: z.string(), toNodeId: z.string() }).passthrough(),
    z.object({ type: z.literal("set_viewport"), viewport: viewportSchema }).passthrough(),
    z.object({ type: z.literal("select_nodes"), ids: z.array(z.string()) }).passthrough(),
    z.object({ type: z.literal("run_generation"), nodeId: z.string(), mode: generationModeSchema.optional(), prompt: z.string().optional(), requestId: z.string().min(1).optional() }).passthrough(),
]);
export type CanvasOp = z.infer<typeof canvasOpSchema>;

const textNodeSchema = z.object({
    text: z.string(),
    title: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
});

const textGenerationOptionsSchema = z.object({
    model: z.string().optional(),
    count: z.number().optional(),
});

const imageGenerationOptionsSchema = textGenerationOptionsSchema.extend({
    size: z.string().optional(),
    quality: z.string().optional(),
    background: z.enum(["transparent", "opaque"]).optional(),
});

const generationSecondsSchema = z.union([z.string(), z.number()]).optional();
const videoGenerationOptionsSchema = z.object({
    model: z.string().optional(),
    size: z.string().optional(),
    seconds: generationSecondsSchema,
    vquality: z.string().optional(),
    resolution: z.string().optional(),
    generateAudio: z.union([z.string(), z.boolean()]).optional(),
    watermark: z.union([z.string(), z.boolean()]).optional(),
    videoMode: z.string().optional(),
});

const audioGenerationOptionsSchema = z.object({
    model: z.string().optional(),
    audioVoice: z.string().optional(),
    audioFormat: z.string().optional(),
    audioSpeed: z.union([z.string(), z.number()]).optional(),
    audioInstructions: z.string().optional(),
});

const generationOptionsSchema = imageGenerationOptionsSchema.merge(videoGenerationOptionsSchema).merge(audioGenerationOptionsSchema);
const generationFlowSchema = z.object({
    prompt: z.string(),
    title: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    referenceNodeIds: z.array(z.string()).optional(),
    requestId: z.string().min(1).optional(),
    autoRun: z.boolean().optional(),
});

const artifactInputSchema = z.object({ path: z.string(), mode: z.enum(["auto", "image", "text"]).optional(), title: z.string().optional(), x: z.number().optional(), y: z.number().optional(), gap: z.number().optional(), direction: z.enum(["row", "column"]).optional() });

export const toolInputSchemas = {
    site_navigate: z.object({ path: z.string() }),
    platform_get_context: z.object({}),
    canvas_list_projects: workspaceTarget.extend({ keyword: z.string().optional(), page: z.number().optional(), pageSize: z.number().optional() }),
    canvas_get_project: workspaceTarget.extend({ projectId: z.string().min(1) }),
    canvas_create_project: workspaceTarget.extend({ title: z.string().trim().min(1), description: z.string().optional(), folderId: z.string().min(1).nullable().optional() }),
    canvas_update_project: workspaceTarget.extend({ projectId: z.string().min(1), title: z.string().trim().min(1).optional(), description: z.string().optional(), folderId: z.string().min(1).nullable().optional() }),
    canvas_delete_project: workspaceTarget.extend({ projectId: z.string().min(1) }),
    canvas_list_folders: workspaceTarget,
    canvas_create_folder: workspaceTarget.extend({ title: z.string().trim().min(1), parentId: z.string().min(1).nullable().optional() }),
    canvas_update_folder: workspaceTarget.extend({ folderId: z.string().min(1), title: z.string().trim().min(1).optional(), parentId: z.string().min(1).nullable().optional() }),
    canvas_delete_folder: workspaceTarget.extend({ folderId: z.string().min(1) }),
    canvas_get_state: z.object({}).passthrough(),
    canvas_get_tool_result: z.object({ requestId: z.string().uuid() }),
    canvas_get_selection: z.object({}).passthrough(),
    canvas_export_snapshot: z.object({}).passthrough(),
    canvas_director_scene: z.object({ nodeId: z.string().min(1) }),
    canvas_director_orbit: z.object({ nodeId: z.string().min(1), targetObjectId: z.string().min(1), distance: z.number().finite().positive(), height: z.number().finite(), count: z.number().int().positive(), apply: z.boolean().optional() }),
    canvas_apply_ops: z.object({ ops: z.array(canvasOpSchema) }),
    canvas_create_node: nodePlacementSchema.extend({ nodeType: nodeTypeSchema, metadata: recordSchema.optional() }),
    canvas_create_attachment_nodes: z.object({ attachmentIds: z.array(z.string()).min(1), x: z.number().optional(), y: z.number().optional(), gap: z.number().optional(), direction: z.enum(["row", "column"]).optional() }),
    canvas_import_artifact: artifactInputSchema,
    canvas_export_image: z.object({ nodeId: z.string().min(1), imageId: z.string().min(1).optional() }),
    canvas_create_text_node: z.object({ text: z.string().optional(), x: z.number().optional(), y: z.number().optional(), title: z.string().optional(), width: z.number().optional(), height: z.number().optional() }),
    canvas_create_text_nodes: z.object({ items: z.array(textNodeSchema).min(1), x: z.number().optional(), y: z.number().optional(), gap: z.number().optional(), direction: z.enum(["row", "column"]).optional() }),
    canvas_create_config_node: z.object({ prompt: z.string().optional(), mode: generationModeSchema.optional(), title: z.string().optional(), x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(), autoRun: z.boolean().optional(), requestId: z.string().min(1).optional() }).merge(generationOptionsSchema),
    canvas_create_palette_node: nodePlacementSchema.merge(paletteDataSchema),
    canvas_create_material_node: nodePlacementSchema.merge(imageSourceSchema).merge(materialDataSchema),
    canvas_create_image_prompt_flow: generationFlowSchema.pick({ prompt: true, x: true, y: true, autoRun: true, requestId: true }).merge(imageGenerationOptionsSchema),
    canvas_create_generation_flow: generationFlowSchema.extend({ mode: generationModeSchema.optional() }).merge(generationOptionsSchema),
    canvas_generate_text: generationFlowSchema.merge(textGenerationOptionsSchema),
    canvas_generate_image: generationFlowSchema.merge(imageGenerationOptionsSchema),
    canvas_generate_video: generationFlowSchema.merge(videoGenerationOptionsSchema),
    canvas_generate_audio: generationFlowSchema.merge(audioGenerationOptionsSchema),
    canvas_update_node: z.object({ id: z.string(), patch: recordSchema.optional(), metadata: recordSchema.optional() }),
    canvas_update_node_text: z.object({ id: z.string(), text: z.string(), title: z.string().optional() }),
    canvas_move_nodes: z.object({ items: z.array(z.object({ id: z.string(), x: z.number().optional(), y: z.number().optional(), dx: z.number().optional(), dy: z.number().optional() })).min(1) }),
    canvas_resize_node: z.object({ id: z.string(), width: z.number(), height: z.number(), freeResize: z.boolean().optional() }),
    canvas_delete_nodes: z.object({ ids: z.array(z.string()).min(1) }),
    canvas_connect_nodes: z.object({ connections: z.array(z.object({ fromNodeId: z.string(), toNodeId: z.string() })).min(1) }),
    canvas_select_nodes: z.object({ ids: z.array(z.string()) }),
    canvas_set_viewport: z.object({ viewport: viewportSchema }),
    canvas_run_generation: z.object({ nodeId: z.string(), mode: generationModeSchema.optional(), prompt: z.string().optional(), requestId: z.string().min(1).optional() }),
    generation_get_status: workspaceTarget.extend({ scope: z.enum(["all", "canvas", "image", "video", "text", "audio"]).optional(), taskId: z.string().optional(), requestId: z.string().min(1).optional(), projectId: z.string().min(1).optional(), nodeIds: z.array(z.string()).optional(), limit: z.number().optional() }),
    workbench_image_get_config: z.object({}).passthrough(),
    workbench_image_generate: workspaceTarget.extend({ requestId: z.string().min(1).optional(), prompt: z.string(), model: z.string().optional(), quality: z.string().optional(), size: z.string().optional(), count: z.number().optional(), run: z.boolean().optional(), references: generationReferences }),
    workbench_video_get_config: z.object({}).passthrough(),
    workbench_video_generate: workspaceTarget.extend({ requestId: z.string().min(1).optional(), prompt: z.string(), model: z.string().optional(), size: z.string().optional(), seconds: generationSecondsSchema, resolution: z.string().optional(), generateAudio: z.boolean().optional(), watermark: z.boolean().optional(), mode: z.enum(["frames", "reference"]).optional(), run: z.boolean().optional(), references: generationReferences }),
    prompts_search: z.object({ keyword: z.string().optional(), category: z.string().optional(), tags: z.array(z.string()).optional(), page: z.number().optional(), pageSize: z.number().optional() }),
    prompts_list: workspaceTarget.extend({ keyword: z.string().optional(), tags: z.array(z.string()).optional(), page: z.number().int().positive().optional(), pageSize: z.number().int().positive().optional() }),
    prompts_get: workspaceTarget.extend({ id: z.string().min(1) }),
    prompts_create: workspaceTarget.merge(promptFields),
    prompts_update: workspaceTarget.extend({ id: z.string().min(1) }).merge(promptFields.partial()),
    prompts_delete: workspaceTarget.extend({ id: z.string().min(1) }),
    color_books_query: z.object({ bookId: z.string().min(1).optional(), keyword: z.string().optional(), family: z.string().optional(), matchHex: hexSchema.optional(), limit: z.number().int().min(1).max(50).optional() }),
    assets_list: workspaceTarget.extend({
        kind: z.enum(["all", ...assetKinds]).optional(), scope: z.enum(["all", "workspace", "shared", "builtin"]).optional(),
        keyword: z.string().optional(), tags: z.array(z.string()).optional().describe("同时匹配所有标签，例如 [\"户外\",\"沙发\"] 或 [\"室内\",\"餐桌\"]"),
        page: z.number().optional(), pageSize: z.number().optional(),
    }),
    assets_add: assetCreateSchema,
    assets_get: workspaceTarget.extend({ assetId: z.string().min(1), includePreview: z.boolean().optional().describe("为单张背景参考图返回图片预览") }),
    assets_prepare_background: workspaceTarget.extend({
        assetId: z.string().min(1).describe("assets_list 返回的背景素材 id"),
        imageIndex: z.number().int().positive().describe("背景在工作台图片中的序号，从 1 开始，只统计图片。画布按节点连线自动编号。").optional(),
        saveCopy: z.boolean().optional().describe("仅在用户要求收藏内置或共享背景时设为 true，将私有副本写入本工作区"),
    }).strict(),
    assets_create: assetCreateSchema,
    assets_update: workspaceTarget.extend({ assetId: z.string().min(1) }).merge(assetFields.partial()).extend({ material: materialDataSchema.partial().optional() }).strict(),
    assets_delete: workspaceTarget.extend({ assetId: z.string().min(1) }),
    templates_list: workspaceTarget.extend({ keyword: z.string().optional(), page: z.number().int().positive().optional(), pageSize: z.number().int().positive().optional() }),
    templates_get: workspaceTarget.extend({ templateId: z.string().min(1) }),
    templates_create: workspaceTarget.extend({ projectId: z.string().min(1), title: z.string().trim().min(1), description: z.string().optional() }).merge(templateSourceFields),
    templates_update: workspaceTarget.extend({ templateId: z.string().min(1), title: z.string().trim().min(1).optional(), description: z.string().optional(), sourceProjectId: z.string().min(1).optional() }).merge(templateSourceFields),
    templates_delete: workspaceTarget.extend({ templateId: z.string().min(1) }),
    templates_instantiate: workspaceTarget.extend({ templateId: z.string().min(1), title: z.string().trim().min(1).optional(), description: z.string().optional(), folderId: z.string().min(1).nullable().optional() }).merge(templateUseFields),
    templates_insert: workspaceTarget.extend({ templateId: z.string().min(1), projectId: z.string().min(1), center: positionSchema.optional() }).merge(templateUseFields),
    templates_export: workspaceTarget.extend({ templateId: z.string().min(1) }),
    templates_import: workspaceTarget.extend({ package: recordSchema }),
    media_get: workspaceTarget.extend({ storageKey: z.string().min(1) }),
    media_import: workspaceTarget.extend({ kind: z.enum(["image", "video", "audio", "file"]), dataUrl: z.string().min(1) }),
    generation_list_results: workspaceTarget.extend({ source: z.enum(["all", "image", "video", "text", "audio"]).optional(), origin: z.enum(["all", "canvas", "workbench"]).optional(), projectId: z.string().min(1).optional(), nodeId: z.string().min(1).optional(), requestId: z.string().min(1).optional(), keyword: z.string().optional(), page: z.number().int().positive().optional(), pageSize: z.number().int().positive().optional() }),
    generation_get_result: workspaceTarget.extend({ source: z.enum(["image", "video", "text", "audio"]), id: z.string().min(1) }),
    generation_resume_task: workspaceTarget.extend({ taskId: z.string().min(1) }),
} satisfies Record<ToolName, z.AnyZodObject>;

export const toolDescriptions: Record<ToolName, string> = {
    site_navigate: "跳转网站页面。path 可为 / (首页)、/canvas (我的画布)、/canvas/:id (指定画布)、/image (生图工作台)、/video (视频创作台)、/prompts (提示词库)、/templates (模板库)、/assets (我的素材)、/config (配置)。操作画布前若不在画布页，先用本工具打开画布。",
    platform_get_context: "读取目标网页的工作区 ID、名称、角色、当前页面和平台工具清单。管理画布库、提示词和素材前先读取本工具，并把 workspace.id 作为后续 workspaceId。当前平台工具需要网页在线；写入返回 committed 才表示服务端已保存。",
    canvas_list_projects: "列出指定 workspaceId 的全部画布摘要，支持 keyword 搜索和 page/pageSize 分页。先 platform_get_context 获取工作区；返回 id 可配合 site_navigate 打开 /canvas/:id。",
    canvas_get_project: "按 workspaceId 和 projectId 读取网页工作区缓存中的画布项目、节点、连线和视口，不返回助手聊天记录。无需打开该画布；当前编辑器的实时状态用 canvas_get_state 读取。",
    canvas_create_project: "在指定工作区创建空画布，可指定 title、description、folderId。返回 committed 和 revision 表示服务端已保存；folderId 省略或 null 为根目录。",
    canvas_update_project: "修改指定画布的标题、描述或文件夹；folderId=null 移到根目录。只修改提供的字段，等待服务端保存后返回 revision。",
    canvas_delete_project: "永久删除指定画布，不提供回收恢复。先返回画布库再删除当前打开的画布。返回实际删除 ID 和已提交 revision。",
    canvas_list_folders: "读取指定工作区的全部画布文件夹及父子关系。",
    canvas_create_folder: "创建画布文件夹；parentId 省略或 null 为根目录，指定父文件夹必须存在。等待服务端保存后返回 ID 和 revision。",
    canvas_update_folder: "重命名或移动画布文件夹，parentId=null 移到根目录。拒绝移动到自身或子文件夹，返回已提交 revision。",
    canvas_delete_folder: "永久删除文件夹及全部子文件夹和其中的画布，不可恢复。包含当前打开画布时先返回画布库；返回实际删除的文件夹/画布 ID 与 revision。",
    canvas_get_state: "读取当前网页画布的节点、连线、选区和视口。",
    canvas_get_tool_result: "仅用画布工具返回的原 UUID requestId 查询操作回执。返回 pending、completed、failed、unknown 或 not_found。遇到 unknown 或 not_found 时先核对原目标，避免自动重做。查询不会再次执行操作。查询持久化图片、视频、文本或音频生成任务，请使用 generation_get_status 或 generation_get_result。",
    canvas_get_selection: "读取当前网页画布选中的节点。",
    canvas_export_snapshot: "导出当前画布快照，用于理解布局。",
    canvas_director_scene: "读取当前画布中已打开的 3D 导演台场景对象、目标坐标和现有镜头。nodeId 必须是已打开的导演台节点；仅在该网页画布和当前工作区有效。",
    canvas_director_orbit: "为当前画布已打开的 3D 导演台规划环绕机位。先用 canvas_director_scene 取得目标对象 ID；apply=false 只预览布局，apply=true 向场景添加 count 个镜头，须经当前网页用户确认。距离、相对高度和镜头数量必须明确；导演台关闭、画布/工作区切换或只读时拒绝写入。响应不明时先核对场景镜头，避免重复添加。",
    canvas_apply_ops: "批量操作当前网页画布。ops 支持 add_node、update_node、delete_node、delete_connections、connect_nodes、set_viewport、select_nodes、run_generation。",
    canvas_create_node: "创建 text、image、config、video、audio、palette 或 material 节点。插入家具背景时将 assets_prepare_background 返回的 canvasNode 整体作为本工具参数，保留 metadata.backgroundReference。配色卡和材质卡可用快捷工具创建，或在 metadata.palette / metadata.material 中提供数据。",
    canvas_create_attachment_nodes: "把当前对话中用户上传的图片附件创建成真实画布图片节点。attachmentIds 使用本轮附件清单中的 ID；返回的节点 ID 可传给 canvas_create_generation_flow.referenceNodeIds 作为生成参考图。",
    canvas_import_artifact: "把当前工作区内的图片或文本类文件（Markdown、txt、csv、json 等）导入画布，path 使用绝对路径。PDF 或 Office 文档请先转为 PNG 图片或提取文本再导入。返回的节点 ID 可用于 canvas_create_generation_flow.referenceNodeIds。",
    canvas_export_image: "把当前画布图片的原始字节复制到当前会话工作区，返回 file.path、type、size，可直接用 shell/Pillow 检查透明通道、裁切或处理。nodeId 必须来自当前画布；多图节点可用 imageId 选择，省略时导出主图。本工具不修改画布、原图或聊天记录，不需要你获取登录 Cookie、猜测媒体接口或下载前端代码。",
    canvas_create_text_node: "在当前画布创建单个文本节点。",
    canvas_create_text_nodes: "批量创建文本节点，适合生成标题、段落、脚本、说明等内容块。",
    canvas_create_config_node: "创建生成配置节点，可指定 text/image/video/audio 模式和生成参数，可选择立即触发生成。",
    canvas_create_palette_node: "创建配色卡节点。swatches 至少包含一个色块，每个色块提供 name 和 hex，可附色号 code、色卡簿 book、权重 ratio、应用部位 role。将返回的节点 ID 用作生图参考。",
    canvas_create_material_node: "创建材质卡节点。category 必填，可用当前工作区的 storageKey 或 imageUrl 提供纹理，另可设置光泽、纹理尺度、染色目标和质感描述。无纹理时仍可提供文字约束。",
    canvas_create_image_prompt_flow: "创建提示词文本节点和图片生成配置节点，并自动连线，可选择立即触发生图。",
    canvas_create_generation_flow: "创建提示词节点和生成配置节点，并连接 referenceNodeIds。可用于文案、生图、视频或音频。生图引用 palette / material 时自动添加色板或纹理小样与结构化约束。",
    canvas_generate_text: "创建通用文本生成流程并立即触发生成。",
    canvas_generate_image: "创建图片生成流程并立即触发生成。家具换景时将产品图节点和背景参考图节点的实际 ID 传给 referenceNodeIds，系统按图片编号加入摆放建议。可同时引用 palette / material 控制色样与纹理。background 参数只控制透明度，支持 background=transparent（需模型和供应商支持），用 canvas_export_image 导出后检查 Alpha。",
    canvas_generate_video: "创建通用视频生成流程并立即触发生成。",
    canvas_generate_audio: "创建通用音频生成流程并立即触发生成。",
    canvas_update_node: "更新节点基础字段或 metadata。用 metadata.palette 更新配色卡，用 metadata.material 更新材质卡，tintColor=null 可清除手动染色。",
    canvas_update_node_text: "更新文本节点内容和标题。",
    canvas_move_nodes: "移动一个或多个节点，支持绝对坐标或 dx/dy 偏移。",
    canvas_resize_node: "调整节点尺寸。",
    canvas_delete_nodes: "删除指定节点及相关连线。",
    canvas_connect_nodes: "批量连接节点。",
    canvas_select_nodes: "设置当前选中节点。",
    canvas_set_viewport: "调整画布视口。",
    canvas_run_generation: "触发指定节点生成。内置图片/视频/文本/音频模型先保存节点绑定再提交持久任务；建议显式提供requestId，重复调用复用同一ID，响应不明时先按requestId查询，不能另建请求。工具返回画布快照仅表示已派发，需用generation_get_status核对受理和完成状态。脚本模型保留浏览器执行，关闭网页后不自动恢复。",
    generation_get_status: "按workspaceId查询持久化工作台/画布图片、视频、文本、音频任务及当前画布状态。支持taskId或requestId精确读取，projectId/nodeIds筛选画布；断线重连仍读原ID，source=canvas含canvasTarget。queued/submitting/running/archiving尚未完成，needs_attention需核对；textOutputs为已持久化候选进度，running/needs_attention不代表完整结果；脚本状态仅来自当前网页。",
    workbench_image_get_config: "读取生图工作台的当前参数和可选项（可用模型、质量、分辨率 1k/2k/4k/auto、宽高比、张数范围），在调用 workbench_image_generate 前先了解可选值。",
    workbench_image_generate: "按模型执行位置生成图片，必填workspaceId，run=true须有唯一requestId。无脚本模型提交服务端持久任务；带脚本模型在当前浏览器执行，返回execution=browser、durable=false，关闭网页后不自动恢复。可设model/quality/size/count和references已保存媒体。run=false只填参数；同一requestId只核对原调用，参数冲突拒绝，不重复计费。accepted只表示受理，结果须再查询。",
    workbench_video_get_config: "读取视频创作台的当前参数和可选项（可用模型、清晰度 480/720/1080、比例 1:1/3:4/4:3/16:9/9:16/21:9/auto、通用时长 4–30 秒，方舟/Seedance 为 -1 自动或 4–15 秒、首尾帧或全能参考模式、是否生成声音与水印）。",
    workbench_video_generate: "按模型执行位置生成视频，必填workspaceId，run=true须有唯一requestId。无脚本模型提交服务端持久任务；带脚本模型在当前浏览器执行，返回execution=browser、durable=false，关闭网页后不自动恢复。支持model/size/seconds/resolution/generateAudio/watermark/mode及references已保存媒体。run=false只填参数；同一requestId只核对原调用，参数冲突拒绝。accepted不代表结果已生成。",
    prompts_search: "只读搜索聚合提示词库（工作区提示词及外部来源），支持 keyword、category、tags 和分页。结果须包含 tags 中的全部标签。管理当前工作区自建提示词请用 prompts_list/get/create/update/delete；外部来源不通过 CRUD 修改。",
    prompts_list: "列出指定工作区拥有的自建提示词，支持 keyword、tags 和分页，不混入其他工作区共享条目或外部来源。结果须包含 tags 中的全部标签。",
    prompts_get: "按 workspaceId 和 id 读取当前工作区拥有的提示词。",
    prompts_create: "在指定工作区新增提示词；title、prompt 必填，shared 默认 false（私有）。可提供 description、tags、coverDataUrl，等待服务端提交后返回条目。",
    prompts_update: "按 workspaceId 和 id 部分更新自建提示词，仅修改提供的字段；coverDataUrl=null 删除封面，shared=true 显式共享。等待服务端提交后返回条目。",
    prompts_delete: "永久删除指定工作区拥有的自建提示词。拒绝其他工作区共享条目与外部来源，服务端确认后返回 committed。",
    color_books_query: "只读查询色卡簿。内置 ID：builtin-furniture-cmf（家具快速配色）、standard-pantone-tcx（纺织面料）、standard-pantone-tpg（硬质表面、PE 藤、塑料）、standard-ral-k7（金属框架、粉末喷涂）、standard-pantone-c（涂层纸印刷与包装）、standard-pantone-u（非涂层纸印刷与包装）。省略 bookId 时查询全部内置色卡和当前浏览器导入的色卡包。支持 keyword、family 过滤，提供 matchHex 时按屏幕参考色的 CIEDE2000 色差升序返回最近色号，limit 为 1–50，默认检索 20 条、匹配 10 条。各体系色号及参考色须分别使用，生产以实物样板为准。",
    assets_list: "搜索素材库。家具换景、室内搭配、户外陈列时用 kind=background 查背景参考图，scope=builtin 查内置欧洲系列。tags 按交集筛选，例如 [\"室内\",\"餐桌\"]、[\"户外\",\"躺椅\"]，keyword 可查城市、风格、空间、摆放建议。按 page、pageSize 翻页。scope 默认 all，另有 workspace、shared；kind 另有 all、text、image、palette、material。根据 id、title、tags、placement 选景，用 assets_get 预览、assets_prepare_background 取得可用引用。",
    assets_add: "与 assets_create 相同，在指定工作区新增文本、图片、背景参考图、配色卡或材质素材，等待服务端保存。",
    assets_get: "读取素材详情。背景可指定 includePreview=true 查看构图、采光和可摆放区域，placement 为摆放建议，tags 含适用家具。只读查询不会复制图片。使用背景时调用 assets_prepare_background，由它准备当前工作区媒体。",
    assets_prepare_background: "准备用于家具换景的背景参考图。传入 workspaceId、assetId。自有背景复用原图，内置和共享背景会复制图片到当前工作区，需要写权限。返回 canvasNode 可直接交给 canvas_create_node。工作台将 reference 放入 references，并把 promptBlock 追加到提示词；例如产品图在前、背景图在后时传 imageIndex=2，默认 1。保存内置或共享背景到我的素材时传 saveCopy=true，返回 committed、id 和 revision。默认只准备媒体，返回 stored。此工具不会直接生成。",
    assets_create: "创建工作区素材。text 提供 content，palette 提供 palette.swatches，material 提供 material（含 category）。image、background 和 material 用 imageUrl 或当前工作区 storageKey 提供图片或纹理（二选一）。background 可用 placement 指定家具摆放建议。等待保存后返回 committed 和 revision。shared 可设为 true 以共享给所有工作区。",
    assets_update: "部分更新本工作区自有素材，可改 title、tags、source、note、shared。text 可改 content，image 和 background 可替换 imageUrl 或 storageKey，background 可改 placement，palette 可替换 palette，material 可改材质字段或纹理。拒绝修改其他工作区的共享素材。",
    assets_delete: "删除本工作区自有素材并返回服务端提交确认，拒绝删除其他工作区的共享素材。画布或模板中仍引用的媒体继续保留。",
    templates_list: "列出工作区模板摘要，支持 keyword、page/pageSize。模板为独立图和媒体副本，不是源画布引用。",
    templates_get: "读取工作区模板完整节点、连线、媒体引用、输入槽位和模型参数；实例化前根据节点 ID 提供 inputs/replacements。",
    templates_create: "把明确 projectId 的整张画布或 selectionNodeIds 选区保存为独立模板；includeDependencies 指定是否包含上游依赖，inputSlots 按源节点ID定义输入槽。复制媒体并保存模板后返回 committed/templateId/revision，不触发生成。",
    templates_update: "修改模板标题/描述；提供 sourceProjectId 时从该画布重建内容和媒体，可指定 selectionNodeIds/includeDependencies/inputSlots。省略字段保持原值，等待服务端提交。",
    templates_delete: "永久删除模板记录并返回已提交 revision，不删除仍被画布或其他资源引用的媒体。",
    templates_instantiate: "用模板创建独立新画布并等待保存。可指定title/description/folderId，keepExamples默认true，inputs按模板节点ID提供文本或当前工作区图片引用，replacements按节点ID选择可用模型；缺失依赖或必填输入时拒绝，不自动生成。",
    templates_insert: "将模板复制并插入明确 projectId；center可指定画布坐标。当前打开画布通过实时编辑器插入并建立撤销记录；其余画布写入项目快照。支持keepExamples/inputs/replacements，返回committed、插入节点ID及revision，不触发生成。",
    templates_export: "导出自带封面与全部引用媒体的版本1模板包；返回package可直接交给templates_import。不含原工作区ID、原媒体存储key、运行任务和服务端配置。保持现有请求体积限制，大媒体失败时不要放开限制。",
    templates_import: "将templates_export返回的package导入当前工作区；严格检查包结构和媒体引用，上传为新storageKey后事务保存模板并返回committed。包不允许外部URL或借用其他工作区引用；失败可能报告未引用媒体供后续核对，不自动清除。",
    media_get: "通过已认证网页读取当前工作区storageKey的媒体类型和实际字节数，只返回稳定存储引用，不返回Cookie、Token或浏览器blob URL。",
    media_import: "把完整base64 dataUrl上传为当前工作区独立媒体，kind为image/video/audio/file。返回status:stored和storageKey表示媒体已存储，尚不表示素材/画布/模板业务记录已提交；可把引用用于模板图片输入。",
    generation_list_results: "查询当前工作区持久化画布/工作台任务和原有生图/视频历史摘要。source筛选image/video/text/audio，origin筛选canvas/workbench，projectId/nodeId/requestId定位画布绑定；可按keyword和分页过滤。durableTask=true包含运行和待核对状态；generation_get_result按任务ID读取稳定媒体或文本候选，节点删除后仍可读取原任务。",
    generation_get_result: "按 workspaceId、source 和生成任务或历史记录的 id 读取结果。手头只有画布节点 ID 时，先用 generation_list_results 的 nodeId 或 generation_get_status 的 nodeIds 查找任务 ID。媒体 outputs 返回稳定 storageKey，文本 textOutputs 返回内容与状态。running/needs_attention 可能含部分已归档结果，succeeded 表示完成。用 media_get 核实媒体可读性，可将图片 storageKey 传给 assets_create 保存为素材。",
    generation_resume_task: "按workspaceId/taskId恢复原任务的状态查询或媒体归档，不重新发起生成。poll_error/poll_exhausted/archive_failed需有原上游ID或原始结果；configuration_changed仅允许恢复未提交任务或原查询/归档；submission_uncertain拒绝，须先核对供应商。",
};
