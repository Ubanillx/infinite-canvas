import { useEffect, useRef } from "react";

type AdaptivePollingOptions = {
    active: boolean;
    intervalMs?: number;
    idleIntervalMs?: number;
};

/** Poll fast while work is active, slowly or not at all when idle, and never while the tab is hidden. */
export function useAdaptivePolling(callback: () => void, { active, intervalMs = 2500, idleIntervalMs = 0 }: AdaptivePollingOptions) {
    const saved = useRef(callback);
    saved.current = callback;
    useEffect(() => {
        let timer: number | undefined;
        const run = () => {
            if (document.visibilityState === "visible") saved.current();
        };
        const schedule = () => {
            if (timer) window.clearInterval(timer);
            timer = undefined;
            if (document.visibilityState === "hidden") return;
            const interval = active ? intervalMs : idleIntervalMs;
            if (interval > 0) timer = window.setInterval(run, interval);
        };
        const onVisibility = () => {
            if (document.visibilityState === "visible") run();
            schedule();
        };
        document.addEventListener("visibilitychange", onVisibility);
        window.addEventListener("focus", run);
        schedule();
        return () => {
            if (timer) window.clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisibility);
            window.removeEventListener("focus", run);
        };
    }, [active, intervalMs, idleIntervalMs]);
}
