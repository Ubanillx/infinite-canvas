import { afterEach, expect, test } from "bun:test";
import { findSessionUser, hashToken, sessionTouchIntervalMs, shouldTouchSession, type SqlExecutor } from "../src/server/db";
import { envPositiveInt } from "../src/server/env";

const envNames = ["PG_POOL_MAX", "CANVAS_AGENT_GATEWAY_MAX_SOCKETS", "SESSION_TOUCH_INTERVAL_SECONDS"] as const;
const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));

afterEach(() => {
    for (const name of envNames) {
        if (originalEnv[name] === undefined) delete process.env[name];
        else process.env[name] = originalEnv[name];
    }
});

test("positive integer settings use configured pool sizes and fall back for invalid values", () => {
    for (const [name, fallback] of [["PG_POOL_MAX", 30], ["CANVAS_AGENT_GATEWAY_MAX_SOCKETS", 256]] as const) {
        delete process.env[name];
        expect(envPositiveInt(name, fallback)).toBe(fallback);
        process.env[name] = "64";
        expect(envPositiveInt(name, fallback)).toBe(64);
        for (const value of ["", " ", "0", "-1", "1.5", "12s", "NaN", "Infinity", "9007199254740992"]) {
            process.env[name] = value;
            expect(envPositiveInt(name, fallback)).toBe(fallback);
        }
    }
});

test("session interval defaults to five minutes and accepts zero", () => {
    delete process.env.SESSION_TOUCH_INTERVAL_SECONDS;
    expect(sessionTouchIntervalMs()).toBe(300_000);
    process.env.SESSION_TOUCH_INTERVAL_SECONDS = "0";
    expect(sessionTouchIntervalMs()).toBe(0);
    process.env.SESSION_TOUCH_INTERVAL_SECONDS = "60";
    expect(sessionTouchIntervalMs()).toBe(60_000);
    process.env.SESSION_TOUCH_INTERVAL_SECONDS = "1.5";
    expect(sessionTouchIntervalMs()).toBe(1500);
    for (const value of ["", " ", "-1", "300s", "NaN", "Infinity"]) {
        process.env.SESSION_TOUCH_INTERVAL_SECONDS = value;
        expect(sessionTouchIntervalMs()).toBe(300_000);
    }
});

test("session touch decisions handle Date, string, absent timestamps, and interval boundaries", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(shouldTouchSession(new Date(now - 299_999), now, 300_000)).toBe(false);
    expect(shouldTouchSession(new Date(now - 300_000), now, 300_000)).toBe(true);
    expect(shouldTouchSession(new Date(now - 300_001).toISOString(), now, 300_000)).toBe(true);
    expect(shouldTouchSession(new Date(now + 1000), now, 300_000)).toBe(false);
    expect(shouldTouchSession(new Date(now), now, 0)).toBe(true);
    expect(shouldTouchSession(null, now, 300_000)).toBe(true);
    expect(shouldTouchSession("", now, 300_000)).toBe(true);
});

function sessionDatabase(lastSeenAt: Date | string | null, found = true) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const db: SqlExecutor = { query: async (sql, params = []) => {
        calls.push({ sql, params });
        if (!sql.includes("FROM sessions") || !found) return [];
        return [{ id: "user-1", username: "tester", display_name: "测试用户", is_admin: false, created_at: new Date(0),
            token_hash: "session-hash", email: null, email_verified_at: null, password_hash: "hash", last_seen_at: lastSeenAt }];
    } };
    return { db, calls };
}

test("frequent session reads only perform the lookup and preserve the authenticated user", async () => {
    process.env.SESSION_TOUCH_INTERVAL_SECONDS = "300";
    const { db, calls } = sessionDatabase(new Date());
    const user = await findSessionUser(db, "test-token", true);
    expect(user?.id).toBe("user-1");
    expect(user?.sessionTokenHash).toBe("session-hash");
    expect(user?.hasPassword).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("s.last_seen_at");
    expect(calls[0].params).toEqual([await hashToken("test-token"), true]);
});

test("stale session touch uses a database guard so concurrent readers cannot repeatedly update", async () => {
    process.env.SESSION_TOUCH_INTERVAL_SECONDS = "300";
    const { db, calls } = sessionDatabase(new Date(Date.now() - 600_000).toISOString());
    await findSessionUser(db, "test-token");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
        sql: "UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1 AND last_seen_at < now() - ($2 * interval '1 second')",
        params: [await hashToken("test-token"), 300],
    });
});

test("zero interval touches every valid session while missing sessions return null", async () => {
    process.env.SESSION_TOUCH_INTERVAL_SECONDS = "0";
    const { db, calls } = sessionDatabase(new Date());
    await findSessionUser(db, "test-token");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ sql: "UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1", params: [await hashToken("test-token")] });
    const missing = sessionDatabase(null, false);
    expect(await findSessionUser(missing.db, "missing-token")).toBeNull();
    expect(missing.calls).toHaveLength(1);
});
