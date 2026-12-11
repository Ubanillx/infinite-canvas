import { App, Button, Drawer, Input, InputNumber, Segmented, Select, Space } from "antd";
import { ListPlus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { defaultBaseUrlForApiFormat, guessCapability, normalizeChannelModels, type ApiCallFormat, type ChannelModel, type ModelCapability, type ModelChannel, type TextToolProtocol } from "@/stores/use-config-store";
import { ModelScriptEditor } from "./model-script-editor";
import { ModelSelectModal } from "./model-select-modal";

type ScriptTarget = { name: string; capability: ModelCapability; value: string };

export function ChannelEditorDrawer({ open, channel, onSave, onClose }: { open: boolean; channel: ModelChannel | null; onSave: (channel: ModelChannel) => void; onClose: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [draft, setDraft] = useState<ModelChannel | null>(channel);
    const [apiKeyInput, setApiKeyInput] = useState("");
    const [selectOpen, setSelectOpen] = useState(false);
    const [scriptTarget, setScriptTarget] = useState<ScriptTarget | null>(null);
    const apiFormatOptions: Array<{ label: string; value: ApiCallFormat }> = [
        { label: "OpenAI", value: "openai" },
        { label: "Gemini", value: "gemini" },
        { label: "AtlasCloud", value: "atlas" },
        { label: t("config.protocols.ark"), value: "ark" },
        { label: t("config.protocols.customVideo"), value: "custom" },
        { label: t("config.protocols.openaiAsync"), value: "openai-async" },
    ];
    const capabilityOptions: Array<{ label: string; value: ModelCapability }> = ["image", "video", "text", "audio"].map((value) => ({ label: t(`config.channelEditor.capabilities.${value}`), value: value as ModelCapability }));

    useEffect(() => {
        if (open && channel) {
            setDraft(channel);
            setApiKeyInput("");
        }
    }, [open, channel]);

    if (!draft) return null;

    const textProtocolOptions: Array<{ label: string; value: TextToolProtocol }> = [
        { label: "OpenAI Responses", value: "responses" },
        { label: "Chat Completions", value: "chat-completions" },
        { label: "Anthropic Messages", value: "anthropic" },
    ];

    const patch = (value: Partial<ModelChannel>) => setDraft((current) => (current ? { ...current, ...value } : current));
    const setModels = (models: ChannelModel[]) => patch({ models });

    const changeApiFormat = (apiFormat: ApiCallFormat) => {
        const baseUrl = apiFormat === "openai-async" || !draft.baseUrl.trim() || draft.baseUrl.trim() === defaultBaseUrlForApiFormat(draft.apiFormat) ? defaultBaseUrlForApiFormat(apiFormat) : draft.baseUrl;
        const resetProtocol = apiFormat === "gemini" || apiFormat === "custom" || apiFormat === "atlas" || apiFormat === "openai-async";
        patch({ apiFormat, baseUrl, ...(resetProtocol ? { textProtocol: "responses" } : {}) });
    };

    const applySelection = (names: string[]) => {
        const map = new Map(draft.models.map((model) => [model.name, model]));
        setModels(names.map((name) => map.get(name) || { name, capability: guessCapability(name) }));
    };

    const setCapability = (name: string, capability: ModelCapability) => setModels(draft.models.map((model) => (model.name === name ? { ...model, capability } : model)));
    const setScript = (name: string, script: string) => setModels(draft.models.map((model) => (model.name === name ? { ...model, script: script || undefined } : model)));
    const removeModel = (name: string) => setModels(draft.models.filter((model) => model.name !== name));

    const save = () => {
        if (draft.textProtocol === "anthropic" && draft.models.some((model) => model.capability !== "text")) {
            message.error(t("config.channelEditor.anthropicTextOnly"));
            return;
        }
        if (draft.textProtocol === "anthropic" && (!Number.isSafeInteger(draft.textMaxTokens) || (draft.textMaxTokens || 0) < 1)) {
            message.error(t("config.channelEditor.anthropicTokenRequired"));
            return;
        }
        onSave({ ...draft, name: draft.name.trim() || t("config.channels.unnamed"), models: normalizeChannelModels(draft.models) });
        onClose();
    };

    return (
        <Drawer
            open={open}
            size={640}
            title={t("config.channelEditor.title")}
            onClose={onClose}
            styles={{ body: { paddingTop: 16 } }}
            extra={
                <Space>
                    <Button onClick={onClose}>{t("common.cancel")}</Button>
                    <Button type="primary" onClick={save}>
                        {t("common.save")}
                    </Button>
                </Space>
            }
        >
            <div className="grid gap-4 md:grid-cols-2">
                <label className="block">
                    <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.name")}</span>
                    <Input value={draft.name} onChange={(event) => patch({ name: event.target.value })} placeholder={t("config.channelEditor.namePlaceholder")} />
                </label>
                <label className="block">
                    <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.protocol")}</span>
                    <Select className="w-full" value={draft.apiFormat} options={apiFormatOptions} onChange={changeApiFormat} />
                </label>
                <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.baseUrl")}</span>
                    <Input value={draft.baseUrl} onChange={(event) => patch({ baseUrl: event.target.value })} placeholder="https://api.example.com" />
                </label>
                <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">API Key</span>
                    <Input.Password
                        value={apiKeyInput}
                        visibilityToggle={false}
                        autoComplete="new-password"
                        onChange={(event) => {
                            setApiKeyInput(event.target.value);
                            patch({ apiKey: event.target.value || channel?.apiKey || "", hasApiKey: draft.hasApiKey || Boolean(event.target.value) });
                        }}
                        onBlur={() => setApiKeyInput("")}
                        placeholder={draft.hasApiKey || draft.apiKey ? t("config.channelEditor.apiKeyConfigured") : t("config.channelEditor.apiKeyPlaceholder")}
                    />
                    <span className="mt-1 block text-xs text-muted-foreground">{t("config.channelEditor.apiKeyWriteOnly")}</span>
                </label>
                {(draft.apiFormat === "openai" || draft.apiFormat === "ark") && <div className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.textProtocol")}</span>
                    <Select className="w-full" aria-label={t("config.channelEditor.textProtocol")} value={draft.textProtocol || "responses"} options={textProtocolOptions} onChange={(textProtocol) => patch({ textProtocol })} />
                    {draft.textProtocol === "anthropic" && <label className="mt-3 block">
                        <span className="mb-1 block text-sm font-medium">{t("config.channelEditor.textMaxTokens")}</span>
                        <InputNumber className="w-full" aria-label={t("config.channelEditor.textMaxTokens")} min={1} step={1} precision={0} value={draft.textMaxTokens} onChange={(value) => patch({ textMaxTokens: value ?? undefined })} />
                        <span className="mt-1 block text-xs text-muted-foreground">{t("config.channelEditor.anthropicEndpointHint")}</span>
                    </label>}
                </div>}
            </div>

            <div className="mt-6 mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                    <div className="text-sm font-semibold">{t("config.channelEditor.models")}</div>
                    <div className="mt-0.5 text-xs text-muted-foreground">{t("config.channelEditor.modelDescription", { count: draft.models.length })}</div>
                </div>
                <Button type="primary" icon={<ListPlus className="size-4" />} onClick={() => setSelectOpen(true)}>
                    {t("config.channelEditor.selectModels")}
                </Button>
            </div>

            <div className="space-y-2 rounded-lg border border-border p-2">
                {draft.models.length ? (
                    draft.models.map((model) => (
                        <div key={model.name} className="flex flex-col gap-2 rounded-md px-2 py-2 hover:bg-foreground/5 sm:flex-row sm:items-center sm:gap-3 sm:py-1.5">
                            <span className="min-w-0 flex-1 truncate text-sm" title={model.name}>
                                {model.name}
                            </span>
                            <div className="flex flex-wrap items-center gap-2">
                                <Segmented size="small" value={model.capability} options={capabilityOptions} onChange={(value) => setCapability(model.name, value as ModelCapability)} />
                                <Button size="small" type={model.script ? "primary" : "default"} ghost={Boolean(model.script)} onClick={() => setScriptTarget({ name: model.name, capability: model.capability, value: model.script || "" })}>
                                    {t(model.script ? "config.channelEditor.scriptReady" : "config.channelEditor.script")}
                                </Button>
                                <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} onClick={() => removeModel(model.name)} />
                            </div>
                        </div>
                    ))
                ) : (
                    <div className="px-2 py-8 text-center text-sm text-muted-foreground">{t("config.channelEditor.empty")}</div>
                )}
            </div>

            <ModelSelectModal open={selectOpen} channel={draft} selectedNames={draft.models.map((model) => model.name)} onConfirm={applySelection} onClose={() => setSelectOpen(false)} />

            <ModelScriptEditor
                open={Boolean(scriptTarget)}
                capability={scriptTarget?.capability || "text"}
                modelName={scriptTarget?.name || ""}
                value={scriptTarget?.value || ""}
                onSave={(script) => scriptTarget && setScript(scriptTarget.name, script)}
                onClose={() => setScriptTarget(null)}
            />
        </Drawer>
    );
}
