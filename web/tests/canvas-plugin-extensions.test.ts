import { expect, test } from "bun:test";
import { listCanvasExtensions, registerCanvasExtensions } from "../src/lib/canvas/plugin-extensions";

const cameraLayouts = {
    id: "director-desk:camera-layouts",
    parse(value: unknown) {
        if (typeof value !== "string") throw new Error("Invalid camera layout");
        return value;
    },
};

test("reads only matching, valid contributions and removes them on disposal", () => {
    const dispose = registerCanvasExtensions("shots", [
        { point: cameraLayouts.id, id: "shots:wide", value: "wide shot" },
        { point: cameraLayouts.id, id: "shots:bad", value: 42 },
        { point: "director-desk:else", id: "shots:unused", value: "unused" },
    ]);
    const matches = listCanvasExtensions(cameraLayouts);
    expect(matches.map(({ id, value }) => ({ id, value }))).toEqual([{ id: "shots:wide", value: "wide shot" }]);
    expect(matches[0].signal.aborted).toBe(false);
    dispose();
    expect(listCanvasExtensions(cameraLayouts)).toEqual([]);
    expect(matches[0].signal.aborted).toBe(true);
});

test("rejects foreign ids and duplicates before publishing any contribution", () => {
    const valid = { point: cameraLayouts, id: "shots:wide", value: "wide shot" };
    expect(() => registerCanvasExtensions("shots", [valid, { ...valid, id: "director-desk:wide" }])).toThrow();
    expect(() => registerCanvasExtensions("shots", [valid, valid])).toThrow();
    expect(listCanvasExtensions(cameraLayouts)).toEqual([]);
});
