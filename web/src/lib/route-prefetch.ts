const routeLoaders: Record<string, () => Promise<unknown>> = {
    home: () => import("@/pages/home"),
    create: () => import("@/pages/create"),
    image: () => import("@/pages/image"),
    video: () => import("@/pages/video"),
    assets: () => import("@/pages/assets"),
    prompts: () => import("@/pages/prompts"),
    templates: () => import("@/pages/templates"),
    canvas: () => import("@/pages/canvas"),
    "canvas-project": () => import("@/pages/canvas/project"),
    config: () => import("@/pages/config"),
};

/** Warm the route chunk on hover/focus so lazy navigation stays instant. */
export function prefetchRoute(pathname: string) {
    const segments = pathname.split("/").filter(Boolean);
    const slug = segments[0] || "home";
    const key = slug === "canvas" && segments[1] ? "canvas-project" : slug;
    void routeLoaders[key]?.()?.catch(() => undefined);
}
