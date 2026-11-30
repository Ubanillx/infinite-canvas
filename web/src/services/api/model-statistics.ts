import { getActiveWorkspace } from "@/lib/workspace";

export type StatisticGroup = {
    channelId: string;
    model: string;
    kind: string;
    status: string;
    count: number;
    averageElapsedMs: number | null;
    knownTokenCalls: number;
    inputTokens: number | null;
    outputTokens: number | null;
};

export async function getModelStatistics(from: string, to: string): Promise<{ direct: StatisticGroup[]; generation: StatisticGroup[] }> {
    const workspaceId = getActiveWorkspace()?.id;
    if (!workspaceId) throw new Error("请先选择工作区");
    const query = new URLSearchParams({ workspaceId, from, to });
    const response = await fetch(`/api/model-statistics?${query}`, { cache: "no-store", headers: { "x-infinite-canvas-workspace": workspaceId } });
    const result = await response.json() as { direct: StatisticGroup[]; generation: StatisticGroup[]; error?: string };
    if (!response.ok) throw new Error(result.error || `统计读取失败（${response.status}）`);
    return result;
}
