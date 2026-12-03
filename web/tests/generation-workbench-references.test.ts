import { describe, expect, test } from "bun:test";
import { taskReferencesToWorkbench } from "../src/pages/generation-task-references";
import { resolvedMediaUrl } from "../src/services/workspace-media";

describe("durable workbench references", () => {
    test("filters raw video and audio reference keys from resolved URLs", () => {
        expect(resolvedMediaUrl("video-reference:clip_123-a")).toBeUndefined();
        expect(resolvedMediaUrl("audio-reference:track_456-b", "audio:other")).toBeUndefined();
        const url = "/api/media/blob/video-reference%3Aclip_123-a";
        expect(resolvedMediaUrl(url)).toBe(url);
    });

    test("restores ordered image, video and audio descriptors without temporary URLs", () => {
        const refs = taskReferencesToWorkbench("workspace-a", [
            { kind: "image", storageKey: "image:one", name: "one.png", mimeType: "image/png" },
            { kind: "video", storageKey: "video:two", name: "two.mp4", mimeType: "video/mp4", width: 720, height: 1280, durationMs: 4000 },
            { kind: "audio", storageKey: "audio:three", name: "three.mp3", mimeType: "audio/mpeg", durationMs: 3000 },
        ]);
        expect(refs.images.map((item) => item.storageKey)).toEqual(["image:one"]);
        expect(refs.videos[0]).toMatchObject({ name: "two.mp4", width: 720, height: 1280, durationMs: 4000 });
        expect(refs.audios[0]).toMatchObject({ name: "three.mp3", durationMs: 3000 });
        expect(refs.images[0].dataUrl).toContain("workspaceId=workspace-a");
        expect(refs.videos[0].url).toContain("workspaceId=workspace-a");
        expect(JSON.stringify(refs)).not.toContain("blob:");
    });
});
