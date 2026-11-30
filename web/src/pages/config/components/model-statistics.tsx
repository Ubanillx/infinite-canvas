import { useEffect, useMemo, useState } from "react";
import { Button, Empty, Select, Spin } from "antd";
import { useTranslation } from "react-i18next";
import { getModelStatistics, type StatisticGroup } from "@/services/api/model-statistics";
import { useConfigStore } from "@/stores/use-config-store";

const localDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const today = () => localDate(new Date());
const weekStart = () => { const date = new Date(); date.setDate(date.getDate() - 6); return localDate(date); };
const statusKey = (status: string) => status === "succeeded" ? "success" : status;

function StatisticsTable({ title, description, rows, channels }: { title: string; description: string; rows: StatisticGroup[]; channels: Map<string, string> }) {
    const { t } = useTranslation();
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    return <section className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4">
            <h2 className="text-base font-semibold text-foreground">{title} <span className="ml-2 text-sm font-normal text-muted-foreground">{t("config.statistics.calls", { count: total })}</span></h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
        {rows.length ? <div className="overflow-x-auto focus-visible:outline focus-visible:outline-border" role="region" aria-label={title} tabIndex={0}><table className="w-full min-w-[800px] text-left text-sm">
            <thead className="border-b border-border text-xs text-muted-foreground"><tr>
                <th className="py-2 pr-3 font-medium">{t("config.statistics.channel")}</th><th className="py-2 pr-3 font-medium">{t("config.statistics.model")}</th><th className="py-2 pr-3 font-medium">{t("config.statistics.kind")}</th><th className="py-2 pr-3 font-medium">{t("config.statistics.status")}</th><th className="py-2 pr-3 text-right font-medium">{t("config.statistics.count")}</th><th className="py-2 pr-3 text-right font-medium">{t("config.statistics.duration")}</th><th className="py-2 pr-3 text-right font-medium">{t("config.statistics.inputTokens")}</th><th className="py-2 text-right font-medium">{t("config.statistics.outputTokens")}</th>
            </tr></thead>
            <tbody>{rows.map((row) => <tr key={`${row.channelId}:${row.model}:${row.kind}:${row.status}`} className="border-b border-border/60 last:border-0">
                <td className="py-3 pr-3">{channels.get(row.channelId) || row.channelId || t("config.statistics.unknownChannel")}</td>
                <td className="max-w-48 truncate py-3 pr-3" title={row.model}>{row.model || t("config.statistics.unknownModel")}</td>
                <td className="py-3 pr-3">{t(`config.statistics.kinds.${row.kind}`, { defaultValue: row.kind })}</td>
                <td className="py-3 pr-3">{t(`config.statistics.statuses.${statusKey(row.status)}`, { defaultValue: row.status })}</td>
                <td className="py-3 pr-3 text-right tabular-nums">{row.count.toLocaleString()}</td>
                <td className="py-3 pr-3 text-right tabular-nums">{row.averageElapsedMs === null ? "—" : t("config.statistics.seconds", { count: Number((row.averageElapsedMs / 1000).toFixed(2)) })}</td>
                <td className="py-3 pr-3 text-right tabular-nums" title={t(row.knownTokenCalls ? "config.statistics.knownTokens" : "config.statistics.missingTokens", { count: row.knownTokenCalls })}>{row.inputTokens === null ? "—" : row.inputTokens.toLocaleString()}</td>
                <td className="py-3 text-right tabular-nums" title={t(row.knownTokenCalls ? "config.statistics.knownTokens" : "config.statistics.missingTokens", { count: row.knownTokenCalls })}>{row.outputTokens === null ? "—" : row.outputTokens.toLocaleString()}</td>
            </tr>)}</tbody>
        </table></div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("config.statistics.empty")} />}
    </section>;
}

export function ModelStatistics() {
    const { t } = useTranslation();
    const [from, setFrom] = useState(weekStart);
    const [to, setTo] = useState(today);
    const [range, setRange] = useState(() => ({ from: weekStart(), to: today() }));
    const [data, setData] = useState<{ direct: StatisticGroup[]; generation: StatisticGroup[] }>();
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);
    const [channel, setChannel] = useState<string>();
    const [model, setModel] = useState<string>();
    const [kind, setKind] = useState<string>();
    const [status, setStatus] = useState<string>();
    const channels = useConfigStore((state) => state.config.channels);
    const channelNames = useMemo(() => new Map(channels.map((item) => [item.id, item.name])), [channels]);

    useEffect(() => {
        let current = true;
        setLoading(true);
        setError("");
        const start = new Date(`${range.from}T00:00:00`).toISOString();
        const endDate = new Date(`${range.to}T00:00:00`);
        endDate.setDate(endDate.getDate() + 1);
        const end = endDate.toISOString();
        getModelStatistics(start, end).then((result) => { if (current) setData(result); })
            .catch((reason) => { if (current) { setData(undefined); setError(reason instanceof Error ? reason.message : "读取失败"); } })
            .finally(() => { if (current) setLoading(false); });
        return () => { current = false; };
    }, [range]);

    const all = [...(data?.direct || []), ...(data?.generation || [])];
    const option = (values: string[], label: (value: string) => string) => [...new Set(values)].sort().map((value) => ({ value, label: label(value) }));
    const filter = (rows: StatisticGroup[]) => rows.filter((row) => (channel === undefined || row.channelId === channel) && (model === undefined || row.model === model) && (!kind || row.kind === kind) && (!status || statusKey(row.status) === status));
    return <div className="space-y-5">
        <div className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-card p-4">
            <label className="space-y-1 text-xs text-muted-foreground">{t("config.statistics.start")}<input aria-label={t("config.statistics.start")} type="date" value={from} max={to} onChange={(event) => setFrom(event.target.value)} className="block h-9 rounded-md border border-border bg-background px-2 text-sm text-foreground" /></label>
            <label className="space-y-1 text-xs text-muted-foreground">{t("config.statistics.end")}<input aria-label={t("config.statistics.end")} type="date" value={to} min={from} onChange={(event) => setTo(event.target.value)} className="block h-9 rounded-md border border-border bg-background px-2 text-sm text-foreground" /></label>
            <Button onClick={() => { if (from && to && from <= to) setRange({ from, to }); }} disabled={!from || !to || from > to} loading={loading}>{t("config.statistics.search")}</Button>
            <Select allowClear placeholder={t("config.statistics.allChannels")} aria-label={t("config.statistics.channel")} value={channel} onChange={setChannel} options={option(all.map((row) => row.channelId), (value) => channelNames.get(value) || value || t("config.statistics.unknownChannel"))} className="min-w-32" />
            <Select allowClear placeholder={t("config.statistics.allModels")} aria-label={t("config.statistics.model")} value={model} onChange={setModel} options={option(all.map((row) => row.model), (value) => value || t("config.statistics.unknownModel"))} className="min-w-32" />
            <Select allowClear placeholder={t("config.statistics.allKinds")} aria-label={t("config.statistics.kind")} value={kind} onChange={setKind} options={option(all.map((row) => row.kind), (value) => t(`config.statistics.kinds.${value}`, { defaultValue: value }))} className="min-w-28" />
            <Select allowClear placeholder={t("config.statistics.allStatuses")} aria-label={t("config.statistics.status")} value={status} onChange={setStatus} options={option(all.map((row) => statusKey(row.status)), (value) => t(`config.statistics.statuses.${value}`, { defaultValue: value }))} className="min-w-28" />
        </div>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {loading ? <div className="py-10 text-center"><Spin /></div> : data ? <>
            <StatisticsTable title={t("config.statistics.direct")} description={t("config.statistics.directDescription")} rows={filter(data.direct)} channels={channelNames} />
            <StatisticsTable title={t("config.statistics.generation")} description={t("config.statistics.generationDescription")} rows={filter(data.generation)} channels={channelNames} />
        </> : null}
    </div>;
}
