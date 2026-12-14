import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { forwardAiResponse, failAiResponse } from "./src/server/ai-response";
import { collectProviderUsage, readModelStatistics, recordModelCall, type ModelCallStatistic } from "./src/server/model-statistics";
import { openRemoteMedia, publicHttpsAddress, RemoteMediaError } from "./src/server/remote-media";
import react from "@vitejs/plugin-react";
import { directorStudioDocument } from "./director-studio-plugin";
import { defineConfig, type Plugin } from "vite";

import { parseChangelog } from "./src/lib/release";
import { bindSsoIdentity, execute, findOrCreateSsoUser, findSessionUser, getPool, hashPassword, hashToken, isConfiguredAdmin, isoNow, listUserIdentities, newId, newSessionToken, queryMany, queryOne, readUserPreferences, saveUserPreferences, SsoBindingError, toIso, unbindSsoIdentity, verifyPassword, withTransaction, type DbUser, type SessionUser, type SqlExecutor } from "./src/server/db";
import { completeKeycloakAuthorization, createKeycloakAuthorization, isKeycloakEnabled, keycloakLogoutUrl, keycloakProfile, localLoginAllowed, type KeycloakTransaction } from "./src/server/keycloak";
import { copyMediaObject, getMediaObject, headMediaObject, isMissingObject, mediaObjectKey, putMediaStream } from "./src/server/object-storage";
import { extractMediaReferences, MEDIA_REFERENCE_DOMAINS, MediaReferenceError, replaceDomainMediaReferences, runMediaGcDryRun } from "./src/server/media-references";
import { completeMediaIntent, createMediaIntent, failMediaIntent, type MediaIntentInput } from "./src/server/media-intents";
import { readAgentAttachments, saveAgentAttachments, updateAgentAttachments } from "./src/server/agent-attachments";
import { cancelBackupTask, getBackupStatus, getWorkspaceBlockers, initializeSystemBackup, listBackupRuns, listBackupSnapshots, readBackupManifest, releaseStaleIntents, saveBackupSettings, startBackupTask, stopSystemBackup, SystemBackupError, testBackupConnection } from "./src/server/system-backup";
import { startRestoreTask } from "./src/server/system-restore";
import { readServerWebdavConfig } from "./src/server/webdav-client";
import { AgentAttachmentError } from "./src/lib/agent/agent-attachment-contract";
import { canvasAgentProxyPath, forwardCanvasAgent } from "./src/server/canvas-agent-gateway";
import { homedir } from "node:os";
import { consumeRegistrationCode, normalizeRegistrationEmail, readRegistrationConfig, redactRegistrationConfig, registrationPolicy, RegistrationError, saveRegistrationConfig, sendRegistrationCode, verifiedSsoRegistrationEmail, verifyRegistrationSmtp } from "./src/server/registration";
import { normalizeUserPreferences } from "./src/lib/user-preferences";
import { claimCreationScript, createGenerationTask, createGenerationWorker, finishCreationScript, GenerationTaskError, hideGenerationTask, listGenerationTasks, readGenerationTask, resumeGenerationTask } from "./src/server/generation-tasks";
import type { ResolvedGenerationChannel } from "./src/server/generation-provider";
import { GENERATION_MEDIA_LIMIT_BYTES, GENERATION_REQUEST_LIMIT_BYTES } from "./src/server/generation-media";

const webDir = dirname(fileURLToPath(import.meta.url));
const localVersion = readFileSync(resolve(webDir, "../VERSION"), "utf8").trim() || "dev";
const localChangelog = readFileSync(resolve(webDir, "../CHANGELOG.md"), "utf8");
const canvasAgentConfigPath = process.env.CANVAS_AGENT_CONFIG || resolve(homedir(), ".infinite-canvas/canvas-agent.json");

function normalizeIp(value: string) {
    return value.trim().replace(/^::ffff:/, "");
}

const serverConfigPath = resolve(process.env.INFINITE_CANVAS_DATA_DIR || resolve(process.env.HOME || webDir, ".infinite-canvas/data"), "config.json");
const maxServerConfigBytes = 1024 * 1024;
const aiProxyPath = "/api/ai";
const maxAiRequestBytes = GENERATION_REQUEST_LIMIT_BYTES;
const maxMediaBytes = GENERATION_MEDIA_LIMIT_BYTES;
const protectedApiPaths = ["/api/auth", "/api/config", "/api/preferences", "/api/workspaces", "/api/admin", "/api/data", "/api/prompts", "/api/assets", "/api/media", "/api/generation-tasks", "/api/model-statistics", "/api/prompt-source", "/api/remote-media", aiProxyPath, "/api/image-proxy", canvasAgentProxyPath];
const allowedNetworks = (process.env.INFINITE_CANVAS_ALLOWED_NETWORKS || "127.0.0.1,::1,192.168.0.0/22,172.16.0.0/12")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

const authCookieName = "infinite_canvas_session";
const authCookieMaxAgeSeconds = 60 * 60 * 24 * 30;
const oidcCookieName = "infinite_canvas_oidc";
const oidcCookieMaxAgeSeconds = 10 * 60;
// 事务 cookie 只用于一次 OIDC 往返；未配置独立密钥时使用进程内密钥，重启后未完成的登录需重试。
const oidcTransactionSecret = process.env.KEYCLOAK_CLIENT_SECRET?.trim() || randomBytes(32).toString("base64url");
type AuthenticatedRequest = IncomingMessage & { infiniteCanvasUser?: SessionUser };

function sessionContext(): Plugin {
    const middleware = async (req: IncomingMessage, _res: ServerResponse, next: () => void) => {
        const token = parseCookie(req.headers.cookie || "")[authCookieName];
        if (token) {
            try {
                const db = await getPool();
                (req as AuthenticatedRequest).infiniteCanvasUser = (await findSessionUser(db, token, isKeycloakEnabled() && !localLoginAllowed())) || undefined;
            } catch (error) {
                console.error("Session lookup failed", error);
            }
        }
        next();
    };
    return { name: "session-context", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function parseCookie(value: string) {
    return Object.fromEntries(value.split(";").map((item) => item.trim().split("=")).filter(([key, val]) => key && val).map(([key, ...rest]) => {
        const raw = rest.join("=");
        try {
            return [key, decodeURIComponent(raw)];
        } catch {
            return [key, raw];
        }
    }));
}

function appendSetCookie(res: ServerResponse, cookie: string) {
    const existing = res.getHeader("Set-Cookie");
    res.setHeader("Set-Cookie", existing ? [...(Array.isArray(existing) ? existing : [String(existing)]), cookie] : cookie);
}

function setSessionCookie(res: ServerResponse, token: string, maxAge = authCookieMaxAgeSeconds, secure = false) {
    appendSetCookie(res, `${authCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
}

function signOidcTransaction(value: string) {
    return createHmac("sha256", oidcTransactionSecret).update(value).digest("base64url");
}

function oidcCookie(transaction: KeycloakTransaction | undefined, maxAge = oidcCookieMaxAgeSeconds, secure = false) {
    const value = transaction ? Buffer.from(JSON.stringify(transaction), "utf8").toString("base64url") : "";
    const signed = value ? `${value}.${signOidcTransaction(value)}` : "";
    return `${oidcCookieName}=${signed}; Path=/api/auth/keycloak; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function parseOidcCookie(req: IncomingMessage) {
    const raw = parseCookie(req.headers.cookie || "")[oidcCookieName];
    if (!raw) return null;
    try {
        const [payload, signature] = raw.split(".");
        if (!payload || !signature) return null;
        const expected = Buffer.from(signOidcTransaction(payload));
        const actual = Buffer.from(signature);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
        const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<KeycloakTransaction>;
        if (typeof value.state !== "string" || typeof value.nonce !== "string" || typeof value.codeVerifier !== "string" || typeof value.redirect !== "string" || typeof value.redirectUri !== "string") return null;
        if (value.mode !== undefined && value.mode !== "login" && value.mode !== "bind") return null;
        if (value.userId !== undefined && typeof value.userId !== "string") return null;
        const redirectUri = new URL(value.redirectUri);
        if (redirectUri.protocol !== "https:" && redirectUri.protocol !== "http:") return null;
        return value as KeycloakTransaction;
    } catch {
        return null;
    }
}

function headerValue(value: string | string[] | undefined) {
    return Array.isArray(value) ? value[0] || "" : value || "";
}

function publicOrigin(req: IncomingMessage) {
    const configured = process.env.KEYCLOAK_REDIRECT_URI?.trim();
    if (configured) {
        try {
            const url = new URL(configured);
            if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
        } catch {
            // 配置无效时回退到请求地址，由 Keycloak 的回调白名单兜底。
        }
    }
    const forwardedProto = headerValue(req.headers["x-forwarded-proto"]).split(",")[0].trim().toLowerCase();
    const forwardedHost = headerValue(req.headers["x-forwarded-host"]).split(",")[0].trim();
    const host = forwardedHost || headerValue(req.headers.host) || "localhost";
    const secure = forwardedProto ? forwardedProto === "https" : Boolean((req.socket as { encrypted?: boolean }).encrypted);
    return `${secure ? "https" : "http"}://${host}`;
}

function safeRedirectPath(value: string | null) {
    if (!value || value.length > 2048) return "/";
    try {
        const url = new URL(value, "http://localhost");
        return url.origin === "http://localhost" ? `${url.pathname}${url.search}${url.hash}` : "/";
    } catch {
        return "/";
    }
}

function redirectTo(res: ServerResponse, location: string) {
    res.statusCode = 302;
    res.setHeader("Location", location);
    res.setHeader("Cache-Control", "no-store");
    res.end();
}

function redirectAuthError(res: ServerResponse, code: string) {
    redirectTo(res, `/?auth_error=${encodeURIComponent(code)}`);
}

async function createSession(req: IncomingMessage, res: ServerResponse, db: SqlExecutor, userId: string, idToken?: string) {
    const now = isoNow();
    const token = newSessionToken();
    await execute(db, "INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, id_token) VALUES ($1, $2, $3, $4, $5, $6)", await hashToken(token), userId, new Date(Date.now() + authCookieMaxAgeSeconds * 1000).toISOString(), now, now, idToken || null);
    setSessionCookie(res, token, authCookieMaxAgeSeconds, publicOrigin(req).startsWith("https://"));
    return token;
}

function publicUser(user: DbUser) {
    return { id: user.id, username: user.username, displayName: user.displayName, isAdmin: user.isAdmin, createdAt: user.createdAt, email: user.email ?? null, emailVerifiedAt: user.emailVerifiedAt ?? null, hasPassword: Boolean(user.hasPassword) };
}

function accountSettingsRedirect(value: string, notice: string) {
    const url = new URL(safeRedirectPath(value), "http://localhost");
    url.searchParams.set("account", "settings");
    url.searchParams.set("notice", notice);
    return `${url.pathname}${url.search}${url.hash}`;
}

function accountSettingsErrorRedirect(value: string, code: string) {
    const url = new URL(safeRedirectPath(value), "http://localhost");
    url.searchParams.set("account", "settings");
    url.searchParams.set("auth_error", code);
    return `${url.pathname}${url.search}${url.hash}`;
}

function authAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (!requestUrl.pathname.startsWith("/api/auth")) return next();
        res.setHeader("Cache-Control", "no-store");
        try {
            const db = await getPool();
            const current = (req as AuthenticatedRequest).infiniteCanvasUser;
            const localAuthBlocked = !localLoginAllowed();
            if (localAuthBlocked && req.method === "POST" && ["/api/auth/register", "/api/auth/register/code", "/api/auth/login"].includes(requestUrl.pathname)) return sendJson(res, 403, { error: "已启用统一登录，请使用 Keycloak 登录" });
            if (requestUrl.pathname === "/api/auth/registration" && req.method === "GET") return sendJson(res, 200, { ...registrationPolicy(await readRegistrationConfig(db)), localLogin: !localAuthBlocked });
            if (requestUrl.pathname === "/api/auth/register/code" && req.method === "POST") return sendJson(res, 200, await sendRegistrationCode((await readJsonBody(req)).email));
            if (requestUrl.pathname === "/api/auth/register" && req.method === "POST") {
                const body = await readJsonBody(req);
                const username = typeof body.username === "string" ? body.username.trim() : "";
                const password = typeof body.password === "string" ? body.password : "";
                const email = normalizeRegistrationEmail(body.email);
                const displayName = typeof body.displayName === "string" ? body.displayName.trim() : username;
                const workspaceName = typeof body.workspaceName === "string" ? body.workspaceName.trim() : `${displayName || username}的工作区`;
                if (!/^[\p{L}\p{N}._-]{3,64}$/u.test(username) || password.length < 8 || password.length > 256 || !displayName || displayName.length > 80 || !workspaceName || workspaceName.length > 80) return sendJson(res, 400, { error: "用户名、密码或工作区名称无效" });
                if (await queryOne(db, "SELECT id FROM users WHERE lower(username) = lower($1)", username)) return sendJson(res, 409, { error: "用户名已存在" });
                const now = isoNow();
                const userId = newId();
                const workspaceId = newId();
                let userIsAdmin = isConfiguredAdmin(username);
                const registrationError = await withTransaction(async (tx) => {
                    await execute(tx, "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", "infinite-canvas:first-user");
                    if (await queryOne(tx, "SELECT 1 FROM users WHERE lower(username) = lower($1)", username)) return "用户名已存在";
                    if (await queryOne(tx, "SELECT 1 FROM users WHERE lower(email) = $1", email)) return "该工作邮箱已绑定账户，请直接登录";
                    const codeError = await consumeRegistrationCode(tx, email, body.challengeToken, body.code);
                    if (codeError) return codeError;
                    userIsAdmin ||= !(await queryOne(tx, "SELECT 1 FROM users LIMIT 1"));
                    await execute(tx, "INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at, email, email_verified_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $6)", userId, username, displayName, hashPassword(password), userIsAdmin, now, email);
                    await execute(tx, "INSERT INTO workspaces (id, name, owner_user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5)", workspaceId, workspaceName, userId, now, now);
                    await execute(tx, "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', $3)", workspaceId, userId, now);
                    return null;
                });
                if (registrationError) return sendJson(res, 400, { error: registrationError });
                const user = { id: userId, username, displayName, isAdmin: userIsAdmin, createdAt: now, email, emailVerifiedAt: now, hasPassword: true } satisfies DbUser;
                await createSession(req, res, db, userId);
                return sendJson(res, 201, { user: publicUser(user), workspaces: [{ id: workspaceId, name: workspaceName, role: "owner", createdAt: now }] });
            }
            if (requestUrl.pathname === "/api/auth/login" && req.method === "POST") {
                const body = await readJsonBody(req);
                const username = typeof body.username === "string" ? body.username.trim() : "";
                const password = typeof body.password === "string" ? body.password : "";
                const row = await queryOne<{ id: string; username: string; display_name: string; is_admin: boolean; password_hash: string; created_at: Date }>(db, "SELECT id, username, display_name, is_admin, password_hash, created_at FROM users WHERE lower(username) = lower($1)", username);
                if (!row || !verifyPassword(password, row.password_hash)) return sendJson(res, 401, { error: "用户名或密码不正确" });
                await createSession(req, res, db, row.id);
                return sendJson(res, 200, { user: { id: row.id, username: row.username, displayName: row.display_name, isAdmin: row.is_admin, createdAt: toIso(row.created_at), hasPassword: Boolean(row.password_hash) }, workspaces: await listUserWorkspaces(db, row.id) });
            }
            if (requestUrl.pathname === "/api/auth/keycloak/login" && req.method === "GET") {
                if (!isKeycloakEnabled()) return redirectAuthError(res, "keycloak_disabled");
                const mode = requestUrl.searchParams.get("mode") === "bind" ? "bind" : "login";
                if (mode === "bind" && !current) return redirectTo(res, "/?auth_error=keycloak_bind_login_required");
                const origin = publicOrigin(req);
                try {
                    const { url, transaction } = await createKeycloakAuthorization(origin, safeRedirectPath(requestUrl.searchParams.get("redirect")), mode, mode === "bind" ? current?.id : undefined);
                    appendSetCookie(res, oidcCookie(transaction, oidcCookieMaxAgeSeconds, origin.startsWith("https://")));
                    return redirectTo(res, url.href);
                } catch (error) {
                    console.error("Keycloak login failed", error instanceof Error ? error.message : error);
                    if (mode === "bind") return redirectTo(res, accountSettingsErrorRedirect(requestUrl.searchParams.get("redirect") || "/", "keycloak_bind_failed"));
                    return redirectAuthError(res, "keycloak_unavailable");
                }
            }
            if (requestUrl.pathname === "/api/auth/keycloak/callback" && req.method === "GET") {
                const origin = publicOrigin(req);
                const secure = origin.startsWith("https://");
                const transaction = parseOidcCookie(req);
                appendSetCookie(res, oidcCookie(undefined, 0, secure));
                if (!transaction) return redirectAuthError(res, "keycloak_state");
                try {
                    const callbackUrl = new URL(transaction.redirectUri);
                    callbackUrl.search = new URL(req.url || "/", "http://localhost").search;
                    const { claims, idToken } = await completeKeycloakAuthorization(callbackUrl, transaction);
                    const profile = keycloakProfile(claims);
                    if (!profile) return transaction.mode === "bind" ? redirectTo(res, accountSettingsErrorRedirect(transaction.redirect, "keycloak_bind_failed")) : redirectAuthError(res, "keycloak_profile");
                    if (transaction.mode === "bind") {
                        if (!current) return redirectTo(res, "/?auth_error=keycloak_bind_login_required");
                        if (!transaction.userId || transaction.userId !== current.id) return redirectTo(res, accountSettingsErrorRedirect(transaction.redirect, "keycloak_bind_session_changed"));
                        try {
                            await bindSsoIdentity(current.id, { provider: "keycloak", ...profile, emailVerifiedMissing: claims.email_verified == null });
                        } catch (error) {
                            if (error instanceof SsoBindingError) {
                                console.warn("Keycloak bind rejected", {
                                    code: error.code,
                                    emailPresent: Boolean(profile.email),
                                    emailVerifiedClaim: claims.email_verified,
                                    emailVerifiedType: typeof claims.email_verified,
                                    scope: claims.scope,
                                });
                                const code = error.code === "user_missing" ? "failed" : error.code;
                                return redirectTo(res, accountSettingsErrorRedirect(transaction.redirect, `keycloak_bind_${code}`));
                            }
                            throw error;
                        }
                        await execute(db, "UPDATE sessions SET id_token = $1 WHERE token_hash = $2", idToken || null, current.sessionTokenHash);
                        return redirectTo(res, accountSettingsRedirect(transaction.redirect, "keycloak_bound"));
                    }
                    const existing = await queryOne(db, "SELECT 1 FROM user_identities WHERE provider = 'keycloak' AND subject = $1", profile.subject);
                    let email: string | undefined;
                    if (!existing) {
                        if (!profile.emailVerified) return redirectAuthError(res, "keycloak_email_unverified");
                        try { email = await verifiedSsoRegistrationEmail(profile.email, profile.emailVerified); }
                        catch (error) { if (error instanceof RegistrationError) return redirectAuthError(res, "keycloak_email_domain"); throw error; }
                        if (await queryOne(db, "SELECT 1 FROM users WHERE lower(email) = $1", email)) return redirectAuthError(res, "keycloak_email_conflict");
                    }
                    const user = await findOrCreateSsoUser({ provider: "keycloak", ...profile, email: email ?? profile.email });
                    await createSession(req, res, db, user.id, idToken);
                    return redirectTo(res, safeRedirectPath(transaction.redirect));
                } catch (error) {
                    console.error("Keycloak callback failed", error instanceof Error ? error.message : error);
                    if (transaction.mode === "bind") return redirectTo(res, accountSettingsErrorRedirect(transaction.redirect, "keycloak_bind_failed"));
                    return redirectAuthError(res, "keycloak_failed");
                }
            }
            if (requestUrl.pathname === "/api/auth/logout" && req.method === "POST") {
                const token = parseCookie(req.headers.cookie || "")[authCookieName];
                const tokenHash = token ? await hashToken(token) : "";
                const session = tokenHash ? await queryOne<{ id_token: string | null }>(db, "SELECT id_token FROM sessions WHERE token_hash = $1", tokenHash) : null;
                if (tokenHash) await execute(db, "DELETE FROM sessions WHERE token_hash = $1", tokenHash);
                setSessionCookie(res, "", 0, publicOrigin(req).startsWith("https://"));
                let logoutUrl: string | null = null;
                if (session?.id_token && isKeycloakEnabled()) {
                    try {
                        logoutUrl = await keycloakLogoutUrl(publicOrigin(req), session.id_token);
                    } catch (error) {
                        console.error("Keycloak logout failed", error instanceof Error ? error.message : error);
                    }
                }
                return sendJson(res, 200, { ok: true, logoutUrl });
            }
            if (requestUrl.pathname === "/api/auth/identities/keycloak/unbind" && req.method === "POST") {
                if (!current) return sendJson(res, 401, { error: "请先登录" });
                if (!localLoginAllowed()) return sendJson(res, 403, { error: "当前仅允许 TOPMAX 登录，不能解除绑定" });
                if (!current.hasPassword) return sendJson(res, 400, { error: "当前账户没有本地密码，不能解除绑定" });
                await unbindSsoIdentity(db, current.id, "keycloak");
                await execute(db, "UPDATE sessions SET id_token = NULL WHERE user_id = $1", current.id);
                return sendJson(res, 200, { ok: true });
            }
            if (requestUrl.pathname === "/api/auth/me" && req.method === "GET") {
                const keycloak = { enabled: isKeycloakEnabled(), localLogin: localLoginAllowed() };
                if (!current) return sendJson(res, 200, { user: null, workspaces: [], identities: [], keycloak });
                return sendJson(res, 200, { user: publicUser(current), workspaces: await listUserWorkspaces(db, current.id), identities: await listUserIdentities(db, current.id), keycloak });
            }
            return sendJson(res, 405, { error: "Method not allowed" });
        } catch (error) {
            if (error instanceof RegistrationError) {
                if (error.retryAfter) res.setHeader("Retry-After", error.retryAfter);
                return sendJson(res, error.status, { error: error.message, retryAfter: error.retryAfter });
            }
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("Authentication request failed", error);
            return sendJson(res, 500, { error: "认证服务暂时不可用" });
        }
    };
    return { name: "auth-access", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

async function readJsonBody(req: IncomingMessage) {
    const text = await readRequestBody(req);
    try {
        const value = JSON.parse(text);
        return value && typeof value === "object" ? value as Record<string, unknown> : {};
    } catch {
        throw new RequestBodyError(400, "请求数据不是有效 JSON");
    }
}

async function listUserWorkspaces(db: SqlExecutor, userId: string) {
    const rows = await queryMany<{ id: string; name: string; role: string; created_at: Date }>(db, "SELECT w.id, w.name, m.role, w.created_at FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 ORDER BY w.created_at", userId);
    return rows.map((row) => ({ id: row.id, name: row.name, role: row.role, createdAt: toIso(row.created_at) }));
}

function serverApiAccessControl(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const pathname = new URL(req.url || "/", "http://localhost").pathname;
        if (!protectedApiPaths.some((path) => pathname === path || pathname.startsWith(`${path}/`))) return next();
        if (pathname === `${canvasAgentProxyPath}/health`) return next();
        const remoteAddress = normalizeIp(req.socket.remoteAddress || "");
        if (allowedNetworks.some((network) => ipMatchesNetwork(remoteAddress, network))) return next();
        return sendJson(res, 403, { error: "Server API access is not allowed from this address" });
    };
    return {
        name: "server-api-access-control",
        configureServer(server) {
            server.middlewares.use(middleware);
        },
        configurePreviewServer(server) {
            server.middlewares.use(middleware);
        },
    };
}

type WorkspaceContext = { id: string; name: string; role: "owner" | "editor" | "viewer"; userId: string; createdAt: string };

function workspaceIdFromRequest(req: IncomingMessage, requestUrl = new URL(req.url || "/", "http://localhost")) {
    const header = req.headers["x-infinite-canvas-workspace"];
    return typeof header === "string" && header ? header : requestUrl.searchParams.get("workspaceId") || "";
}

async function workspaceContext(req: IncomingMessage, requestUrl = new URL(req.url || "/", "http://localhost")): Promise<WorkspaceContext | null> {
    const id = workspaceIdFromRequest(req, requestUrl);
    const user = (req as AuthenticatedRequest).infiniteCanvasUser;
    if (!id || !user) return null;
    const db = await getPool();
    const row = await queryOne<{ id: string; name: string; role: WorkspaceContext["role"]; created_at: Date }>(db, "SELECT w.id, w.name, m.role, w.created_at FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id WHERE w.id = $1 AND m.user_id = $2", id, user.id);
    if (row) return { id: row.id, name: row.name, role: row.role, userId: user.id, createdAt: toIso(row.created_at) };
    if (!user.isAdmin) return null;
    // 管理员可以只读进入任意工作区；写入仍由成员关系校验。
    const workspace = await queryOne<{ id: string; name: string; created_at: Date }>(db, "SELECT id, name, created_at FROM workspaces WHERE id = $1", id);
    return workspace ? { id: workspace.id, name: workspace.name, role: "viewer", userId: user.id, createdAt: toIso(workspace.created_at) } : null;
}

function canWriteWorkspace(context: WorkspaceContext) {
    return context.role === "owner" || context.role === "editor";
}

async function resolveGenerationChannels(model: string, kind: "image" | "video" | "text" | "audio", original?: Omit<ResolvedGenerationChannel, "apiKey" | "script">): Promise<ResolvedGenerationChannel[]> {
    const stored = asRecord(await readStoredServerConfig());
    const config = asRecord(stored?.config);
    const channels = Array.isArray(config?.channels) ? config.channels.map(asRecord).filter((channel): channel is Record<string, unknown> => Boolean(channel)) : [];
    const separator = model.indexOf("::");
    const modelName = separator < 0 ? model : model.slice(separator + 2);
    const selectedId = separator < 0 ? undefined : model.slice(0, separator);
    const entryOf = (channel: Record<string, unknown> | undefined) => Array.isArray(channel?.models)
        ? channel.models.map(asRecord).find((item) => item?.name === modelName && item.capability === kind)
        : undefined;
    if (entryOf(channels.find((channel) => channel.id === selectedId))?.script) throw new GenerationTaskError("脚本模型尚不支持持久化执行，请选择内建渠道模型", 422);
    const candidates = channels.flatMap((channel) => {
        const entry = entryOf(channel);
        if (!entry || entry.script || channel.textProtocol === "anthropic" && kind !== "text") return [];
        try {
            if (typeof channel.apiKey !== "string" || !channel.apiKey || typeof channel.baseUrl !== "string") return [];
            const textProtocol = kind === "text" && (channel.apiFormat === "openai" || channel.apiFormat === "ark") ? channel.textProtocol : undefined;
            const textMaxTokens = channel.textMaxTokens;
            if (textProtocol === "anthropic" && (typeof textMaxTokens !== "number" || !Number.isSafeInteger(textMaxTokens) || textMaxTokens < 1)) return [];
            const resolved: ResolvedGenerationChannel = { id: String(channel.id), baseUrl: providerBaseUrl(channel.baseUrl, channel.apiFormat), apiKey: channel.apiKey, apiFormat: channel.apiFormat as ResolvedGenerationChannel["apiFormat"], model: modelName,
                ...(textProtocol === "anthropic" || textProtocol === "chat-completions" ? { textProtocol } : {}),
                ...(textProtocol === "anthropic" && typeof textMaxTokens === "number" ? { textMaxTokens } : {}) };
            return [resolved];
        } catch {
            return [];
        }
    });
    if (!candidates.length) throw new GenerationTaskError("生成渠道未配置或模型能力不匹配", 422);
    if (!original && kind !== "image" && selectedId && !candidates.some((candidate) => candidate.id === selectedId)) throw new GenerationTaskError("生成渠道未配置或模型能力不匹配", 422);
    const exact = original ? candidates.find((candidate) => candidate.id === original.id && candidate.baseUrl === original.baseUrl && candidate.apiFormat === original.apiFormat && candidate.model === original.model && (kind !== "text" || ((candidate.textProtocol || "responses") === (original.textProtocol || "responses") && (original.textProtocol !== "anthropic" || candidate.textMaxTokens === original.textMaxTokens)))) : undefined;
    if (original && !exact && kind !== "image") throw new GenerationTaskError("原生成渠道已变化，请恢复原配置后核对任务", 409);
    const first = exact || candidates.find((candidate) => candidate.id === selectedId);
    return first ? [first, ...candidates.filter((candidate) => candidate !== first)] : candidates;
}
async function resolveGenerationChannel(model: string, kind: "image" | "video" | "text" | "audio", original?: Omit<ResolvedGenerationChannel, "apiKey" | "script">): Promise<ResolvedGenerationChannel> {
    return (await resolveGenerationChannels(model, kind, original))[0];
}

function generationTaskAccess(): Plugin {
    const options = { resolveChannel: resolveGenerationChannel, resolveChannels: resolveGenerationChannels, resolveScriptChannel: async (model: string, kind: "image" | "video" | "text" | "audio"): Promise<ResolvedGenerationChannel> => {
        const stored = asRecord(await readStoredServerConfig());
        const config = asRecord(stored?.config);
        const channels = Array.isArray(config?.channels) ? config.channels.map(asRecord) : [];
        const separator = model.indexOf("::");
        if (separator < 0) throw new GenerationTaskError("请选择明确的脚本模型渠道", 422);
        const channel = channels.find((entry) => entry?.id === model.slice(0, separator));
        const entry = Array.isArray(channel?.models) ? channel.models.map(asRecord).find((item) => item?.name === model.slice(separator + 2) && item.capability === kind) : null;
        if (!channel || !entry || typeof entry.script !== "string" || !entry.script.trim() || typeof channel.baseUrl !== "string") throw new GenerationTaskError("脚本模型已变化或不可用", 422);
        return { id: String(channel.id), baseUrl: providerBaseUrl(channel.baseUrl, channel.apiFormat), apiKey: "", apiFormat: channel.apiFormat as ResolvedGenerationChannel["apiFormat"], model: model.slice(separator + 2), script: entry.script };
    } };
    const worker = createGenerationWorker(options);
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const url = new URL(req.url || "/", "http://localhost");
        if (url.pathname !== "/api/generation-tasks" && !url.pathname.startsWith("/api/generation-tasks/")) return next();
        res.setHeader("Cache-Control", "no-store");
        try {
            const context = await workspaceContext(req, url);
            if (!context) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
            if (req.method === "POST" && url.pathname === "/api/generation-tasks/script/claim") {
                if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const raw = await readRequestBuffer(req, maxAiRequestBytes, "生成请求过大");
                let body: unknown;
                try { body = JSON.parse(raw.toString("utf8")); } catch { return sendJson(res, 400, { error: "生成请求不是有效 JSON" }); }
                return sendJson(res, 200, { ...(await claimCreationScript(context, body, options)) });
            }
            const scriptFinish = /^\/api\/generation-tasks\/script\/([^/]+)\/complete$/.exec(url.pathname);
            if (req.method === "POST" && scriptFinish) {
                if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const token = typeof req.headers["x-infinite-canvas-script-token"] === "string" ? req.headers["x-infinite-canvas-script-token"] : "";
                const raw = await readRequestBuffer(req, maxAiRequestBytes, "生成结果过大");
                let body: unknown;
                try { body = JSON.parse(raw.toString("utf8")); } catch { return sendJson(res, 400, { error: "生成结果不是有效 JSON" }); }
                return sendJson(res, 200, { task: await finishCreationScript(context, decodeURIComponent(scriptFinish[1]), token, body as { outputs?: unknown[] }) });
            }
            const match = /^\/api\/generation-tasks(?:\/([^/]+)(?:\/(resume))?)?$/.exec(url.pathname);
            if (!match) return sendJson(res, 404, { error: "生成任务接口不存在" });
            const id = match[1] ? decodeURIComponent(match[1]) : "";
            if (req.method === "GET" && !id) return sendJson(res, 200, { items: await listGenerationTasks(context.id, url.searchParams.get("kind") || undefined, {
                ...(url.searchParams.has("source") ? { source: url.searchParams.get("source") as "all" | "workbench" | "canvas" } : {}),
                ...Object.fromEntries(["projectId", "nodeId", "requestId", "updatedAfter"].filter((key) => url.searchParams.has(key)).map((key) => [key, url.searchParams.get(key)!])),
            }) });
            if (req.method === "GET" && id && !match[2]) return sendJson(res, 200, { task: await readGenerationTask(context.id, id) });
            if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
            if (req.method === "POST" && !id) {
                const raw = await readRequestBuffer(req, maxAiRequestBytes, "生成请求过大");
                let body: unknown;
                try { body = JSON.parse(raw.toString("utf8")); } catch { return sendJson(res, 400, { error: "生成请求不是有效 JSON" }); }
                return sendJson(res, 202, { task: await createGenerationTask(context, body, options) });
            }
            if (req.method === "POST" && id && match[2] === "resume") return sendJson(res, 200, { task: await resumeGenerationTask(context, id) });
            if (req.method === "DELETE" && id && !match[2]) { await hideGenerationTask(context, id); return sendJson(res, 200, { hidden: true }); }
            return sendJson(res, 405, { error: "Method not allowed" });
        } catch (error) {
            if (error instanceof GenerationTaskError || error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message, ...(error instanceof GenerationTaskError && error.code ? { code: error.code } : {}) });
            // Provider payloads and credentials never enter request logs or public error responses.
            return sendJson(res, 500, { error: "持久化生成任务服务暂时不可用" });
        }
    };
    const attach = (server: { middlewares: { use: (handler: typeof middleware) => void }; httpServer?: { once: (event: string, listener: () => void) => void } | null }) => {
        server.middlewares.use(middleware);
        if (process.env.INFINITE_CANVAS_GENERATION_WORKER !== "off") worker.start();
        server.httpServer?.once("close", () => { void worker.stop(); });
    };
    return { name: "generation-task-access", configureServer: attach, configurePreviewServer: attach };
}

function canvasAgentGateway(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        delete req.headers["x-infinite-canvas-user"];
        const url = new URL(req.url || "/", "http://localhost");
        if (!url.pathname.startsWith(`${canvasAgentProxyPath}/`)) return next();
        try {
            if (url.pathname === `${canvasAgentProxyPath}/health`) {
                delete req.headers["x-infinite-canvas-workspace"];
                url.searchParams.delete("workspaceId");
                req.url = `${url.pathname}${url.search}`;
            } else {
                const workspace = await workspaceContext(req, url);
                if (!workspace) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
                if (req.method !== "GET" && !canWriteWorkspace(workspace)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
                req.headers["x-infinite-canvas-workspace"] = workspace.id;
                req.headers["x-infinite-canvas-user"] = workspace.userId;
                url.searchParams.set("workspaceId", workspace.id);
                req.url = `${url.pathname}${url.search}`;
            }
            await forwardCanvasAgent(req, res, canvasAgentConfigPath);
        } catch {
            if (!res.headersSent) sendJson(res, 503, { error: "Agent 网关暂时不可用" });
        }
    };
    return { name: "canvas-agent-gateway", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

async function withWorkspaceWrite<T>(context: WorkspaceContext, write: (tx: SqlExecutor) => Promise<T>) {
    return withTransaction(async (tx) => {
        await execute(tx, "SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", context.id);
        const membership = await queryOne<{ role: WorkspaceContext["role"] }>(tx, "SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE", context.id, context.userId);
        if (!membership || membership.role === "viewer") throw new RequestBodyError(403, "当前工作区无写入权限");
        return write(tx);
    });
}

async function withMediaIntent(context: WorkspaceContext, key: string, input: MediaIntentInput, writeObject: () => Promise<unknown>, commitIndex: (tx: SqlExecutor) => Promise<void>) {
    const id = await withWorkspaceWrite(context, (tx) => createMediaIntent(tx, context.id, context.userId, key, input));
    if (!id) throw new RequestBodyError(409, "该媒体有未完成的写入租约，请核对后再重试");
    try {
        await writeObject();
        await withWorkspaceWrite(context, async (tx) => {
            await commitIndex(tx);
            await completeMediaIntent(tx, id);
        });
    } catch (error) {
        await failMediaIntent(context.id, id).catch(() => undefined);
        throw error;
    }
}

const workspaceDataDomains = new Set<string>(MEDIA_REFERENCE_DOMAINS);
const maxWorkspaceDataBytes = 8 * 1024 * 1024;

function workspaceDataAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        const dataMatch = /^\/api\/data\/([^/]+)$/.exec(requestUrl.pathname);
        const isMedia = requestUrl.pathname === "/api/media";
        if (!dataMatch && !isMedia) return next();
        res.setHeader("Cache-Control", "no-store");
        try {
            const context = await workspaceContext(req, requestUrl);
            if (!context) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
            const db = await getPool();
            const actorId = context.userId;
            if (requestUrl.pathname === "/api/data/summary") {
                if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
                const domains = await queryMany<{ domain: string; bytes: number; revision: number; updated_at: Date }>(db, "SELECT domain, octet_length(payload) AS bytes, revision, updated_at FROM workspace_data WHERE workspace_id = $1 ORDER BY domain", context.id);
                const media = await queryOne<{ files: string; bytes: string; updatedat: Date | null }>(db, "SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes, MAX(updated_at) AS updatedAt FROM media_files WHERE workspace_id = $1 AND remote_path = ''", context.id);
                return sendJson(res, 200, {
                    workspaceId: context.id,
                    domains: domains.map((row) => ({ domain: row.domain, bytes: Number(row.bytes), revision: row.revision, updatedAt: toIso(row.updated_at) })),
                    media: media ? { files: Number(media.files), bytes: Number(media.bytes), updatedAt: media.updatedat ? toIso(media.updatedat) : null } : { files: 0, bytes: 0, updatedAt: null },
                });
            }
            if (dataMatch) {
                const domain = decodeURIComponent(dataMatch[1]);
                if (!workspaceDataDomains.has(domain)) return sendJson(res, 404, { error: "未知数据域" });
                if (req.method === "GET") {
                    const [row, workspace] = await Promise.all([
                        queryOne<{ payload: string; revision: number; updated_at: Date; updated_by: string }>(db, "SELECT payload, revision, updated_at, updated_by FROM workspace_data WHERE workspace_id = $1 AND domain = $2", context.id, domain),
                        queryOne<{ data_restored_at: Date | null }>(db, "SELECT data_restored_at FROM workspaces WHERE id = $1", context.id),
                    ]);
                    const restoredAt = workspace?.data_restored_at ? toIso(workspace.data_restored_at) : null;
                    return sendJson(res, 200, row ? { domain, payload: JSON.parse(row.payload), revision: row.revision, updatedAt: toIso(row.updated_at), updatedBy: row.updated_by, restoredAt } : { domain, payload: null, revision: 0, updatedAt: null, updatedBy: null, restoredAt });
                }
                if (req.method !== "PUT") return sendJson(res, 405, { error: "Method not allowed" });
                if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const raw = await readRequestBuffer(req, maxWorkspaceDataBytes, "工作区数据过大");
                let body: { revision?: unknown; payload?: unknown };
                try { body = JSON.parse(raw.toString("utf8")) as { revision?: unknown; payload?: unknown }; } catch { return sendJson(res, 400, { error: "请求数据不是有效 JSON" }); }
                const revision = body.revision;
                if (!Number.isInteger(revision) || Number(revision) < 0 || !("payload" in body)) return sendJson(res, 400, { error: "数据版本无效" });
                const payload = JSON.stringify(body.payload);
                if (Buffer.byteLength(payload) > maxWorkspaceDataBytes) return sendJson(res, 413, { error: "工作区数据过大" });
                const references = extractMediaReferences(domain, body.payload);
                const now = isoNow();
                // 用写语句自身的 WHERE 条件做版本比较，避免 READ COMMITTED 下两个并发 PUT 都读到旧版本后互相覆盖。
                const written = await withWorkspaceWrite(context, async (tx) => {
                    const result = await queryOne<{ revision: number }>(
                    tx,
                    `INSERT INTO workspace_data (workspace_id, domain, payload, revision, updated_at, updated_by)
                     SELECT $1, $2, $3, 1, $4, $5 WHERE $6 = 0 OR EXISTS (SELECT 1 FROM workspace_data WHERE workspace_id = $1 AND domain = $2)
                     ON CONFLICT (workspace_id, domain) DO UPDATE
                     SET payload = excluded.payload,
                         revision = workspace_data.revision + 1,
                         updated_at = excluded.updated_at,
                         updated_by = excluded.updated_by
                     WHERE workspace_data.revision = $6
                     RETURNING revision`,
                    context.id, domain, payload, now, actorId, revision,
                    );
                    if (result) {
                        await replaceDomainMediaReferences(tx, context.id, domain, references, result.revision);
                        await execute(tx, "UPDATE workspaces SET updated_at = $1 WHERE id = $2", now, context.id);
                    }
                    return result;
                });
                if (!written) {
                    const [current, workspace] = await Promise.all([
                        queryOne<{ payload: string; revision: number; updated_at: Date; updated_by: string }>(db, "SELECT payload, revision, updated_at, updated_by FROM workspace_data WHERE workspace_id = $1 AND domain = $2", context.id, domain),
                        queryOne<{ data_restored_at: Date | null }>(db, "SELECT data_restored_at FROM workspaces WHERE id = $1", context.id),
                    ]);
                    return sendJson(res, 409, { error: "数据已被其他成员更新，请先刷新后处理冲突", domain, payload: current ? JSON.parse(current.payload) : null, revision: current?.revision || 0, updatedAt: current ? toIso(current.updated_at) : null, updatedBy: current?.updated_by || null, restoredAt: workspace?.data_restored_at ? toIso(workspace.data_restored_at) : null });
                }
                return sendJson(res, 200, { domain, payload: body.payload, revision: written.revision, updatedAt: now, updatedBy: actorId });
            }
            if (req.method === "GET") {
                const files = await queryMany<{ storage_key: string; remote_path: string; mime_type: string; bytes: string; created_at: Date; updated_at: Date }>(db, "SELECT storage_key, remote_path, mime_type, bytes, created_at, updated_at FROM media_files WHERE workspace_id = $1 ORDER BY updated_at DESC", context.id);
                return sendJson(res, 200, { files: files.map((file) => ({ storageKey: file.storage_key, remotePath: file.remote_path, mimeType: file.mime_type, bytes: Number(file.bytes), createdAt: toIso(file.created_at), updatedAt: toIso(file.updated_at) })) });
            }
            if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
            if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
            const body = await readJsonBody(req);
            const files = Array.isArray(body.files) ? body.files : [];
            if (files.length > 1000) return sendJson(res, 400, { error: "媒体索引条目过多" });
            const now = isoNow();
            await withWorkspaceWrite(context, async (tx) => {
                for (const item of files) {
                    const file = asRecord(item);
                    const storageKey = typeof file?.storageKey === "string" ? file.storageKey : "";
                    const remotePath = typeof file?.remotePath === "string" ? file.remotePath : "";
                    const mimeType = typeof file?.mimeType === "string" ? file.mimeType : "application/octet-stream";
                    const bytes = typeof file?.bytes === "number" ? file.bytes : -1;
                    if (!storageKey || !remotePath || bytes < 0 || !Number.isSafeInteger(bytes)) continue;
                    await execute(tx, "INSERT INTO media_files (workspace_id, storage_key, remote_path, mime_type, bytes, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT(workspace_id, storage_key) DO NOTHING", context.id, storageKey, remotePath, mimeType, bytes, now, now);
                }
            });
            return sendJson(res, 200, { saved: true });
        } catch (error) {
            if (error instanceof MediaReferenceError) return sendJson(res, 422, { error: error.message });
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("Workspace data request failed", error);
            return sendJson(res, 500, { error: "工作区数据服务暂时不可用" });
        }
    };
    return { name: "workspace-data", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

type WorkspacePromptRow = { id: string; workspace_id: string; workspace_name: string; title: string; prompt: string; description: string; tags: string; shared: boolean; created_at: Date; updated_at: Date; revision: string; has_image: string };
type PromptImageRow = { mime_type: string; image: Uint8Array };
const promptRowSql = "SELECT p.*, p.updated_at::text AS revision, w.name AS workspace_name, CASE WHEN i.prompt_id IS NULL THEN 0 ELSE 1 END AS has_image FROM workspace_prompts p JOIN workspaces w ON w.id = p.workspace_id LEFT JOIN workspace_prompt_images i ON i.prompt_id = p.id";

function promptExpectedRevision(value: unknown) {
    if (value === undefined) return null;
    if (typeof value !== "string" || !value) throw new RequestBodyError(400, "提示词版本无效");
    return value;
}

async function lockPromptForWrite(tx: SqlExecutor, workspaceId: string, id: string, expectedRevision: string | null) {
    const row = await queryOne<{ revision: string }>(tx, "SELECT updated_at::text AS revision FROM workspace_prompts WHERE id = $1 AND workspace_id = $2 FOR UPDATE", id, workspaceId);
    if (!row) throw new RequestBodyError(404, "提示词不存在或无权修改");
    if (expectedRevision !== null && row.revision !== expectedRevision) throw new RequestBodyError(409, "提示词已被修改，请重新读取后再试");
}

function promptImageData(value: unknown) {
    if (value === undefined || value === null || value === "") return null;
    const match = typeof value === "string" ? /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value) : null;
    if (!match) throw new RequestBodyError(400, "示例图格式无效");
    const image = Buffer.from(match[2], "base64");
    if (!image.length || image.length > maxMediaBytes) throw new RequestBodyError(413, "示例图过大或无效");
    return { mimeType: match[1], image };
}

function promptFields(value: unknown) {
    const body = asRecord(value);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    const description = typeof body?.description === "string" ? body.description.trim() : "";
    const tags = body?.tags === undefined ? [] : Array.isArray(body.tags) && body.tags.every((tag) => typeof tag === "string") ? body.tags.map((tag: string) => tag.trim()).filter(Boolean) : null;
    if (!title || !prompt || !tags) throw new RequestBodyError(400, "请填写标题和提示词，并检查标签格式");
    return { title, prompt, description, tags, image: promptImageData(body?.coverDataUrl), removeImage: body?.coverDataUrl === null };
}

async function readPromptsBody(req: IncomingMessage) {
    const raw = await readRequestBuffer(req, maxMediaBytes, "提示词文件过大");
    try { return JSON.parse(raw.toString("utf8")) as unknown; }
    catch { throw new RequestBodyError(400, "请求数据不是有效 JSON"); }
}

async function savePromptImage(db: SqlExecutor, id: string, image: ReturnType<typeof promptImageData>) {
    if (image) await execute(db, "INSERT INTO workspace_prompt_images (prompt_id, mime_type, image) VALUES ($1, $2, $3) ON CONFLICT(prompt_id) DO UPDATE SET mime_type = excluded.mime_type, image = excluded.image", id, image.mimeType, image.image);
}

function publicPrompt(row: WorkspacePromptRow) {
    return {
        id: row.id, workspaceId: row.workspace_id, workspaceName: row.workspace_name, revision: row.revision,
        title: row.title, prompt: row.prompt, description: row.description,
        tags: JSON.parse(row.tags) as string[], shared: row.shared,
        coverUrl: Number(row.has_image) ? `/api/prompts/image/${encodeURIComponent(row.id)}?workspaceId=${encodeURIComponent(row.workspace_id)}` : "",
        createdAt: toIso(row.created_at), updatedAt: toIso(row.updated_at),
    };
}

function workspacePromptsAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const pathname = new URL(req.url || "/", "http://localhost").pathname;
        const imageMatch = /^\/api\/prompts\/image\/([^/]+)$/.exec(pathname);
        const match = /^\/api\/prompts(?:\/([^/]+))?$/.exec(pathname);
        if (!match && !imageMatch) return next();
        res.setHeader("Cache-Control", "no-store");
        try {
            const db = await getPool();
            const user = (req as AuthenticatedRequest).infiniteCanvasUser;
            if (!user) return sendJson(res, 401, { error: "请先登录" });
            if (imageMatch && req.method === "GET") {
                const row = await queryOne<{ workspace_id: string; owner_user_id: string | null; shared: boolean; mime_type: string; image: Buffer }>(db, "SELECT p.workspace_id, w.owner_user_id, p.shared, i.mime_type, i.image FROM workspace_prompts p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_prompt_images i ON i.prompt_id = p.id WHERE p.id = $1", imageMatch[1]);
                if (!row) return sendJson(res, 404, { error: "示例图不存在" });
                if (!row.shared) {
                    if (workspaceIdFromRequest(req) !== row.workspace_id) return sendJson(res, 403, { error: "无权查看示例图" });
                    if (!user.isAdmin && !(await queryOne(db, "SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", row.workspace_id, user.id))) return sendJson(res, 403, { error: "无权查看示例图" });
                }
                res.setHeader("Content-Type", row.mime_type);
                res.setHeader("X-Content-Type-Options", "nosniff");
                return res.end(Buffer.from(row.image));
            }
            if (imageMatch) return sendJson(res, 405, { error: "Method not allowed" });
            if (!match) return next();
            const workspace = await workspaceContext(req);
            if (!workspace) return sendJson(res, 403, { error: "请先选择工作区" });
            const role = workspace.role;
            if (pathname === "/api/prompts/export" && req.method === "GET") {
                const rows = await queryMany<WorkspacePromptRow>(db, `${promptRowSql} WHERE p.workspace_id = $1 ORDER BY p.created_at`, workspace.id);
                const prompts = await Promise.all(rows.map(async (row) => {
                    const image = Number(row.has_image) ? await queryOne<PromptImageRow>(db, "SELECT mime_type, image FROM workspace_prompt_images WHERE prompt_id = $1", row.id) : null;
                    return { title: row.title, prompt: row.prompt, description: row.description, tags: JSON.parse(row.tags), ...(image ? { coverDataUrl: `data:${image.mime_type};base64,${Buffer.from(image.image).toString("base64")}` } : {}) };
                }));
                return sendJson(res, 200, { format: "infinite-canvas-prompts", version: 1, prompts });
            }
            if (pathname === "/api/prompts/import" && req.method === "POST") {
                if (role === "viewer") return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const body = await readPromptsBody(req);
                const source = Array.isArray(body) ? body : asRecord(body);
                const items = Array.isArray(source) ? source : source?.format === "infinite-canvas-prompts" && source.version === 1 && Array.isArray(source.prompts) ? source.prompts : null;
                if (!items) return sendJson(res, 400, { error: "不支持的提示词文件格式" });
                const prompts = items.map(promptFields);
                await withWorkspaceWrite(workspace, async (tx) => {
                    for (const item of prompts) {
                        const id = newId();
                        const now = isoNow();
                        await execute(tx, "INSERT INTO workspace_prompts (id, workspace_id, title, prompt, description, tags, shared, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $8)", id, workspace.id, item.title, item.prompt, item.description, JSON.stringify(item.tags), now, now);
                        await savePromptImage(tx, id, item.image);
                    }
                });
                return sendJson(res, 200, { imported: prompts.length });
            }
            if (!match[1] && req.method === "GET") {
                const rows = await queryMany<WorkspacePromptRow>(db, `${promptRowSql} WHERE p.workspace_id = $1 OR p.shared = TRUE ORDER BY p.updated_at DESC`, workspace.id);
                return sendJson(res, 200, { items: rows.map(publicPrompt) });
            }
            if (!match[1] && req.method === "POST") {
                if (role === "viewer") return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const body = asRecord(await readPromptsBody(req));
                const { title, prompt, description, tags, image } = promptFields(body);
                if (typeof body?.shared !== "boolean") return sendJson(res, 400, { error: "共享状态无效" });
                const id = newId();
                const now = isoNow();
                const row = await withWorkspaceWrite(workspace, async (tx) => {
                    await execute(tx, "INSERT INTO workspace_prompts (id, workspace_id, title, prompt, description, tags, shared, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", id, workspace.id, title, prompt, description, JSON.stringify(tags), body.shared, now, now);
                    await savePromptImage(tx, id, image);
                    return queryOne<WorkspacePromptRow>(tx, `${promptRowSql} WHERE p.id = $1`, id);
                });
                return sendJson(res, 201, { item: publicPrompt(row!) });
            }
            if (!match[1]) return sendJson(res, 405, { error: "Method not allowed" });
            const id = match[1];
            if (role === "viewer") return sendJson(res, 403, { error: "当前工作区为只读权限" });
            if (req.method === "DELETE") {
                const requestUrl = new URL(req.url || "/", "http://localhost");
                const expectedRevision = requestUrl.searchParams.has("expectedRevision") ? promptExpectedRevision(requestUrl.searchParams.get("expectedRevision")) : null;
                await withWorkspaceWrite(workspace, async (tx) => {
                    await lockPromptForWrite(tx, workspace.id, id, expectedRevision);
                    await execute(tx, "DELETE FROM workspace_prompts WHERE id = $1 AND workspace_id = $2", id, workspace.id);
                });
                return sendJson(res, 200, { ok: true });
            }
            if (req.method !== "PUT") return sendJson(res, 405, { error: "Method not allowed" });
            const body = asRecord(await readPromptsBody(req));
            const { title, prompt, description, tags, image, removeImage } = promptFields(body);
            if (typeof body?.shared !== "boolean") return sendJson(res, 400, { error: "共享状态无效" });
            const expectedRevision = promptExpectedRevision(body?.expectedRevision);
            const updated = await withWorkspaceWrite(workspace, async (tx) => {
                await lockPromptForWrite(tx, workspace.id, id, expectedRevision);
                await execute(tx, "UPDATE workspace_prompts SET title = $1, prompt = $2, description = $3, tags = $4, shared = $5, updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') WHERE id = $6 AND workspace_id = $7", title, prompt, description, JSON.stringify(tags), body.shared, id, workspace.id);
                if (removeImage) await execute(tx, "DELETE FROM workspace_prompt_images WHERE prompt_id = $1", id);
                await savePromptImage(tx, id, image);
                return queryOne<WorkspacePromptRow>(tx, `${promptRowSql} WHERE p.id = $1`, id);
            });
            return sendJson(res, 200, { item: publicPrompt(updated!) });
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("Workspace prompts request failed", error);
            return sendJson(res, 500, { error: "提示词服务暂时不可用" });
        }
    };
    return { name: "workspace-prompts", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function sharedAssetsFromPayload(payload: string) {
    const assets = asRecord(asRecord(JSON.parse(payload))?.state)?.assets;
    return Array.isArray(assets) ? assets.filter((asset) => asset?.shared === true && ["text", "image", "background", "material", "palette"].includes(asset.kind)) : [];
}

function sharedAssetMediaKey(asset: { kind: string; data?: { storageKey?: string } }) {
    return ["image", "background", "material"].includes(asset.kind) ? asset.data?.storageKey : undefined;
}

function workspaceAssetsSharing(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        const pathname = requestUrl.pathname;
        if (pathname !== "/api/assets/shared" && !pathname.startsWith("/api/assets/shared/")) return next();
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        try {
            if (!(req as AuthenticatedRequest).infiniteCanvasUser) return sendJson(res, 401, { error: "请先登录" });
            const db = await getPool();
            if (pathname === "/api/assets/shared") {
                if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
                const context = await workspaceContext(req, requestUrl);
                if (!context) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
                const rows = await queryMany<{ workspace_id: string; workspace_name: string; payload: string }>(db, "SELECT wd.workspace_id, w.name AS workspace_name, wd.payload FROM workspace_data wd JOIN workspaces w ON w.id = wd.workspace_id WHERE wd.domain = 'assets' AND wd.workspace_id <> $1 ORDER BY wd.updated_at DESC", context.id);
                const items = rows.flatMap((row) => sharedAssetsFromPayload(row.payload).map((asset) => {
                    const key = sharedAssetMediaKey(asset);
                    const url = key ? `/api/assets/shared/media/${encodeURIComponent(row.workspace_id)}/${encodeURIComponent(key)}` : undefined;
                    return { ...asset, shared: true, ownerWorkspaceId: row.workspace_id, ownerWorkspaceName: row.workspace_name,
                        ...(url ? { coverUrl: url, data: { ...asset.data, dataUrl: url } } : {}),
                    };
                }));
                return sendJson(res, 200, { items });
            }
            const copying = pathname === "/api/assets/shared/media/copy";
            const match = /^\/api\/assets\/shared\/media\/([^/]+)\/([^/]+)$/.exec(pathname);
            if (!copying && !match) return sendJson(res, 404, { error: "接口不存在" });
            if (copying ? req.method !== "POST" : req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "Method not allowed" });
            const context = copying ? await workspaceContext(req, requestUrl) : null;
            if (copying && (!context || !canWriteWorkspace(context))) return sendJson(res, 403, { error: "当前工作区无写入权限" });
            const body = copying ? await readJsonBody(req) : null;
            let sourceWorkspaceId: unknown;
            let key: unknown;
            try {
                sourceWorkspaceId = copying ? body?.sourceWorkspaceId : decodeURIComponent(match![1]);
                key = copying ? body?.storageKey : decodeURIComponent(match![2]);
            } catch { return sendJson(res, 400, { error: "素材媒体标识无效" }); }
            if (typeof sourceWorkspaceId !== "string" || !sourceWorkspaceId || typeof key !== "string" || !/^[a-z][a-z0-9-]*:[A-Za-z0-9_-]+$/.test(key)) return sendJson(res, 400, { error: "素材媒体标识无效" });
            const data = await queryOne<{ payload: string }>(db, "SELECT payload FROM workspace_data WHERE workspace_id = $1 AND domain = 'assets'", sourceWorkspaceId);
            if (!data || !sharedAssetsFromPayload(data.payload).some((asset) => sharedAssetMediaKey(asset) === key)) return sendJson(res, 403, { error: "素材未共享或已被删除" });
            const file = await queryOne<{ mime_type: string; bytes: number; object_version: string; content_sha256: string }>(db, "SELECT mime_type, bytes, object_version, content_sha256 FROM media_files WHERE workspace_id = $1 AND storage_key = $2", sourceWorkspaceId, key);
            if (!file) return sendJson(res, 404, { error: "媒体不存在" });
            const sourceObjectKey = mediaObjectKey(sourceWorkspaceId, key, file.object_version);
            if (copying) {
                const storageKey = `${key.split(":")[0]}:${randomUUID()}`;
                const objectVersion = randomUUID();
                const targetObjectKey = mediaObjectKey(context!.id, storageKey, objectVersion);
                const now = isoNow();
                await withMediaIntent(context!, storageKey, { operation: "copy", sourceKey: key, expectedBytes: Number(file.bytes), objectKey: targetObjectKey },
                    () => copyMediaObject(sourceObjectKey, targetObjectKey),
                    (tx) => execute(tx, "INSERT INTO media_files (workspace_id, storage_key, remote_path, mime_type, bytes, object_version, content_sha256, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", context!.id, storageKey, "", file.mime_type, file.bytes, objectVersion, file.content_sha256, now, now));
                return sendJson(res, 200, { storageKey, url: `/api/media/blob/${encodeURIComponent(storageKey)}?workspaceId=${encodeURIComponent(context!.id)}` });
            }
            if (req.method === "HEAD") {
                const details = await headMediaObject(sourceObjectKey);
                res.setHeader("Content-Length", details.contentLength ?? Number(file.bytes));
                res.setHeader("Content-Type", file.mime_type);
                return res.end();
            }
            const object = await getMediaObject(sourceObjectKey);
            res.setHeader("Content-Length", object.contentLength ?? Number(file.bytes));
            res.setHeader("Content-Type", file.mime_type);
            object.body.on("error", (error) => res.destroy(error));
            object.body.pipe(res);
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            if (isMissingObject(error)) return sendJson(res, 404, { error: "媒体不存在" });
            console.error("Shared assets request failed", error);
            return sendJson(res, 500, { error: "共享素材服务暂时不可用" });
        }
    };
    return { name: "workspace-assets-sharing", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function workspaceMediaStorage(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (requestUrl.pathname === "/api/media/agent-attachments") {
            res.setHeader("Cache-Control", "no-store");
            try {
                const context = await workspaceContext(req, requestUrl);
                if (!context) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
                if (req.method === "GET") return sendJson(res, 200, await readAgentAttachments(await getPool(), context.id));
                if (!["POST", "PATCH", "DELETE"].includes(req.method || "")) return sendJson(res, 405, { error: "Method not allowed" });
                if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const body = await readJsonBody(req);
                const manifest = await withWorkspaceWrite(context, async (tx) => {
                    const value = updateAgentAttachments(await readAgentAttachments(tx, context.id), req.method!, body);
                    await saveAgentAttachments(tx, context.id, context.userId, value);
                    return value;
                });
                return sendJson(res, 200, manifest);
            } catch (error) {
                if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
                if (error instanceof AgentAttachmentError || error instanceof SyntaxError) return sendJson(res, 422, { error: "Agent 附件清单无效或归属冲突，未覆盖原数据" });
                console.error("Agent attachment persistence failed", error);
                return sendJson(res, 503, { error: "Agent 附件清单保存失败，原数据未变更" });
            }
        }
        if (requestUrl.pathname === "/api/media/gc/dry-run") {
            res.setHeader("Cache-Control", "no-store");
            try {
                const context = await workspaceContext(req, requestUrl);
                if (!context || context.role !== "owner") return sendJson(res, 403, { error: "仅工作区所有者可以执行媒体扫描" });
                if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
                return sendJson(res, 200, await runMediaGcDryRun(context.id));
            } catch (error) {
                console.error("Media dry-run failed", error);
                return sendJson(res, 503, { error: "媒体扫描失败，未删除任何对象" });
            }
        }
        const match = /^\/api\/media\/blob\/([^/]+)(\/copy)?$/.exec(requestUrl.pathname);
        if (!match) return next();
        let key: string;
        try { key = decodeURIComponent(match[1]); } catch { return sendJson(res, 400, { error: "媒体标识无效" }); }
        if (!/^[a-z][a-z0-9-]*:[A-Za-z0-9_-]+$/.test(key)) return sendJson(res, 400, { error: "媒体标识无效" });
        try {
            const context = await workspaceContext(req, requestUrl);
            if (!context) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
            const db = await getPool();
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (match[2]) {
                if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
                if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
                const source = await queryOne<{ mime_type: string; bytes: number; object_version: string; content_sha256: string }>(db, "SELECT mime_type, bytes, object_version, content_sha256 FROM media_files WHERE workspace_id = $1 AND storage_key = $2", context.id, key);
                if (!source) return sendJson(res, 404, { error: "媒体不存在" });
                const storageKey = `${key.split(":")[0]}:${randomUUID()}`;
                const objectVersion = randomUUID();
                const targetObjectKey = mediaObjectKey(context.id, storageKey, objectVersion);
                const now = isoNow();
                try { await withMediaIntent(context, storageKey, { operation: "copy", sourceKey: key, expectedBytes: Number(source.bytes), objectKey: targetObjectKey },
                    () => copyMediaObject(mediaObjectKey(context.id, key, source.object_version), targetObjectKey),
                    (tx) => execute(tx, "INSERT INTO media_files (workspace_id, storage_key, remote_path, mime_type, bytes, object_version, content_sha256, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", context.id, storageKey, "", source.mime_type, source.bytes, objectVersion, source.content_sha256, now, now)); }
                catch (error) { if (isMissingObject(error)) return sendJson(res, 404, { error: "媒体不存在" }); throw error; }
                return sendJson(res, 200, { storageKey });
            }
            if (req.method === "GET" || req.method === "HEAD") {
                const file = await queryOne<{ mime_type: string; object_version: string; content_sha256: string }>(db, "SELECT mime_type, object_version, content_sha256 FROM media_files WHERE workspace_id = $1 AND storage_key = $2", context.id, key);
                if (!file) return sendJson(res, 404, { error: "媒体不存在" });
                // 媒体按工作区隔离：缓存键必须包含工作区头，内容稳定时允许浏览器短时复用并 304 校验。
                res.setHeader("Cache-Control", "private, max-age=300");
                res.setHeader("Vary", "x-infinite-canvas-workspace");
                const etag = `"${file.content_sha256 || file.object_version}"`;
                res.setHeader("ETag", etag);
                const ifNoneMatch = req.headers["if-none-match"];
                if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").some((value) => value.trim() === etag || value.trim() === `W/${etag}`)) {
                    res.statusCode = 304;
                    return res.end();
                }
                const objectKey = mediaObjectKey(context.id, key, file.object_version);
                try {
                    // HEAD 只取对象元数据，GET 才拉取对象体，避免重复下载。
                    if (req.method === "HEAD") {
                        const details = await headMediaObject(objectKey);
                        if (details.contentLength !== undefined) res.setHeader("Content-Length", details.contentLength);
                        res.setHeader("Content-Type", file.mime_type);
                        return res.end();
                    }
                    const object = await getMediaObject(objectKey);
                    if (object.contentLength !== undefined) res.setHeader("Content-Length", object.contentLength);
                    res.setHeader("Content-Type", file.mime_type);
                    object.body.on("error", (error) => res.destroy(error));
                    object.body.pipe(res);
                    return;
                } catch (error) {
                    if (isMissingObject(error)) return sendJson(res, 404, { error: "媒体不存在" });
                    throw error;
                }
            }
            if (req.method !== "PUT") return sendJson(res, 405, { error: "Method not allowed" });
            if (!canWriteWorkspace(context)) return sendJson(res, 403, { error: "当前工作区为只读权限" });
            const declaredLength = Number(req.headers["content-length"] || 0);
            if (declaredLength > maxMediaBytes) return sendJson(res, 413, { error: "媒体超过 100 MB，未能保存" });
            let receivedBytes = 0;
            const limit = new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                    receivedBytes += chunk.length;
                    // 声明长度缺失时仍以实际字节数兜底，超限即中断上传。
                    if (receivedBytes > maxMediaBytes) return callback(new RequestBodyError(413, "媒体超过 100 MB，未能保存"));
                    callback(null, chunk);
                },
            });
            // 请求流直接上传到对象存储，不再落本地临时文件；显式传 ContentLength 以免 chunked 编码导致签名失败。
            const now = isoNow();
            const objectVersion = randomUUID();
            const objectKey = mediaObjectKey(context.id, key, objectVersion);
            const contentHash = createHash("sha256");
            const hasher = new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                    contentHash.update(chunk);
                    callback(null, chunk);
                },
            });
            const mimeType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "application/octet-stream";
            await withMediaIntent(context, key, { operation: "upload", expectedBytes: declaredLength || null, objectKey },
            () => putMediaStream(objectKey, req.pipe(limit).pipe(hasher), mimeType, declaredLength || undefined), async (tx) => {
                await execute(tx, "INSERT INTO media_files (workspace_id, storage_key, remote_path, mime_type, bytes, object_version, content_sha256, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT(workspace_id, storage_key) DO UPDATE SET remote_path = excluded.remote_path, mime_type = excluded.mime_type, bytes = excluded.bytes, object_version = excluded.object_version, content_sha256 = excluded.content_sha256, updated_at = excluded.updated_at", context.id, key, "", mimeType, receivedBytes, objectVersion, contentHash.digest("hex"), now, now);
                await execute(tx, "UPDATE media_files SET lifecycle_state = 'ready', last_referenced_at = now() WHERE workspace_id = $1 AND storage_key = $2 AND EXISTS (SELECT 1 FROM media_references WHERE workspace_id = $1 AND storage_key = $2)", context.id, key);
            });
            return sendJson(res, 200, { saved: true });
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("Workspace media request failed", error);
            return sendJson(res, 500, { error: "媒体存储失败" });
        }
    };
    return { name: "workspace-media-storage", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function workspaceAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (!requestUrl.pathname.startsWith("/api/workspaces")) return next();
        res.setHeader("Cache-Control", "no-store");
        try {
            const db = await getPool();
            const user = (req as AuthenticatedRequest).infiniteCanvasUser;
            if (!user) return sendJson(res, 401, { error: "请先登录" });
            if (requestUrl.pathname === "/api/workspaces/summaries" && req.method === "GET") {
                const rows = await queryMany<{ workspace_id: string; payload: string | null }>(db, "SELECT w.id AS workspace_id, d.payload FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id LEFT JOIN workspace_data d ON d.workspace_id = w.id AND d.domain = 'canvas' WHERE m.user_id = $1", user.id);
                const summaries = Object.fromEntries(rows.map((row) => [row.workspace_id, summarizeWorkspaceCanvas(row.payload)]));
                return sendJson(res, 200, { summaries });
            }
            if (requestUrl.pathname === "/api/workspaces" && req.method === "GET") {
                return sendJson(res, 200, { workspaces: await listUserWorkspaces(db, user.id) });
            }
            if (requestUrl.pathname === "/api/workspaces" && req.method === "POST") {
                const body = await readJsonBody(req);
                const name = typeof body.name === "string" ? body.name.trim() : "";
                if (!name || name.length > 80) return sendJson(res, 400, { error: "工作区名称无效" });
                const now = isoNow();
                const id = newId();
                await withTransaction(async (tx) => {
                    await execute(tx, "INSERT INTO workspaces (id, name, owner_user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5)", id, name, user.id, now, now);
                    await execute(tx, "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', $3)", id, user.id, now);
                });
                return sendJson(res, 201, { workspace: { id, name, role: "owner", createdAt: now } });
            }
            return sendJson(res, 405, { error: "Method not allowed" });
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("Workspace request failed", error);
            return sendJson(res, 500, { error: "工作区服务暂时不可用" });
        }
    };
    return { name: "workspace-access", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function summarizeWorkspaceCanvas(payload: string | null) {
    if (!payload) return { canvasCount: 0, folderCount: 0, recentCanvasTitle: null };
    try {
        const state = (JSON.parse(payload) as { state?: { projects?: unknown; folders?: unknown } }).state;
        const projects = state?.projects;
        const folders = state?.folders;
        if (!Array.isArray(projects) || (folders !== undefined && !Array.isArray(folders))) return null;
        const latest = projects.reduce<(typeof projects)[number] | null>((recent, project) =>
            typeof project.updatedAt === "string" && (!recent || project.updatedAt > String(recent.updatedAt)) ? project : recent, null);
        return { canvasCount: projects.length, folderCount: Array.isArray(folders) ? folders.length : 0, recentCanvasTitle: typeof latest?.title === "string" ? latest.title : null };
    } catch {
        return null;
    }
}

function userPreferencesAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (requestUrl.pathname !== "/api/preferences") return next();
        res.setHeader("Cache-Control", "no-store");
        const user = (req as AuthenticatedRequest).infiniteCanvasUser;
        if (!user) return sendJson(res, 401, { error: "请先登录" });
        try {
            const db = await getPool();
            if (req.method === "GET") return sendJson(res, 200, { preferences: await readUserPreferences(db, user.id) });
            if (req.method === "PUT") {
                const body = await readJsonBody(req);
                const preferences = normalizeUserPreferences(asRecord(body)?.preferences);
                if (!preferences) return sendJson(res, 400, { error: "个人偏好格式不正确" });
                await saveUserPreferences(db, user.id, preferences);
                return sendJson(res, 200, { saved: true });
            }
            res.setHeader("Allow", "GET, PUT");
            return sendJson(res, 405, { error: "Method not allowed" });
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("User preferences request failed", error);
            return sendJson(res, 500, { error: "个人偏好服务暂时不可用" });
        }
    };
    return { name: "user-preferences", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function adminAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (!requestUrl.pathname.startsWith("/api/admin")) return next();
        res.setHeader("Cache-Control", "no-store");
        const user = (req as AuthenticatedRequest).infiniteCanvasUser;
        if (!user) return sendJson(res, 401, { error: "请先登录" });
        if (!user.isAdmin) return sendJson(res, 403, { error: "仅管理员可以访问" });
        try {
            const db = await getPool();
            if (requestUrl.pathname === "/api/admin/registration" && req.method === "GET") return sendJson(res, 200, redactRegistrationConfig(await readRegistrationConfig(db)));
            if (requestUrl.pathname === "/api/admin/registration" && req.method === "PUT") return sendJson(res, 200, await saveRegistrationConfig(await readJsonBody(req)));
            if (requestUrl.pathname === "/api/admin/registration/smtp-test" && req.method === "POST") { await verifyRegistrationSmtp(); return sendJson(res, 200, { ok: true }); }
            if (requestUrl.pathname === "/api/admin/overview" && req.method === "GET") {
                const users = await queryMany<{ id: string; username: string; display_name: string; email: string | null; is_admin: boolean; created_at: Date; workspace_count: number }>(
                    db,
                    `SELECT u.id, u.username, u.display_name, u.email, u.is_admin, u.created_at,
                        (SELECT COUNT(*) FROM workspace_members m WHERE m.user_id = u.id)::int AS workspace_count
                     FROM users u ORDER BY u.created_at, u.id`,
                );
                const workspaces = await queryMany<{
                    id: string; name: string; owner_username: string | null; owner_display_name: string | null;
                    created_at: Date; activity_at: Date; member_count: number; canvas_payload: string | null;
                    data_bytes: string; media_bytes: string; prompt_image_bytes: string; admin_role: WorkspaceContext["role"] | null;
                }>(
                    db,
                    `SELECT w.id, w.name, owner.username AS owner_username, owner.display_name AS owner_display_name,
                        w.created_at,
                        GREATEST(w.updated_at,
                            COALESCE((SELECT MAX(d.updated_at) FROM workspace_data d WHERE d.workspace_id = w.id), w.updated_at),
                            COALESCE((SELECT MAX(f.updated_at) FROM media_files f WHERE f.workspace_id = w.id), w.updated_at),
                            COALESCE((SELECT MAX(p.updated_at) FROM workspace_prompts p WHERE p.workspace_id = w.id), w.updated_at)
                        ) AS activity_at,
                        (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id)::int AS member_count,
                        (SELECT d.payload FROM workspace_data d WHERE d.workspace_id = w.id AND d.domain = 'canvas') AS canvas_payload,
                        (SELECT COALESCE(SUM(octet_length(d.payload)), 0) FROM workspace_data d WHERE d.workspace_id = w.id)::bigint AS data_bytes,
                        (SELECT COALESCE(SUM(f.bytes), 0) FROM media_files f WHERE f.workspace_id = w.id)::bigint AS media_bytes,
                        (SELECT COALESCE(SUM(octet_length(i.image)), 0) FROM workspace_prompts p JOIN workspace_prompt_images i ON i.prompt_id = p.id WHERE p.workspace_id = w.id)::bigint AS prompt_image_bytes,
                        current_member.role AS admin_role
                     FROM workspaces w
                     LEFT JOIN users owner ON owner.id = w.owner_user_id
                     LEFT JOIN workspace_members current_member ON current_member.workspace_id = w.id AND current_member.user_id = $1
                     ORDER BY activity_at DESC, w.id`,
                    user.id,
                );
                const workspaceItems = workspaces.map((row) => {
                    const summary = summarizeWorkspaceCanvas(row.canvas_payload) || { canvasCount: 0, folderCount: 0, recentCanvasTitle: null };
                    return {
                        id: row.id, name: row.name, createdAt: toIso(row.created_at), updatedAt: toIso(row.activity_at),
                        owner: row.owner_username ? { username: row.owner_username, displayName: row.owner_display_name || row.owner_username } : null,
                        role: row.admin_role || "viewer", memberCount: Number(row.member_count),
                        canvasCount: summary.canvasCount, folderCount: summary.folderCount, recentCanvasTitle: summary.recentCanvasTitle,
                        dataBytes: Number(row.data_bytes) + Number(row.prompt_image_bytes), mediaBytes: Number(row.media_bytes),
                    };
                });
                return sendJson(res, 200, {
                    users: users.map((row) => ({ id: row.id, username: row.username, displayName: row.display_name, email: row.email, isAdmin: row.is_admin, envAdmin: isConfiguredAdmin(row.username), workspaceCount: Number(row.workspace_count), createdAt: toIso(row.created_at) })),
                    workspaces: workspaceItems,
                    totals: {
                        users: users.length,
                        admins: users.filter((row) => row.is_admin).length,
                        workspaces: workspaceItems.length,
                        canvases: workspaceItems.reduce((total, item) => total + item.canvasCount, 0),
                        dataBytes: workspaceItems.reduce((total, item) => total + item.dataBytes, 0),
                        mediaBytes: workspaceItems.reduce((total, item) => total + item.mediaBytes, 0),
                    },
                });
            }
            const workspaceMatch = /^\/api\/admin\/workspaces\/([^/]+)$/.exec(requestUrl.pathname);
            if (workspaceMatch && req.method === "GET") {
                const row = await queryOne<{ id: string; name: string; role: WorkspaceContext["role"] | null; created_at: Date }>(
                    db,
                    `SELECT w.id, w.name, m.role, w.created_at FROM workspaces w
                     LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = $2
                     WHERE w.id = $1`,
                    workspaceMatch[1],
                    user.id,
                );
                if (!row) return sendJson(res, 404, { error: "工作区不存在" });
                return sendJson(res, 200, { workspace: { id: row.id, name: row.name, role: row.role || "viewer", createdAt: toIso(row.created_at) } });
            }
            const userMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(requestUrl.pathname);
            if (userMatch && req.method === "PATCH") {
                const body = await readJsonBody(req);
                if (typeof body.isAdmin !== "boolean") return sendJson(res, 400, { error: "管理员状态无效" });
                const targetUserId = userMatch[1];
                const nextIsAdmin = body.isAdmin;
                const outcome = await withTransaction<{ status: number; error: string; user: { id: string; username: string; displayName: string; isAdmin: boolean; createdAt: string } | null }>(async (tx) => {
                    await execute(tx, "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", "infinite-canvas:admin-change");
                    const target = await queryOne<{ id: string; username: string; display_name: string; is_admin: boolean; created_at: Date }>(tx, "SELECT id, username, display_name, is_admin, created_at FROM users WHERE id = $1", targetUserId);
                    if (!target) return { status: 404, error: "用户不存在", user: null };
                    if (!nextIsAdmin && target.is_admin) {
                        if (isConfiguredAdmin(target.username)) return { status: 409, error: "该管理员由环境变量指定，不能在此撤销", user: null };
                        const admins = await queryOne<{ count: number }>(tx, "SELECT COUNT(*)::int AS count FROM users WHERE is_admin");
                        if (!admins || admins.count <= 1) return { status: 409, error: "至少需要保留一名管理员", user: null };
                    }
                    await execute(tx, "UPDATE users SET is_admin = $1 WHERE id = $2", nextIsAdmin, target.id);
                    return { status: 200, error: "", user: { id: target.id, username: target.username, displayName: target.display_name, isAdmin: nextIsAdmin, createdAt: toIso(target.created_at) } };
                });
                if (!outcome.user) return sendJson(res, outcome.status, { error: outcome.error });
                return sendJson(res, 200, { user: outcome.user });
            }
            return sendJson(res, 405, { error: "Method not allowed" });
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            if (error instanceof RegistrationError) return sendJson(res, error.status, { error: error.message });
            console.error("Admin request failed", error);
            return sendJson(res, 500, { error: "管理服务暂时不可用" });
        }
    };
    return { name: "admin-access", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function systemBackupAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (!requestUrl.pathname.startsWith("/api/admin/backup")) return next();
        res.setHeader("Cache-Control", "no-store");
        const user = (req as AuthenticatedRequest).infiniteCanvasUser;
        if (!user) return sendJson(res, 401, { error: "请先登录" });
        if (!user.isAdmin) return sendJson(res, 403, { error: "仅管理员可以访问" });
        try {
            if (requestUrl.pathname === "/api/admin/backup/status" && req.method === "GET") return sendJson(res, 200, await getBackupStatus());
            if (requestUrl.pathname === "/api/admin/backup/settings" && req.method === "PUT") return sendJson(res, 200, await saveBackupSettings(await readJsonBody(req)));
            if (requestUrl.pathname === "/api/admin/backup/test" && req.method === "POST") { await testBackupConnection(); return sendJson(res, 200, { ok: true }); }
            if (requestUrl.pathname === "/api/admin/backup/run" && req.method === "POST") return sendJson(res, 202, { runId: await startBackupTask(user.id, "manual") });
            if (requestUrl.pathname === "/api/admin/backup/snapshots" && req.method === "GET") return sendJson(res, 200, { items: await listBackupSnapshots() });
            const snapshot = /^\/api\/admin\/backup\/snapshots\/(snapshots|safety)\/([^/]+)$/.exec(requestUrl.pathname);
            if (snapshot && req.method === "GET") return sendJson(res, 200, await readBackupManifest(readServerWebdavConfig(), snapshot[1] as "snapshots" | "safety", decodeURIComponent(snapshot[2])));
            if (requestUrl.pathname === "/api/admin/backup/runs" && req.method === "GET") return sendJson(res, 200, { items: await listBackupRuns() });
            if (requestUrl.pathname === "/api/admin/backup/cancel" && req.method === "POST") return sendJson(res, 200, { cancelled: cancelBackupTask() });
            const blockers = /^\/api\/admin\/backup\/workspaces\/([^/]+)\/blockers$/.exec(requestUrl.pathname);
            if (blockers && req.method === "GET") return sendJson(res, 200, { items: await getWorkspaceBlockers(decodeURIComponent(blockers[1])) });
            const release = /^\/api\/admin\/backup\/workspaces\/([^/]+)\/release-intents$/.exec(requestUrl.pathname);
            if (release && req.method === "POST") {
                const body = await readJsonBody(req);
                const intentIds = Array.isArray(body.intentIds) ? body.intentIds.filter((id): id is string => typeof id === "string") : [];
                return sendJson(res, 200, { released: await releaseStaleIntents(decodeURIComponent(release[1]), intentIds) });
            }
            if (requestUrl.pathname === "/api/admin/backup/restore" && req.method === "POST") {
                const body = await readJsonBody(req);
                const snapshotId = typeof body.snapshotId === "string" ? body.snapshotId : "";
                const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
                const source = body.source === "safety" ? "safety" : "snapshots";
                if (!snapshotId || !workspaceId) return sendJson(res, 400, { error: "请选择备份和工作区" });
                return sendJson(res, 202, { runId: await startRestoreTask(user.id, snapshotId, workspaceId, source) });
            }
            return sendJson(res, 405, { error: "Method not allowed" });
        } catch (error) {
            if (error instanceof SystemBackupError) return sendJson(res, error.status, { error: error.message });
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            console.error("System backup request failed", error);
            return sendJson(res, 500, { error: error instanceof Error ? error.message : "备份服务暂时不可用" });
        }
    };
    return {
        name: "system-backup-access",
        configureServer(server) {
            server.middlewares.use(middleware);
            server.httpServer?.once("close", stopSystemBackup);
            void initializeSystemBackup();
        },
        configurePreviewServer(server) {
            server.middlewares.use(middleware);
            server.httpServer?.once("close", stopSystemBackup);
            void initializeSystemBackup();
        },
    };
}

function ipMatchesNetwork(address: string, network: string) {
    if (!network.includes("/")) return address === normalizeIp(network);
    const [base, prefixText] = network.split("/");
    const prefix = Number(prefixText);
    if (isIP(address) !== 4 || isIP(base) !== 4 || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (ipv4Number(address) & mask) === (ipv4Number(base) & mask);
}

function ipv4Number(value: string) {
    return value.split(".").reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0);
}

function serverConfigStorage(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        const runtime = requestUrl.pathname === "/api/config/runtime";
        if (requestUrl.pathname !== "/api/config" && !runtime) return next();

        res.setHeader("Cache-Control", "no-store");
        const user = (req as AuthenticatedRequest).infiniteCanvasUser;
        if (!user) return sendJson(res, 401, { error: "请先登录" });
        if (!runtime && !user.isAdmin) return sendJson(res, 403, { error: "仅管理员可以查看或修改配置" });
        if (runtime) {
            if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
            try {
                const config = JSON.parse(await readFile(serverConfigPath, "utf8"));
                if (!isServerConfig(config)) return sendJson(res, 500, { error: "Stored configuration is invalid" });
                return sendJson(res, 200, runtimeServerConfig(config));
            } catch (error) {
                if (isFileSystemError(error, "ENOENT")) {
                    res.statusCode = 204;
                    return res.end();
                }
                console.error("Runtime configuration read failed", error);
                return sendJson(res, 500, { error: "Configuration read failed" });
            }
        }

        if (req.method === "GET") {
            try {
                const config = JSON.parse(await readFile(serverConfigPath, "utf8"));
                if (!isServerConfig(config)) return sendJson(res, 500, { error: "Stored configuration is invalid" });
                return sendJson(res, 200, redactServerSecrets(config));
            } catch (error) {
                if (isFileSystemError(error, "ENOENT")) {
                    res.statusCode = 204;
                    return res.end();
                }
                console.error("Server configuration read failed", error);
                return sendJson(res, 500, { error: "Configuration read failed" });
            }
        }

        if (req.method === "PUT") {
            try {
                const config = JSON.parse(await readRequestBody(req));
                if (!isServerConfig(config)) return sendJson(res, 400, { error: "Invalid configuration" });
                const stored = await readStoredServerConfig();
                await writeServerConfig(mergeServerSecrets(config, stored));
                return sendJson(res, 200, { saved: true });
            } catch (error) {
                if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
                if (error instanceof SyntaxError) return sendJson(res, 400, { error: "Invalid JSON" });
                console.error("Server configuration write failed", error);
                return sendJson(res, 500, { error: "Configuration write failed" });
            }
        }

        res.setHeader("Allow", "GET, PUT");
        return sendJson(res, 405, { error: "Method not allowed" });
    };

    return {
        name: "server-config-storage",
        configureServer(server) {
            server.middlewares.use(middleware);
        },
        configurePreviewServer(server) {
            server.middlewares.use(middleware);
        },
    };
}

function modelStatisticsAccess(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const url = new URL(req.url || "/", "http://localhost");
        if (url.pathname !== "/api/model-statistics") return next();
        res.setHeader("Cache-Control", "no-store");
        if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
        const user = (req as AuthenticatedRequest).infiniteCanvasUser;
        if (!user) return sendJson(res, 401, { error: "请先登录" });
        if (!user?.isAdmin) return sendJson(res, 403, { error: "仅管理员可查看模型统计" });
        try {
            const workspace = await workspaceContext(req, url);
            if (!workspace) return sendJson(res, 403, { error: "工作区不存在或无权访问" });
            const from = url.searchParams.get("from") || "";
            const to = url.searchParams.get("to") || "";
            if (!/^\d{4}-\d\d-\d\dT/.test(from) || !/^\d{4}-\d\d-\d\dT/.test(to) || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || Date.parse(from) >= Date.parse(to)) return sendJson(res, 400, { error: "日期范围无效" });
            return sendJson(res, 200, await readModelStatistics(workspace.id, from, to));
        } catch (error) {
            console.error("Model statistics read failed", error);
            return sendJson(res, 500, { error: "模型统计读取失败" });
        }
    };
    return { name: "model-statistics", configureServer(server) { server.middlewares.use(middleware); }, configurePreviewServer(server) { server.middlewares.use(middleware); } };
}

function aiProviderProxy(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (requestUrl.pathname !== aiProxyPath && !requestUrl.pathname.startsWith(`${aiProxyPath}/`)) return next();
        if (!req.method || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return sendJson(res, 405, { error: "Method not allowed" });

        const parts = requestUrl.pathname.slice(`${aiProxyPath}/`.length).split("/");
        let channelId: string;
        let providerPath: string;
        try {
            channelId = decodeURIComponent(parts.shift() || "");
            providerPath = decodeURIComponent(`/${parts.join("/")}`) || "/";
        } catch {
            return sendJson(res, 400, { error: "Invalid AI request" });
        }
        if (!channelId || providerPath.includes("..") || providerPath.includes("\\") || !providerPath.startsWith("/")) return sendJson(res, 400, { error: "Invalid AI request" });

        const requestId = randomUUID();
        const started = Date.now();
        const userId = (req as AuthenticatedRequest).infiniteCanvasUser?.id;
        if (!userId) return sendJson(res, 401, { error: "请先登录" });
        let call: Omit<ModelCallStatistic, "createdAt"> | undefined;
        let usage: ReturnType<typeof collectProviderUsage> | undefined;
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once("close", onClose);
        res.setHeader("X-Request-ID", requestId);
        try {
            const stored = await readStoredServerConfig();
            const channel = findStoredChannel(stored, channelId);
            if (!channel) return sendJson(res, 404, { error: "AI channel not found" });
            const apiKey = typeof channel.apiKey === "string" ? channel.apiKey : "";
            const baseUrl = typeof channel.baseUrl === "string" ? channel.baseUrl : "";
            if (!apiKey || !baseUrl) { res.setHeader("X-Infinite-Canvas-Ai-Failure", "configuration"); return sendJson(res, 503, { error: "AI channel is not configured" }); }
            const providerBase = new URL(`${providerBaseUrl(baseUrl, channel.apiFormat)}/`);
            const target = new URL(providerPath.replace(/^\/+/, ""), providerBase);
            if (target.origin !== providerBase.origin || !target.pathname.startsWith(providerBase.pathname)) return sendJson(res, 403, { error: "AI endpoint is not allowed" });
            const normalizedProviderPath = `/${target.pathname.slice(providerBase.pathname.length)}`;
            if ((channel.apiFormat === "openai" || channel.apiFormat === "ark") && channel.textProtocol === "anthropic"
                ? !/^\/(?:messages|models)(?:\/|$)/.test(normalizedProviderPath)
                : !isAllowedAiProviderPath(channel.apiFormat, normalizedProviderPath, req.method || "GET")) return sendJson(res, 403, { error: "AI endpoint is not allowed" });
            target.search = requestUrl.search;
            const body = req.method === "GET" || req.method === "DELETE" ? undefined : await readRequestBuffer(req, maxAiRequestBytes, "AI request is too large");
            if (req.method === "POST") {
                let fields: Record<string, unknown> = {};
                if (typeof req.headers["content-type"] === "string" && req.headers["content-type"].includes("application/json") && body) {
                    try { fields = asRecord(JSON.parse(body.toString("utf8"))) || {}; } catch { /* Provider validates the request. */ }
                }
                const modalities = asRecord(fields.generationConfig)?.responseModalities;
                const kind = normalizedProviderPath.startsWith("/images/") || normalizedProviderPath === "/model/generateImage" || Array.isArray(modalities) && modalities.includes("IMAGE") ? "image"
                    : normalizedProviderPath.startsWith("/video") || normalizedProviderPath.startsWith("/contents/generations/tasks") || normalizedProviderPath.includes(":predictLongRunning") ? "video"
                    : normalizedProviderPath.startsWith("/audio/") ? "audio" : "text";
                const pathModel = /\/models\/([^/:]+):/.exec(normalizedProviderPath)?.[1];
                const requestedModel = typeof fields.model === "string" ? fields.model : pathModel;
                const configuredModels = Array.isArray(channel.models) ? channel.models.map(asRecord) : [];
                const model = requestedModel && configuredModels.some((item) => item?.name === requestedModel) ? requestedModel : "";
                call = { id: requestId, channelId, model, kind, status: "uncertain", elapsedMs: 0, inputTokens: null, outputTokens: null };
            }
            const headers = new Headers();
            const contentType = req.headers["content-type"];
            if (typeof contentType === "string") headers.set("content-type", contentType);
            if ((channel.apiFormat === "openai" || channel.apiFormat === "ark") && channel.textProtocol === "anthropic") {
                headers.set("x-api-key", apiKey);
                headers.set("anthropic-version", "2023-06-01");
            } else if (channel.apiFormat === "gemini") headers.set("x-goog-api-key", apiKey);
            else headers.set("authorization", `Bearer ${apiKey}`);
            const upstream = await fetch(target, { method: req.method, headers, body, redirect: "error", signal: controller.signal });
            res.statusCode = upstream.status;
            copyProxyHeaders(upstream.headers, res);
            if (call) {
                call.status = upstream.ok ? "success" : "failed";
                const responseType = upstream.headers.get("content-type") || "";
                if (call.kind === "text" && (responseType.includes("json") || responseType.includes("text/event-stream"))) usage = collectProviderUsage(responseType);
            }
            if (!upstream.body) return res.end();
            await forwardAiResponse(upstream, res, usage?.observe);
            return;
        } catch (error) {
            if (error instanceof RequestBodyError) return sendJson(res, error.status, { error: error.message });
            const failure = error as { name?: string; code?: string; cause?: { code?: string } };
            console.error("AI provider proxy failed", { requestId, elapsedMs: Date.now() - started, name: failure?.name, code: failure?.cause?.code || failure?.code, headersSent: res.headersSent });
            return failAiResponse(res);
        } finally {
            res.off("close", onClose);
            if (call) {
                const tokens = usage?.result();
                await recordModelCall({ ...call, status: tokens?.failed ? "failed" : res.writableFinished && (!tokens || tokens.terminal || call.status === "failed") ? call.status : "uncertain", elapsedMs: Date.now() - started, inputTokens: tokens?.inputTokens ?? null, outputTokens: tokens?.outputTokens ?? null }, userId)
                    .catch((error) => console.error("Model statistics write failed", { requestId, error }));
            }
        }
    };
    return {
        name: "ai-provider-proxy",
        configureServer(server) {
            server.middlewares.use(middleware);
        },
        configurePreviewServer(server) {
            server.middlewares.use(middleware);
        },
    };
}

function promptSourceProxy(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const match = /^\/api\/prompt-source\/([^/]+)$/.exec(new URL(req.url || "/", "http://localhost").pathname);
        if (!match) return next();
        if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
        try {
            const stored = asRecord(await readStoredServerConfig());
            const sources = asRecord(stored?.promptSources)?.sources;
            const source = Array.isArray(sources) ? sources.map(asRecord).find((item) => item?.id === decodeURIComponent(match[1])) : null;
            if (typeof source?.url !== "string") return sendJson(res, 404, { error: "提示词来源不存在" });
            const target = new URL(source.url);
            const address = await publicHttpsAddress(target);
            res.setHeader("Cache-Control", "no-store");
            const upstream = httpsRequest(target, {
                headers: { Accept: "application/json" },
                autoSelectFamily: false,
                lookup: (_hostname, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family),
            } as HttpsRequestOptions & { autoSelectFamily?: boolean }, (response) => {
                if ((response.statusCode || 0) >= 300 && (response.statusCode || 0) < 400) {
                    response.resume();
                    return sendJson(res, 502, { error: "提示词来源不允许重定向" });
                }
                res.statusCode = response.statusCode || 502;
                res.setHeader("Content-Type", "application/json; charset=utf-8");
                response.on("error", (error) => res.destroy(error));
                response.pipe(res);
            });
            upstream.on("error", (error) => {
                console.error("Prompt source request failed", error);
                if (!res.headersSent) return sendJson(res, 502, { error: "提示词来源请求失败" });
                res.destroy(error);
            });
            res.on("close", () => upstream.destroy());
            upstream.end();
        } catch (error) {
            console.error("Prompt source proxy failed", error);
            return sendJson(res, 502, { error: error instanceof Error ? error.message : "提示词来源请求失败" });
        }
    };
    return { name: "prompt-source-proxy", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function remoteMediaProxy(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (requestUrl.pathname !== "/api/remote-media") return next();
        if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
        const controller = new AbortController();
        const onClose = () => controller.abort();
        res.once("close", onClose);
        try {
            const target = new URL(requestUrl.searchParams.get("url") || "");
            const response = await openRemoteMedia(target, controller.signal);
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.statusCode = response.statusCode || 502;
            for (const name of ["content-type", "content-length"]) {
                const value = response.headers[name];
                if (value) res.setHeader(name, value);
            }
            await pipeline(response, res);
        } catch (error) {
            if (res.destroyed) return;
            if (res.headersSent) return res.destroy();
            return sendJson(res, error instanceof RemoteMediaError ? error.status : 502, { error: error instanceof Error ? error.message : "远程媒体下载失败" });
        } finally {
            res.off("close", onClose);
        }
    };
    return { name: "remote-media-proxy", configureServer: (server) => { server.middlewares.use(middleware); }, configurePreviewServer: (server) => { server.middlewares.use(middleware); } };
}

function findStoredChannel(stored: unknown, channelId: string) {
    const config = asRecord(asRecord(stored)?.config);
    const channels = Array.isArray(config?.channels) ? config.channels : [];
    return channels.map(asRecord).find((channel) => channel?.id === channelId) || null;
}

function providerBaseUrl(baseUrl: string, apiFormat: unknown) {
    const url = new URL(baseUrl.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || isBlockedProviderHost(url.hostname)) throw new Error("AI provider URL is not allowed");
    url.search = "";
    url.hash = "";
    const normalized = url.toString().replace(/\/+$/, "");
    const lower = normalized.toLowerCase();
    if (apiFormat === "gemini") return lower.endsWith("/v1") || lower.endsWith("/v1beta") ? normalized : `${normalized}/v1beta`;
    if (apiFormat === "ark") return lower.endsWith("/api/v3") || lower.endsWith("/api/plan/v3") ? normalized : `${normalized}/api/v3`;
    if (apiFormat === "atlas") return lower.endsWith("/api/v1") ? normalized : `${normalized}/api/v1`;
    return lower.endsWith("/v1") ? normalized : `${normalized}/v1`;
}

function isBlockedProviderHost(hostname: string) {
    const normalized = normalizeIp(hostname.toLowerCase());
    if (normalized === "localhost" || normalized === "::1") return true;
    if (isIP(normalized) !== 4) return false;
    const first = Number(normalized.split(".")[0]);
    return first === 0 || first === 127 || first >= 224 || ipMatchesNetwork(normalized, "169.254.0.0/16");
}

function isAllowedAiProviderPath(apiFormat: unknown, path: string, method: string) {
    if (apiFormat === "gemini") return /^\/(?:models|operations)(?:\/|$)/.test(path) || /^\/files\/[^/]+:download$/.test(path);
    if (apiFormat === "custom") return /^\/(?:models|video\/generations)(?:\/|$)/.test(path);
    if (apiFormat === "atlas") return method === "POST" && path === "/model/generateImage" || method === "GET" && (path === "/models" || /^\/model\/prediction\/[^/]+$/.test(path));
    return /^\/(?:models|images|responses|chat\/completions|audio|videos|contents\/generations\/tasks)(?:\/|$)/.test(path);
}

async function readRequestBuffer(req: IncomingMessage, limit: number, tooLargeMessage: string) {
    const declaredLength = Number(req.headers["content-length"] || 0);
    if (declaredLength > limit) throw new RequestBodyError(413, tooLargeMessage);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += buffer.length;
        if (length > limit) throw new RequestBodyError(413, tooLargeMessage);
        chunks.push(buffer);
    }
    return Buffer.concat(chunks);
}

function copyProxyHeaders(source: Headers, target: ServerResponse) {
    for (const name of ["content-type", "cache-control", "etag", "last-modified", "retry-after"]) {
        const value = source.get(name);
        if (value) target.setHeader(name, value);
    }
}

async function readRequestBody(req: IncomingMessage) {
    return (await readRequestBuffer(req, maxServerConfigBytes, "Configuration is too large")).toString("utf8");
}

let serverConfigWriteQueue = Promise.resolve();

async function writeServerConfig(config: unknown) {
    const write = serverConfigWriteQueue.catch(() => undefined).then(async () => {
        const directory = dirname(serverConfigPath);
        const temporaryPath = `${serverConfigPath}.${process.pid}.${randomUUID()}.tmp`;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        try {
            await writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, {
                encoding: "utf8",
                mode: 0o600,
                flag: "wx",
            });
            await rename(temporaryPath, serverConfigPath);
            await chmod(serverConfigPath, 0o600);
        } catch (error) {
            await unlink(temporaryPath).catch(() => undefined);
            throw error;
        }
    });
    serverConfigWriteQueue = write.then(() => undefined, () => undefined);
    return write;
}

function isServerConfig(value: unknown) {
    if (!value || typeof value !== "object") return false;
    const config = value as Record<string, unknown>;
    const promptSources = config.promptSources as Record<string, unknown> | undefined;
    return config.app === "infinite-canvas" && config.version === 1 && Boolean(config.config && config.webdav && promptSources && Array.isArray(promptSources.sources) && promptSources.schedule);
}

async function readStoredServerConfig() {
    try {
        const value = JSON.parse(await readFile(serverConfigPath, "utf8"));
        return isServerConfig(value) ? value : null;
    } catch (error) {
        if (isFileSystemError(error, "ENOENT")) return null;
        throw error;
    }
}

function redactServerSecrets(value: unknown) {
    const result = cloneJson(value) as Record<string, unknown>;
    const config = asRecord(result.config);
    const webdav = asRecord(result.webdav);
    if (config) {
        config.apiKey = "";
        if (Array.isArray(config.channels)) {
            config.channels = config.channels.map((channel) => {
                const safeChannel = asRecord(channel);
                if (safeChannel) {
                    safeChannel.hasApiKey = Boolean(safeChannel.apiKey);
                    safeChannel.apiKey = "";
                }
                return safeChannel || channel;
            });
        }
    }
    if (webdav) Object.assign(webdav, { url: webdav.url === "/api/webdav" ? "" : webdav.url, hasPassword: Boolean(webdav.password), password: "", autoSyncEnabled: false });
    return result;
}

function runtimeServerConfig(value: unknown) {
    const result = redactServerSecrets(value);
    const webdav = asRecord(result.webdav);
    if (webdav) Object.assign(webdav, { url: "", username: "", password: "", hasPassword: false, directory: "", lastSyncedAt: "", lastConfigSyncedAt: "", autoSyncEnabled: false });
    return result;
}

function mergeServerSecrets(incoming: unknown, stored: unknown) {
    const result = cloneJson(incoming) as Record<string, unknown>;
    const nextConfig = asRecord(result.config);
    const previousConfig = asRecord(asRecord(stored)?.config);
    const nextWebdav = asRecord(result.webdav);
    const previousWebdav = asRecord(asRecord(stored)?.webdav);
    if (nextConfig) {
        nextConfig.apiKey = keepSecret(nextConfig.apiKey, previousConfig?.apiKey);
        const previousChannels = Array.isArray(previousConfig?.channels) ? previousConfig.channels : [];
        if (Array.isArray(nextConfig.channels)) {
            const incomingChannels = nextConfig.channels.map((channel) => {
                const nextChannel = asRecord(channel);
                if (!nextChannel) return channel;
                const id = nextChannel.id;
                const previousChannel = previousChannels
                    .map(asRecord)
                    .find((item) => item?.id === id);
                nextChannel.apiKey = keepSecret(nextChannel.apiKey, previousChannel?.apiKey);
                if (previousChannel?.managedModels === true && Array.isArray(previousChannel.models)) {
                    nextChannel.models = cloneJson(previousChannel.models);
                    nextChannel.managedModels = true;
                }
                return nextChannel;
            });
            nextConfig.channels = incomingChannels;
            nextConfig.models = incomingChannels.flatMap((channel) => {
                const record = asRecord(channel);
                const models = Array.isArray(record?.models) ? record.models : [];
                return models
                    .map((model) => (typeof model === "string" ? model : asRecord(model)?.name))
                    .filter((model): model is string => typeof model === "string" && Boolean(model))
                    .map((model) => `${String(record?.id || "default")}::${model}`);
            });
        }
        for (const key of ["model", "imageModel", "videoModel", "textModel", "audioModel"]) {
            if (!nextConfig[key] && typeof previousConfig?.[key] === "string") {
                nextConfig[key] = previousConfig[key];
            }
        }
        for (const [key, capability] of [
            ["model", "image"],
            ["imageModel", "image"],
            ["videoModel", "video"],
            ["textModel", "text"],
            ["audioModel", "audio"],
        ] as const) {
            const selected = typeof nextConfig[key] === "string" ? nextConfig[key] : "";
            if (selected) continue;
            nextConfig[key] = firstModelOption(nextConfig.channels, capability, "");
        }
    }
    if (nextWebdav) {
        // Connection fields are edited in Settings; requests still use the
        // authenticated server proxy and background uploads stay disabled.
        nextWebdav.autoSyncEnabled = false;
        if (nextWebdav.url === "/api/webdav") nextWebdav.url = typeof previousWebdav?.url === "string" && previousWebdav.url !== "/api/webdav" ? previousWebdav.url : "";
        nextWebdav.password = keepSecret(nextWebdav.password, previousWebdav?.password);
        delete nextWebdav.hasPassword;
    }
    return result;
}

function firstModelOption(channels: unknown, capability: string, preferredChannelId: string) {
    if (!Array.isArray(channels)) return "";
    const options = channels.flatMap((channel) => {
        const record = asRecord(channel);
        const id = typeof record?.id === "string" ? record.id : "";
        const models = Array.isArray(record?.models) ? record.models : [];
        return models.flatMap((model) => {
            const item = asRecord(model);
            return item?.capability === capability && typeof item.name === "string" && item.name ? [{ channelId: id, value: `${id || "default"}::${item.name}` }] : [];
        });
    });
    return options.find((option) => option.channelId === preferredChannelId)?.value || options[0]?.value || "";
}

function keepSecret(next: unknown, previous: unknown) {
    return typeof next === "string" && next.length > 0 ? next : typeof previous === "string" ? previous : next;
}

function asRecord(value: unknown) {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(data));
}

function isFileSystemError(error: unknown, code: string) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

class RequestBodyError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

const imageProxyPath = "/api/image-proxy";
const allowedImageHosts = [".r2.cloudflarestorage.com"];

function imageProxy(): Plugin {
    const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const requestUrl = new URL(req.url || "/", "http://localhost");
        if (requestUrl.pathname !== imageProxyPath) return next();

        if (req.method !== "GET") {
            res.statusCode = 405;
            res.setHeader("Allow", "GET");
            return res.end("Method not allowed");
        }

        const source = requestUrl.searchParams.get("url");
        if (!source) {
            res.statusCode = 400;
            return res.end("Missing image URL");
        }

        let target: URL;
        try {
            target = new URL(source);
        } catch {
            res.statusCode = 400;
            return res.end("Invalid image URL");
        }

        const hostname = target.hostname.toLowerCase();
        if (target.protocol !== "https:" || !allowedImageHosts.some((suffix) => hostname.endsWith(suffix))) {
            res.statusCode = 403;
            return res.end("Image host is not allowed");
        }

        try {
            const upstream = await fetch(target, { redirect: "error" });
            res.statusCode = upstream.status;
            for (const header of ["content-type", "content-length", "cache-control", "etag", "last-modified"]) {
                const value = upstream.headers.get(header);
                if (value) res.setHeader(header, value);
            }
            res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (error) {
            console.error("R2 image proxy failed", error);
            res.statusCode = 502;
            res.end("Image download failed");
        }
    };

    return {
        name: "r2-image-proxy",
        configureServer(server) {
            server.middlewares.use(middleware);
        },
        configurePreviewServer(server) {
            server.middlewares.use(middleware);
        },
    };
}

// Expose /plugins/index.json with local plugin files from public/plugins.
// The frontend can discover and list them when enabled; development reads the directory live, while builds emit a static registry.
function localPluginsManifest(): Plugin {
    const pluginsDir = resolve(webDir, "public/plugins");
    const listLocalPlugins = () => {
        try {
            return readdirSync(pluginsDir)
                .filter((file) => file.endsWith(".js"))
                .sort()
                .map((file) => `/plugins/${file}`);
        } catch {
            return [];
        }
    };
    return {
        name: "local-plugins-manifest",
        configureServer(server) {
            server.middlewares.use("/plugins/index.json", (_req, res) => {
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(listLocalPlugins()));
            });
        },
        generateBundle() {
            this.emitFile({ type: "asset", fileName: "plugins/index.json", source: JSON.stringify(listLocalPlugins()) });
        },
    };
}

// Hashed build assets can be cached forever; sirv keeps an existing Cache-Control header.
function staticAssetCache(): Plugin {
    const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (req.url?.split("?")[0].startsWith("/assets/")) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        next();
    };
    return {
        name: "static-asset-cache",
        configureServer(server) { server.middlewares.use(middleware); },
        configurePreviewServer(server) { server.middlewares.use(middleware); },
    };
}

export default defineConfig({
    base: process.env.VITE_BASE || "/",
    optimizeDeps: { include: ["file-type"] },
    build: {
        chunkSizeWarningLimit: 1600,
        rollupOptions: {
            output: {
                manualChunks(id) {
                    if (!id.includes("node_modules")) return undefined;
                    if (/[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/.test(id)) return "react-vendor";
                    if (id.includes("antd") || id.includes("@ant-design") || id.includes("rc-")) return "antd-vendor";
                    return undefined;
                },
            },
        },
    },
    plugins: [staticAssetCache(), react(), directorStudioDocument(), localPluginsManifest(), sessionContext(), authAccess(), serverApiAccessControl(), canvasAgentGateway(), workspaceAccess(), userPreferencesAccess(), systemBackupAccess(), adminAccess(), workspaceMediaStorage(), workspaceDataAccess(), workspacePromptsAccess(), workspaceAssetsSharing(), generationTaskAccess(), serverConfigStorage(), modelStatisticsAccess(), aiProviderProxy(), promptSourceProxy(), remoteMediaProxy(), imageProxy()],
    preview: { allowedHosts: (process.env.INFINITE_CANVAS_ALLOWED_HOSTS || "ubuntu-server").split(",").map((host) => host.trim()).filter(Boolean) },
    resolve: {
        alias: {
            "@": resolve(webDir, "src"),
        },
    },
    define: {
        __APP_VERSION__: JSON.stringify(localVersion),
        __APP_RELEASES__: JSON.stringify(parseChangelog(localChangelog)),
    },
});
