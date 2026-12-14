import { beforeEach, expect, spyOn, test } from "bun:test";
import { Readable, Writable } from "node:stream";
import { once } from "node:events";
import * as db from "../../src/server/db";
import * as objects from "../../src/server/object-storage";
import * as intents from "../../src/server/media-intents";

const target = "workspace-target";
const source = "workspace-source";
const key = "image:texture";
const path = `/api/assets/shared/media/${source}/${encodeURIComponent(key)}`;
const image = { id: "image", kind: "image", shared: true, coverUrl: "blob:expired", data: { storageKey: key, dataUrl: "blob:expired" } };
let assets: unknown[];
let role: string | null;
let membership: string | null;
let fileExists: boolean;
let objectExists: boolean;
let failCopy: boolean;
let revokeOnCopy: boolean;
let executions: Array<{ sql: string; params: unknown[] }>;
const executor = { query: async () => [] };
const file = { mime_type: "image/png", bytes: 4, object_version: "source-version", content_sha256: "hash" };
const payload = () => JSON.stringify({ version: 0, state: { assets } });

spyOn(db, "getPool").mockImplementation(async () => executor);
spyOn(db, "withTransaction").mockImplementation(async (write) => write(executor));
spyOn(db, "queryOne").mockImplementation(async (_tx, sql, ...params): Promise<any> => {
    if (sql.includes("JOIN workspace_members")) return role && params[0] === target ? { id: target, name: "Target", role, created_at: new Date() } : null;
    if (sql.includes("FROM workspace_members")) return membership ? { role: membership } : null;
    if (sql.includes("FROM workspace_data")) { expect(params).toEqual([source]); return { payload: payload() }; }
    if (sql.includes("FROM media_files")) { expect(params).toEqual([source, key]); return fileExists ? file : null; }
    throw new Error(`Unexpected query ${sql}`);
});
spyOn(db, "queryMany").mockImplementation(async (_tx, sql, ...params): Promise<any> => {
    expect(sql).toContain("wd.workspace_id <> $1");
    expect(params).toEqual([target]);
    return [{ workspace_id: source, workspace_name: "Source", payload: payload() }];
});
spyOn(db, "execute").mockImplementation(async (_tx, sql, ...params) => { executions.push({ sql, params }); });
const createIntent = spyOn(intents, "createMediaIntent").mockImplementation(async () => "intent");
const completeIntent = spyOn(intents, "completeMediaIntent").mockImplementation(async () => {});
const failIntent = spyOn(intents, "failMediaIntent").mockImplementation(async () => {});
const getObject = spyOn(objects, "getMediaObject").mockImplementation(async () => {
    if (!objectExists) throw Object.assign(new Error("Missing"), { name: "NoSuchKey" });
    return { body: Readable.from([Buffer.from("data")]), contentLength: 4, contentType: "image/png" };
});
const headObject = spyOn(objects, "headMediaObject").mockImplementation(async () => {
    if (!objectExists) throw Object.assign(new Error("Missing"), { name: "NoSuchKey" });
    return { contentLength: 4, contentType: "image/png", eTag: "tag" };
});
const copyObject = spyOn(objects, "copyMediaObject").mockImplementation(async () => {
    if (revokeOnCopy) membership = "viewer";
    if (failCopy) throw Object.assign(new Error("Missing"), { name: "NoSuchKey" });
});

const { default: config } = await import("../../vite.config");
type Middleware = (req: any, res: any, next: () => void) => Promise<unknown>;
function middleware(name: string): Middleware {
    const plugin = (config as any).plugins.flat(Infinity).find((item: any) => item?.name === name);
    let handler!: Middleware;
    plugin.configureServer({ middlewares: { use: (value: Middleware) => { handler = value; } } });
    return handler;
}
const shared = middleware("workspace-assets-sharing");
const access = middleware("server-api-access-control");

async function request(url = "/api/assets/shared", method = "GET", body?: unknown, options: { login?: boolean; workspace?: string; handler?: Middleware; remote?: string } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as any;
    Object.assign(req, { url, method, headers: { "x-infinite-canvas-workspace": options.workspace ?? target }, socket: { remoteAddress: options.remote ?? "127.0.0.1" } });
    if (options.login !== false) req.infiniteCanvasUser = { id: "user", isAdmin: false };
    const chunks: Buffer[] = [];
    const headers = new Map<string, unknown>();
    const res = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } }) as any;
    res.statusCode = 200;
    res.setHeader = (name: string, value: unknown) => headers.set(name.toLowerCase(), value);
    const finished = once(res, "finish");
    await (options.handler ?? shared)(req, res, () => { res.statusCode = 404; res.end(); });
    await finished;
    const text = Buffer.concat(chunks).toString();
    return { status: res.statusCode, headers, text, json: () => JSON.parse(text) };
}
const copy = () => request("/api/assets/shared/media/copy", "POST", { sourceWorkspaceId: source, storageKey: key });

beforeEach(() => {
    assets = [structuredClone(image)];
    role = membership = "editor";
    fileExists = objectExists = true;
    failCopy = revokeOnCopy = false;
    executions = [];
    for (const spy of [getObject, headObject, copyObject, createIntent, completeIntent, failIntent]) spy.mockClear();
});

test("all shared routes require authentication", async () => {
    for (const [url, method, body] of [["/api/assets/shared", "GET"], [path, "GET"], [path, "HEAD"], ["/api/assets/shared/media/copy", "POST", { sourceWorkspaceId: source, storageKey: key }]] as const) {
        expect((await request(url, method, body, { login: false })).status).toBe(401);
    }
    expect(getObject).not.toHaveBeenCalled();
    expect(copyObject).not.toHaveBeenCalled();
});

test("assets namespace is covered by the network allowlist", async () => {
    expect((await request("/api/assets/shared", "GET", undefined, { handler: access, remote: "203.0.113.10" })).status).toBe(403);
});

test("list requires a valid workspace and accepts viewer reads", async () => {
    expect((await request("/api/assets/shared", "GET", undefined, { workspace: "" })).status).toBe(403);
    role = null;
    expect((await request()).status).toBe(403);
    role = "viewer";
    expect((await request()).status).toBe(200);
});

test("list filters private and video records and replaces foreign media URLs", async () => {
    assets.push({ ...image, id: "private", shared: false }, { ...image, id: "video", kind: "video" }, { id: "text", kind: "text", shared: true, data: { content: "Body" } }, { ...image, id: "material", kind: "material" });
    const result = await request();
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.json().items).toHaveLength(3);
    expect(result.json().items[0]).toMatchObject({ shared: true, ownerWorkspaceId: source, ownerWorkspaceName: "Source", coverUrl: path, data: { dataUrl: path, storageKey: key } });
    expect(result.json().items.map((item: any) => item.id)).toEqual(["image", "text", "material"]);
});

test("a shared background uses the source preview and can be copied independently of regular images", async () => {
    assets = [{ ...image, id: "pool", kind: "background", placement: "沿泳池摆放" }];
    expect((await request()).json().items).toMatchObject([{ kind: "background", placement: "沿泳池摆放", coverUrl: path, data: { dataUrl: path } }]);
    expect((await request(path)).status).toBe(200);
    expect((await copy()).status).toBe(200);
});

test("GET and HEAD stream only the source workspace object with security headers", async () => {
    const result = await request(path);
    expect(result.status).toBe(200);
    expect(result.text).toBe("data");
    expect(result.headers.get("content-type")).toBe("image/png");
    expect(result.headers.get("content-length")).toBe(4);
    expect(result.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getObject).toHaveBeenCalledWith(objects.mediaObjectKey(source, key, "source-version"));
    const head = await request(path, "HEAD");
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(head.headers.get("content-length")).toBe(4);
    expect(headObject).toHaveBeenCalledTimes(1);
});

test("unsharing or deleting revokes GET HEAD and copy immediately", async () => {
    expect((await request(path)).status).toBe(200);
    for (const current of [[{ ...image, shared: false }], []]) {
        assets = current;
        expect((await request(path)).status).toBe(403);
        expect((await request(path, "HEAD")).status).toBe(403);
        expect((await copy()).status).toBe(403);
    }
    expect(getObject).toHaveBeenCalledTimes(1);
    expect(copyObject).not.toHaveBeenCalled();
});

test("unrelated media and text references never grant shared media access", async () => {
    for (const current of [[{ ...image, data: { storageKey: "image:other" } }], [{ ...image, kind: "text" }], [{ ...image, kind: "video" }]]) {
        assets = current;
        expect((await request(path)).status).toBe(403);
        expect((await copy()).status).toBe(403);
    }
    expect(getObject).not.toHaveBeenCalled();
});

test("malformed identifiers and unsupported methods fail before object access", async () => {
    for (const url of [path.replace("image%3Atexture", "invalid"), path.replace(source, "%ZZ")]) expect((await request(url)).status).toBe(400);
    expect((await request("/api/assets/shared/media/copy", "POST", { sourceWorkspaceId: [], storageKey: key })).status).toBe(400);
    expect((await request("/api/assets/shared", "PUT")).status).toBe(405);
    expect((await request(path, "POST")).status).toBe(405);
    expect((await request("/api/assets/shared/media/copy")).status).toBe(405);
    expect((await request("/api/assets/shared/unknown")).status).toBe(404);
});

test("missing index and missing objects return 404", async () => {
    fileExists = false;
    expect((await request(path)).status).toBe(404);
    fileExists = true;
    objectExists = false;
    expect((await request(path)).status).toBe(404);
    expect((await request(path, "HEAD")).status).toBe(404);
});

test("copy rejects viewers and rechecks membership under a workspace lock", async () => {
    role = "viewer";
    expect((await copy()).status).toBe(403);
    role = "editor";
    membership = null;
    expect((await copy()).status).toBe(403);
    expect(copyObject).not.toHaveBeenCalled();
    expect(createIntent).not.toHaveBeenCalled();
});

test("copy creates fresh target media identity and completes its intent", async () => {
    const result = await copy();
    expect(result.status).toBe(200);
    const media = result.json();
    expect(media.storageKey).toMatch(/^image:[\da-f-]{36}$/);
    expect(media.storageKey).not.toBe(key);
    expect(media.url).toBe(`/api/media/blob/${encodeURIComponent(media.storageKey)}?workspaceId=${target}`);
    const insert = executions.find(({ sql }) => sql.startsWith("INSERT INTO media_files"));
    expect(insert?.params.slice(0, 5)).toEqual([target, media.storageKey, "", "image/png", 4]);
    expect(copyObject).toHaveBeenCalledWith(objects.mediaObjectKey(source, key, "source-version"), objects.mediaObjectKey(target, media.storageKey, insert!.params[5] as string));
    expect(createIntent.mock.calls[0]?.slice(1, 4)).toEqual([target, "user", media.storageKey]);
    expect(completeIntent).toHaveBeenCalledTimes(1);
    expect(failIntent).not.toHaveBeenCalled();
});

test("failed copies and revoked write access cannot commit a media index", async () => {
    failCopy = true;
    expect((await copy()).status).toBe(404);
    expect(failIntent).toHaveBeenCalledWith(target, "intent");
    failCopy = false;
    revokeOnCopy = true;
    expect((await copy()).status).toBe(403);
    expect(executions.some(({ sql }) => sql.startsWith("INSERT INTO media_files"))).toBe(false);
    expect(completeIntent).not.toHaveBeenCalled();
});
