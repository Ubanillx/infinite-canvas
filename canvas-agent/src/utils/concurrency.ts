export class AgentConcurrencyError extends Error {
    readonly statusCode = 429;
    constructor(message = "服务繁忙，请稍后重试") {
        super(message);
        this.name = "AgentConcurrencyError";
    }
}

export function envPositiveInt(name: string, fallback: number) {
    const value = Number(process.env[name]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

type Entry<T> = { key: string; task?: () => Promise<T> | T; resolve: (value: T) => void; reject: (reason: unknown) => void; signal?: AbortSignal; abort?: () => void; started: boolean };

export class KeyedConcurrencyPool {
    private active = 0;
    private queue: Entry<unknown>[] = [];
    private keys = new Set<string>();

    constructor(private options: { name: string; maxConcurrency: number; maxQueue: number }) {
        if (!Number.isSafeInteger(options.maxConcurrency) || options.maxConcurrency < 1) throw new RangeError("maxConcurrency must be a positive integer");
        if (!Number.isSafeInteger(options.maxQueue) || options.maxQueue < 1) throw new RangeError("maxQueue must be a positive integer");
    }

    reserve(key: string, signal?: AbortSignal) {
        if (signal?.aborted) throw abortError();
        if (this.queue.length >= this.options.maxQueue) throw new AgentConcurrencyError();
        let resolve!: (value: unknown) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
        const entry: Entry<unknown> = { key, task: undefined, resolve, reject, signal, started: false };
        let cancelled = false;
        const cancel = () => {
            if (entry.started || cancelled) return;
            cancelled = true;
            signal?.removeEventListener("abort", cancel);
            this.queue = this.queue.filter((item) => item !== entry);
            reject(abortError());
            void promise.catch(() => undefined);
            this.pump();
        };
        entry.abort = cancel;
        signal?.addEventListener("abort", cancel, { once: true });
        this.queue.push(entry);
        return {
            run: <T>(task: () => Promise<T> | T): Promise<T> => {
                if (entry.task || entry.started) return Promise.reject(new Error("Pool reservation already executed"));
                if (cancelled || signal?.aborted || !this.queue.includes(entry)) return Promise.reject(abortError());
                entry.task = task;
                this.pump();
                return promise as Promise<T>;
            },
            cancel,
        };
    }

    run<T>(key: string, task: () => Promise<T> | T, signal?: AbortSignal) {
        return this.reserve(key, signal).run(task);
    }

    stats() {
        return { active: this.active, queued: this.queue.length, maxConcurrency: this.options.maxConcurrency, maxQueue: this.options.maxQueue };
    }

    private pump() {
        while (this.active < this.options.maxConcurrency) {
            const index = this.queue.findIndex((entry) => Boolean(entry.task) && !this.keys.has(entry.key));
            if (index < 0) return;
            const [entry] = this.queue.splice(index, 1);
            entry.started = true;
            entry.signal?.removeEventListener("abort", entry.abort!);
            this.active += 1;
            this.keys.add(entry.key);
            Promise.resolve().then(entry.task!).then(entry.resolve, entry.reject).finally(() => {
                this.active -= 1;
                this.keys.delete(entry.key);
                this.pump();
            });
        }
    }
}

export type PoolReservation = ReturnType<KeyedConcurrencyPool["reserve"]>;

function abortError() {
    return Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}
