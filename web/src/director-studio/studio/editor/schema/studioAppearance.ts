import type { SceneSettings } from "./directorProject";

export const studioSky = "#C4DDF2";
export const studioGround = "#A5A6A7";

export function usesStudioSky(scene: Pick<SceneSettings, "backgroundColor" | "skyMode">) {
  return scene.skyMode === "studio" || (!scene.skyMode && scene.backgroundColor === "#000000");
}

export function studioGroundOpacity(scene: SceneSettings) {
  return !scene.skyMode && usesStudioSky(scene) && scene.groundOpacity === 0.4 ? 1 : scene.groundOpacity;
}
