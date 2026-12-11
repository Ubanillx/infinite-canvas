import type { GenerationTask } from "@/types/generation-task";

/** Generic status text plus the persisted provider detail, when either exists. */
export function generationTaskErrorText(task: Pick<GenerationTask, "error" | "errorDetail">, fallback?: string) {
    const base = task.error || fallback;
    return task.errorDetail ? `${base ? `${base}：` : ""}${task.errorDetail}` : base;
}
