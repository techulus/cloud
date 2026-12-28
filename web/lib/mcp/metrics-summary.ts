import type { ServiceMetrics } from "@/lib/victoria-metrics";

const SERIES = [
	"totalRequests",
	"p50ResponseTimeMs",
	"p90ResponseTimeMs",
	"p95ResponseTimeMs",
	"p99ResponseTimeMs",
	"ingressBytesPerSecond",
	"egressBytesPerSecond",
	"cpuUsagePercent",
	"memoryUsagePercent",
	"memoryUsedBytes",
] as const;

/** Reduce the time series to a size that fits in an agent's context. */
export function summarizeServiceMetrics({
	buckets,
	...totals
}: ServiceMetrics) {
	const requestsByStatus: Record<string, number> = {};
	for (const bucket of buckets) {
		for (const [status, count] of Object.entries(bucket.statuses)) {
			requestsByStatus[status] = (requestsByStatus[status] ?? 0) + count;
		}
	}

	const series = Object.fromEntries(
		SERIES.map((name) => {
			const points = buckets.flatMap(({ timestamp, [name]: value }) =>
				value === null ? [] : [{ timestamp, value }],
			);
			const latest = points.at(-1);
			if (!latest) return [name, null];
			return [
				name,
				{
					latest: latest.value,
					average:
						points.reduce((sum, { value }) => sum + value, 0) / points.length,
					peak: points.reduce((peak, point) =>
						point.value > peak.value ? point : peak,
					),
				},
			];
		}),
	);

	return { ...totals, requestsByStatus, series };
}
