import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";

type Element = ReactElement<Record<string, any>>;
type Hook = { value?: any; dependencies?: unknown[]; cleanup?: () => void };
const hooks: Hook[] = [];
let hookIndex = 0;
let effects: Array<() => void> = [];
let workspaceId = "";
let workspaceNumber = 0;
let sessionId: string | undefined;
const component = () => null;
const config = { channels: [], textModel: "text" };
const react = { ...await import("react") };
mock.module("react", () => ({ ...react,
    useRef: (value: unknown) => (hooks[hookIndex++] ||= { value: { current: value } }).value,
    useState: (initial: unknown) => {
        const index = hookIndex++;
        const hook = hooks[index] ||= { value: typeof initial === "function" ? initial() : initial };
        return [hook.value, (value: any) => { hook.value = typeof value === "function" ? value(hook.value) : value; }];
    },
    useEffect: (effect: () => void | (() => void), dependencies: unknown[]) => {
        const index = hookIndex++;
        const previous = hooks[index];
        if (previous && dependencies.every((value, position) => Object.is(value, previous.dependencies?.[position]))) return;
        const hook = hooks[index] = { dependencies };
        effects.push(() => { previous?.cleanup?.(); hook.cleanup = effect() || undefined; });
    },
}));
mock.module("antd", () => ({ App: { useApp: () => ({ message: { error() {}, warning() {} }, modal: {} }) }, Grid: { useBreakpoint: () => ({ lg: true }) }, Button: component, Drawer: component, Dropdown: component, Input: Object.assign(component, { TextArea: component }), Modal: component, Tooltip: component }));
const reactI18next = { ...await import("react-i18next") };
mock.module("react-i18next", () => ({ ...reactI18next, useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("react-router-dom", () => ({ useParams: () => ({ sessionId }), useNavigate: () => (path: string) => { sessionId = path.split("/history/")[1]; } }));
mock.module("@/lib/workspace", () => ({ getActiveWorkspace: () => ({ id: workspaceId, role: "editor" }) }));
mock.module("@/lib/image-reference-prompt", () => ({ imageReferenceLabel: () => "参考图" }));
mock.module("@/lib/seedance-video", () => ({ isSeedanceVideoConfig: () => false, normalizeSeedanceDuration: () => 5, normalizeSeedanceRatio: () => "16:9", normalizeSeedanceResolution: () => "720p" }));
mock.module("@/stores/use-config-store", () => ({ useEffectiveConfig: () => config, useConfigStore: (select: any) => select({ isAiConfigReady: () => true, openConfigDialog() {} }), modelMatchesCapability: () => true, modelOptionLabel: (_config: unknown, model: string) => model, resolveModelScript: () => "" }));
mock.module("@/stores/use-asset-store", () => ({ useAssetStore: (select: any) => select({ addAsset() {} }) }));
mock.module("@/stores/use-theme-store", () => ({ useThemeStore: () => "light" }));
mock.module("@/hooks/use-media-download", () => ({ useMediaDownload: () => () => {} }));
mock.module("@/components/canvas/asset-picker-modal", () => ({ AssetPickerModal: component }));
mock.module("@/components/model-picker", () => ({ ModelPicker: component }));
mock.module("@/components/image-settings-panel", () => ({ ImageSettingsPanel: component, imageQualityLabel: () => "" }));
mock.module("@/components/audio-settings-panel", () => ({ AudioSettingsPanel: component }));
mock.module("@/components/video-settings-panel", () => ({ VideoSettingsPanel: component, videoResolutionLabel: () => "", videoSecondsLabel: () => "", videoSizeLabel: () => "" }));
mock.module("@/pages/create/create-agent", () => ({ acceptsReference: () => true, creationAgentTools: [], getNextStep: () => null, getStepState: () => "receipt", imageCountLimit: 10, mediaKinds: ["image", "video", "audio"], mediaLabels: { image: "图片" }, parseToolArguments: () => ({}), readCreationPlan: () => null, readGenerationProposal: () => null, suggestedModel: () => "", suggestedSettings: () => ({}) }));
mock.module("@/pages/create/reply-markdown", () => ({ ReplyMarkdown: component }));
mock.module("@/pages/create/streaming-reply", () => ({ StreamingReply: component }));
mock.module("@/lib/assets/asset-helpers", () => ({ appendWorkbenchAssetPrompt: () => "", prepareWorkbenchAssetInsertion: async () => ({}) }));
mock.module("@/services/image-storage", () => ({ imageToDataUrl: async () => "", resolveImageUrl: async () => "", uploadImage: async () => ({}) }));
mock.module("@/services/file-storage", () => ({ resolveMediaUrl: async () => "", uploadMediaFile: async () => ({}) }));
const requestText = mock(async () => ({ content: "answer", toolCalls: [] }));
mock.module("@/services/api/image", () => ({ requestImageQuestion: async () => "answer", requestTextTools: requestText }));

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}
let dataRead = deferred<any>();
let taskList = deferred<any[]>();
const load = mock(() => dataRead.promise);
const list = mock((_workspace: string, _kind?: string) => taskList.promise);
const lookup = mock(async (_workspace: string, _id: string): Promise<any> => null);
const savedResult = mock(async (_workspace: string, _id: string) => false);
const save = mock(async (_domain: string, _payload: any) => {});
mock.module("@/services/workspace-data", () => ({ loadWorkspaceData: load, saveWorkspaceData: save }));
mock.module("@/services/api/generation-tasks", () => ({ listGenerationTasks: list, getGenerationTaskByRequestId: lookup, resumeGenerationTask: async () => ({}), submitGenerationTask: async () => ({}) }));
mock.module("@/pages/create/creation-script", () => ({ hasSavedScriptResult: savedResult, digestScript: async () => "digest", finishSavedCreationScript: async () => ({}), startCreationScript: async () => ({}) }));
const { default: CreatePage } = await import("../../src/pages/create");

function unmount() {
    for (const hook of hooks) hook.cleanup?.();
    hooks.length = 0;
    effects = [];
}
function elements(node: ReactNode): Element[] {
    if (Array.isArray(node)) return node.flatMap(elements);
    if (!isValidElement(node)) return [];
    const element = node as Element;
    return [element, ...elements(element.props.children)];
}
function render() {
    hookIndex = 0;
    const nodes = elements(CreatePage());
    const pending = effects;
    effects = [];
    for (const effect of pending) effect();
    return nodes;
}
async function settle() {
    for (let index = 0; index < 8; index++) { await Promise.resolve(); render(); }
    return render();
}
function session(id: string, requestId = `${id}-request`, extra = {}) {
    return { id, title: id, createdAt: 1, updatedAt: 1, items: [{ id: `${id}-entry`, role: "assistant", text: id, kind: "image", requestId, ...extra }] };
}
const button = (nodes: Element[], label: string) => nodes.find(({ props }) => props["aria-label"] === label)!;
const heading = (nodes: Element[]) => nodes.find((node) => node.type === "h1")?.props.children;
async function initialize(sessions: any[], tasks: any[] = []) {
    render();
    dataRead.resolve({ sessions });
    taskList.resolve(tasks);
    return settle();
}

beforeEach(() => {
    workspaceId = `create-test-${++workspaceNumber}`;
    sessionId = undefined;
    dataRead = deferred(); taskList = deferred();
    for (const fn of [load, list, lookup, savedResult, save, requestText]) fn.mockClear();
    lookup.mockImplementation(async () => null);
    savedResult.mockImplementation(async () => false);
    Object.defineProperty(globalThis, "window", { configurable: true, value: { setInterval: () => 1, clearInterval() {} } });
});
afterEach(unmount);

test("cold blank creation renders its composer while only two reads run", () => {
    const nodes = render();
    expect(heading(nodes)).toBe("对话创作");
    expect(button(nodes, "创作输入")).toBeDefined();
    expect(button(nodes, "发送").props.disabled).toBe(true);
    expect(button(nodes, "新建创作").props.disabled).toBe(true);
    button(nodes, "创作记录").props.onClick();
    expect(render().some(({ props }) => props.role === "status" && props.children === "正在读取创作记录…")).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith(workspaceId);
    expect(lookup).not.toHaveBeenCalled();
    expect(savedResult).not.toHaveBeenCalled();
});

test("cold history waits for the two reads and renders before receipt recovery finishes", async () => {
    sessionId = "opened";
    const receipt = deferred<any>();
    lookup.mockImplementation(() => receipt.promise);
    expect(render()[0].props.children).toBe("正在读取创作记录…");
    const nodes = await initialize([session("opened"), session("unopened", "other", { scriptDigest: "digest" })]);
    expect(heading(nodes)).toBe("opened");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(workspaceId, "opened-request");
    expect(savedResult).not.toHaveBeenCalled();
    receipt.resolve(null);
    await settle();
});

test("blank creation never scans historical requests or local script receipts", async () => {
    await initialize([session("history", "old", { scriptDigest: "digest" })]);
    expect(lookup).not.toHaveBeenCalled();
    expect(savedResult).not.toHaveBeenCalled();
});

test("switching histories deduplicates missing receipts and local script checks", async () => {
    sessionId = "first";
    await initialize([session("first", "a", { scriptDigest: "digest", submissionError: "rejected" }), session("second", "b", { scriptDigest: "digest" })]);
    sessionId = "second"; await settle();
    sessionId = "first"; await settle();
    expect(lookup.mock.calls.map((call) => call[1])).toEqual(["a", "b"]);
    expect(savedResult.mock.calls.map((call) => call[1])).toEqual(["a", "b"]);
    expect(render().some(({ props }) => props.role === "status" && props.children === "rejected")).toBe(true);
});

test("route remount restores cached receipts immediately and retains them over an older list", async () => {
    sessionId = "history";
    const task = { id: "task", workspaceId, requestId: "request", revision: 3, status: "needs_attention", outputs: [] };
    lookup.mockImplementation(async () => task);
    savedResult.mockImplementation(async () => true);
    await initialize([session("history", "request", { scriptDigest: "digest" })]);
    unmount();
    dataRead = deferred(); taskList = deferred();
    let nodes = render();
    expect(heading(nodes)).toBe("history");
    expect(nodes.some(({ props }) => props.children === "继续保存脚本结果")).toBe(true);
    dataRead.resolve({ sessions: [session("history", "request", { scriptDigest: "digest" })] });
    taskList.resolve([{ ...task, revision: 1, status: "queued" }]);
    nodes = await settle();
    expect(nodes.some(({ props }) => props.children === "继续保存脚本结果")).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
});

test("background refresh can populate a history absent from the initial cache", async () => {
    await initialize([]);
    unmount(); sessionId = "fresh";
    dataRead = deferred(); taskList = deferred();
    render();
    dataRead.resolve({ sessions: [session("fresh")] }); taskList.resolve([]);
    expect(heading(await settle())).toBe("fresh");
});

test("cached submission waits for revision read and refresh preserves the pending local session", async () => {
    await initialize([]);
    unmount();
    dataRead = deferred(); taskList = deferred();
    button(render(), "创作输入").props.onChange({ target: { value: "local prompt" } });
    const sending = button(render(), "发送").props.onClick();
    expect(save).not.toHaveBeenCalled();
    dataRead.resolve({ sessions: [] });
    await settle();
    expect(save).toHaveBeenCalled();
    taskList.resolve([]);
    await sending;
    const nodes = await settle();
    expect(heading(nodes)).toBe("local prompt");
    expect(save.mock.calls.at(-1)?.[1].sessions[0].items[0].text).toBe("local prompt");
});

test("a receipt returning after workspace switch cannot populate the other workspace cache", async () => {
    sessionId = "private";
    const receipt = deferred<any>();
    lookup.mockImplementation(() => receipt.promise);
    await initialize([session("private")]);
    workspaceId = "other-workspace";
    receipt.resolve({ id: "private-task", workspaceId: "create-test-private", requestId: "private-request", revision: 1 });
    await settle();
    unmount(); sessionId = undefined;
    dataRead = deferred(); taskList = deferred();
    expect(heading(render())).toBe("对话创作");
    expect(button(render(), "发送").props.disabled).toBe(true);
});
