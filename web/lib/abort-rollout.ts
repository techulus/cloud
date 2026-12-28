import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { deployments, rollouts } from "@/db/schema";
import { inngest } from "@/lib/inngest/client";
import { inngestEvents } from "@/lib/inngest/events";
import { reportServerError } from "@/lib/server-errors";
import {
	enqueueReconcileForAllOnlineServers,
	enqueueWork,
} from "@/lib/work-queue";

/**
 * Cancel every queued or running rollout of a service and return traffic to
 * containers that are still draining. Callers must authorize the request.
 */
export async function abortActiveRollouts(serviceId: string) {
	const activeRolloutIds = await db.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${serviceId}))`);
		const activeRollouts = await tx
			.select({ id: rollouts.id })
			.from(rollouts)
			.where(
				and(
					eq(rollouts.serviceId, serviceId),
					inArray(rollouts.status, ["queued", "in_progress"]),
				),
			)
			.for("update");
		if (activeRollouts.length === 0) return [];

		const rolloutIds = activeRollouts.map((rollout) => rollout.id);
		await tx
			.update(rollouts)
			.set({
				status: "failed",
				currentStage: "aborted",
				completedAt: new Date(),
			})
			.where(inArray(rollouts.id, rolloutIds));
		await tx
			.update(deployments)
			.set({ trafficState: "active" })
			.where(
				and(
					eq(deployments.serviceId, serviceId),
					eq(deployments.trafficState, "draining"),
				),
			);

		const rolloutDeployments = await tx
			.select()
			.from(deployments)
			.where(inArray(deployments.rolloutId, rolloutIds));
		const serverContainers = new Map<string, string[]>();
		for (const deployment of rolloutDeployments) {
			if (!deployment.containerId) continue;
			const containers = serverContainers.get(deployment.serverId) ?? [];
			containers.push(deployment.containerId);
			serverContainers.set(deployment.serverId, containers);
		}

		for (const [serverId, containerIds] of serverContainers) {
			await enqueueWork(
				serverId,
				"force_cleanup",
				{ serviceId, containerIds },
				{ tx },
			);
		}
		await tx
			.delete(deployments)
			.where(inArray(deployments.rolloutId, rolloutIds));
		await enqueueReconcileForAllOnlineServers("rollout_aborted", tx);
		return rolloutIds;
	});

	await Promise.all(
		activeRolloutIds.map(async (rolloutId) => {
			try {
				await inngest.send(
					inngestEvents.rolloutCancelled.create({ rolloutId }),
				);
			} catch (error) {
				reportServerError(error, "rollout.cancellation.dispatch", {
					tags: { rolloutId, serviceId },
				});
				console.error(
					`[rollout:${rolloutId}] failed to send cancellation:`,
					error,
				);
			}
		}),
	);

	return activeRolloutIds;
}
