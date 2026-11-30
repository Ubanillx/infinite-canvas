import { createParser } from "eventsource-parser";
import { getPool, queryMany, type SqlExecutor } from "./db";

export type ModelCallStatistic = {
    id: string;
    channelId: string;
    model: string;
    kind: string;
    status: "success" | "failed" | "uncertain";
    elapsedMs: number;
    inputTokens: number | null;
    outputTokens: number | null;
    createdAt: string;
};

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

type StoredGroup = { channel_id: string; model: string; kind: string; status: string; count: string; average_elapsed_ms: number | null; known_token_calls: string; input_tokens: string | null; output_tokens: string | null };

const token = (value: unknown): number | null => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647 ? value : null;
// Limit the telemetry copy only. The proxy continues forwarding the entire response.
const MAX_OBSERVED_JSON_BYTES = 1024 * 1024;

export function collectProviderUsage(contentType: string) {
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let terminal = false;
    let failed = false;
    const read = (value: unknown) => {
        if (!value || typeof value !== "object") return;
        const data = value as Record<string, unknown>;
        const usage = (data.response as { usage?: unknown } | undefined)?.usage
            || (data.message as { usage?: unknown } | undefined)?.usage || data.usage || data.usageMetadata;
        if (!usage || typeof usage !== "object") return;
        const counts = usage as Record<string, unknown>;
        inputTokens = token(counts.input_tokens ?? counts.prompt_tokens ?? counts.promptTokenCount) ?? inputTokens;
        outputTokens = token(counts.output_tokens ?? counts.completion_tokens ?? counts.candidatesTokenCount) ?? outputTokens;
    };
    const isStream = contentType.includes("text/event-stream");
    const parser = isStream ? createParser({ onEvent: ({ event, data }) => {
        if (data === "[DONE]") { terminal = true; return; }
        if (event === "error" || event === "response.failed" || event === "response.incomplete") failed = true;
        try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            if (event === "message_stop" || event === "response.completed" || parsed.type === "message_stop" || parsed.type === "response.completed") terminal = true;
            if (parsed.error || parsed.type === "error") failed = true;
            if (parsed.type === "response.failed" || parsed.type === "response.incomplete") failed = true;
            if (Array.isArray(parsed.candidates) && parsed.candidates.some((candidate) => candidate?.finishReason)) terminal = true;
            read(parsed);
        } catch { /* Unrecognized provider event. */ }
    } }) : null;
    const decoder = new TextDecoder();
    let json = "";
    let jsonBytes = 0;
    return {
        observe(chunk: Uint8Array) {
            if (!parser && (jsonBytes += chunk.byteLength) > MAX_OBSERVED_JSON_BYTES) { json = ""; return; }
            const text = decoder.decode(chunk, { stream: true });
            if (parser) parser.feed(text);
            else json += text;
        },
        result() {
            if (!parser && jsonBytes <= MAX_OBSERVED_JSON_BYTES) {
                try {
                    const value = JSON.parse(json + decoder.decode());
                    failed = Boolean(value?.error || value?.type === "error" || value?.status === "failed" || value?.status === "incomplete");
                    read(value);
                } catch { /* Non-JSON provider response. */ }
            }
            return { inputTokens, outputTokens, terminal: !isStream || terminal, failed };
        },
    };
}

export async function recordModelCall(call: Omit<ModelCallStatistic, "createdAt">, userId: string, db?: SqlExecutor) {
    const executor = db ?? await getPool();
    await executor.query(`INSERT INTO model_call_events (id, user_id, channel_id, model, kind, status, elapsed_ms, input_tokens, output_tokens)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [call.id, userId, call.channelId, call.model, call.kind, call.status, call.elapsedMs, call.inputTokens, call.outputTokens]);
}

export async function readModelStatistics(workspaceId: string, from: string, to: string, db?: SqlExecutor) {
    const executor = db ?? await getPool();
    const [calls, tasks] = await Promise.all([
        queryMany<StoredGroup>(executor, `SELECT channel_id, model, kind, status, COUNT(*)::text AS count,
                AVG(elapsed_ms)::float8 AS average_elapsed_ms,
                COUNT(*) FILTER (WHERE input_tokens IS NOT NULL OR output_tokens IS NOT NULL)::text AS known_token_calls,
                SUM(input_tokens)::text AS input_tokens, SUM(output_tokens)::text AS output_tokens
            FROM model_call_events WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
            GROUP BY channel_id, model, kind, status ORDER BY channel_id, model, kind, status`, from, to),
        queryMany<StoredGroup>(executor, `SELECT COALESCE(provider_snapshot->>'id', '') AS channel_id,
                COALESCE(NULLIF(provider_snapshot->>'model', ''), NULLIF(request_snapshot->>'model', ''), '') AS model,
                kind, status, COUNT(*)::text AS count,
                AVG(EXTRACT(EPOCH FROM (updated_at - created_at)) * 1000) FILTER (WHERE status IN ('succeeded', 'partial', 'failed'))::float8 AS average_elapsed_ms,
                '0' AS known_token_calls, NULL::text AS input_tokens, NULL::text AS output_tokens
            FROM generation_tasks WHERE workspace_id = $1 AND script_digest IS NULL AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
            GROUP BY channel_id, model, kind, status ORDER BY channel_id, model, kind, status`, workspaceId, from, to),
    ]);
    const mapGroup = (row: StoredGroup): StatisticGroup => ({
        channelId: row.channel_id, model: row.model, kind: row.kind, status: row.status,
        count: Number(row.count), averageElapsedMs: row.average_elapsed_ms,
        knownTokenCalls: Number(row.known_token_calls),
        inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
        outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    });
    return { direct: calls.map(mapGroup), generation: tasks.map(mapGroup) };
}
