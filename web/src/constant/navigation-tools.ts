import { ChartNoAxesCombined, Cloud, Database, FileText, ImagePlus, Images, KeyRound, LayoutTemplate, Mail, Settings2, Shapes, SlidersHorizontal, Sparkles, Users, Video, Waypoints } from "lucide-react";
import type { ConfigTabKey } from "@/stores/use-config-store";

export const configSections = [
    { slug: "channels", label: "config.tabs.channels", icon: KeyRound },
    { slug: "preferences", label: "config.tabs.preferences", icon: SlidersHorizontal },
    { slug: "prompt-sources", label: "config.tabs.promptSources", icon: Waypoints },
    { slug: "webdav", label: "config.tabs.webdav", icon: Cloud },
    { slug: "registration", label: "config.tabs.registration", icon: Mail },
    { slug: "local-storage", label: "config.tabs.localStorage", icon: Database },
] as const satisfies ReadonlyArray<{ slug: ConfigTabKey; label: string; icon: typeof Settings2 }>;

export const personalConfigSections = configSections.filter((section) => section.slug === "preferences");

export const adminConfigSection = { slug: "admin", label: "config.tabs.admin", icon: Users } as const;
export const statisticsConfigSection = { slug: "statistics", label: "config.tabs.statistics", icon: ChartNoAxesCombined } as const;

export const navigationTools = [
    {
        slug: "canvas",
        icon: Shapes,
    },
    { slug: "create", icon: Sparkles },
    {
        slug: "image",
        icon: ImagePlus,
    },
    {
        slug: "video",
        icon: Video,
    },
    {
        slug: "prompts",
        icon: FileText,
    },
    {
        slug: "templates",
        icon: LayoutTemplate,
    },
    {
        slug: "assets",
        icon: Images,
    },
    {
        slug: "config",
        icon: Settings2,
    },
] as const;

export type NavigationToolSlug = (typeof navigationTools)[number]["slug"];

export const navigationGroups = [
    { key: "create", tools: navigationTools.slice(0, 4) },
    { key: "resources", tools: navigationTools.slice(4, 7) },
    { key: "settings", tools: navigationTools.slice(7) },
] as const;
