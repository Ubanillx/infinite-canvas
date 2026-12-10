import assert from "node:assert/strict";
import test from "node:test";

import { AgentConcurrencyError, KeyedConcurrencyPool } from "./concurrency.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("keyed pool serializes a key while running other keys concurrently", async () => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 2, maxQueue: 4 });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = pool.run("a", async () => { order.push("a1"); await gate; });
    const second = pool.run("a", async () => { order.push("a2"); });
    await pool.run("b", async () => { order.push("b"); });
    assert.deepEqual(order, ["a1", "b"]);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["a1", "b", "a2"]);
});

test("pool rejects excess queued work and removes aborted reservations", async () => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 1, maxQueue: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = pool.run("a", () => gate);
    const controller = new AbortController();
    const pending = pool.run("b", () => undefined, controller.signal);
    assert.throws(() => pool.reserve("c"), AgentConcurrencyError);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(pool.stats().queued, 0);
    release();
    await active;
});

test("synchronous task failures release the active slot and key lock", async () => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 1, maxQueue: 3 });
    await assert.rejects(pool.run("same", () => { throw new Error("sync failure"); }), /sync failure/);
    assert.equal(pool.stats().active, 0);
    await pool.run("same", () => undefined);
    await pool.run("other", () => undefined);
    await wait(0);
    assert.deepEqual(pool.stats(), { active: 0, queued: 0, maxConcurrency: 1, maxQueue: 3 });
});

test("a reservation can be run only once", async () => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 1, maxQueue: 2 });
    const reservation = pool.reserve("once");
    await reservation.run(() => "completed");
    await assert.rejects(reservation.run(() => "again"), /already executed/);
});

test("cancel is idempotent, removes its abort listener, and abort-before-run frees queue capacity", async (t) => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 1, maxQueue: 2 });
    const controller = new AbortController();
    const removeListener = t.mock.method(controller.signal, "removeEventListener");
    const reservation = pool.reserve("cancel", controller.signal);
    reservation.cancel();
    reservation.cancel();
    assert.equal(removeListener.mock.calls.length, 1);
    await assert.rejects(reservation.run(() => undefined), { name: "AbortError" });
    assert.equal(pool.stats().queued, 0);

    let release!: () => void;
    const active = pool.run("active", () => new Promise<void>((resolve) => { release = resolve; }));
    const queuedController = new AbortController();
    const queued = pool.run("queued", () => undefined, queuedController.signal);
    queuedController.abort();
    await assert.rejects(queued, { name: "AbortError" });
    assert.equal(pool.stats().queued, 0);
    const replacement = pool.run("replacement", () => undefined);
    release();
    await Promise.all([active, replacement]);
});

test("reserved task waits for run even when another task pumps the queue", async () => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 1, maxQueue: 3 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = pool.run("active", () => gate);
    const reservation = pool.reserve("reserved");
    let started = false;
    release();
    await active;
    await wait(0);
    assert.equal(started, false);
    await reservation.run(() => { started = true; });
    assert.equal(started, true);
});

test("canceling a reservation before run does not emit unhandled rejection", async (t) => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 1, maxQueue: 2 });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));
    const reservation = pool.reserve("cancelled");
    reservation.cancel();
    await wait(0);
    assert.deepEqual(unhandled, []);
    await assert.rejects(reservation.run(() => undefined), { name: "AbortError" });
});

 test("a busy queue head does not block another available key", async () => {
    const pool = new KeyedConcurrencyPool({ name: "test", maxConcurrency: 2, maxQueue: 3 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let secondStarted = false;
    const first = pool.run("a", async () => { await gate; });
    const second = pool.run("a", () => { secondStarted = true; });
    await pool.run("b", () => wait(0));
    await wait(0);
    assert.equal(secondStarted, false);
    release();
    await Promise.all([first, second]);
    assert.equal(secondStarted, true);
});
