import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { servers } from "@/db/schema";
import { reportOperationFailure } from "@/lib/server-errors";
import {
	advanceOffload,
	getOffloadServices,
	isOffloadMovePending,
	type OffloadMove,
} from "@/lib/server-offload";
import { inngest } from "../client";
import { inngestEvents } from "../events";

// Quick checks for the first 10 minutes, then one a minute for about 4 hours.
// Each check costs two steps, which stays well under Inngest's 1000-step limit.
const FAST_CHECKS = 40;
const MAX_CHECKS = 270;

async function finishOffload(
	sourceServerId: string,
	offloadId: string,
	error: string | null,
) {
	const finished = await db
		.update(servers)
		.set({
			offloadStatus: error ? "failed" : "completed",
			offloadError: error,
		})
		.where(
			and(eq(servers.id, sourceServerId), eq(servers.offloadStatus, "running")),
		)
		.returning({ id: servers.id });
	if (finished.length > 0 && error) {
		reportOperationFailure("server.offload.failed", {
			occurrenceId: offloadId,
			reason: error,
			tags: { serverId: sourceServerId },
		});
	}
}

export const serverOffloadWorkflow = inngest.createFunction(
	{
		id: "server-offload-workflow",
		triggers: [inngestEvents.serverOffloadStarted],
		concurrency: [{ limit: 1, key: "event.data.sourceServerId" }],
		onFailure: async ({ event }) => {
			const { sourceServerId, offloadId } = event.data.event.data as {
				sourceServerId?: string;
				offloadId?: string;
			};
			if (!sourceServerId || !offloadId) return;
			await finishOffload(
				sourceServerId,
				offloadId,
				"Moving services stopped unexpectedly",
			);
		},
	},
	async ({ event, step }) => {
		const { offloadId, sourceServerId, targetServerId, actor } = event.data;

		const { startedAt, initialMoves } = await step.run(
			"load-services",
			async () => {
				const source = await db
					.select({ offloadStartedAt: servers.offloadStartedAt })
					.from(servers)
					.where(eq(servers.id, sourceServerId))
					.then((rows) => rows[0]);
				if (!source?.offloadStartedAt) {
					throw new Error("Server offload was not started");
				}
				const services = await getOffloadServices(
					sourceServerId,
					targetServerId,
				);
				return {
					startedAt: source.offloadStartedAt.toISOString(),
					// The scheduler moves automatic services off by itself.
					initialMoves: services
						.filter((service) => service.kind !== "automatic")
						.map(
							({ id, name, kind, blocker }): OffloadMove => ({
								id,
								name,
								kind,
								...(blocker
									? { status: "failed", error: blocker }
									: { status: "waiting" }),
							}),
						),
				};
			},
		);

		let moves: OffloadMove[] = initialMoves;
		for (
			let check = 0;
			check < MAX_CHECKS && moves.some(isOffloadMovePending);
			check++
		) {
			const current = moves;
			moves = await step.run(`advance-moves-${check}`, () =>
				advanceOffload(current, {
					offloadId,
					sourceServerId,
					targetServerId,
					startedAt: new Date(startedAt),
					actor,
				}),
			);
			if (moves.some(isOffloadMovePending)) {
				await step.sleep(
					`wait-for-moves-${check}`,
					check < FAST_CHECKS ? "15s" : "60s",
				);
			}
		}

		const errors = moves
			.filter((move) => move.status !== "done")
			.map((move) => `${move.name}: ${move.error ?? "Timed out"}`);
		await step.run("finish-offload", () =>
			finishOffload(
				sourceServerId,
				offloadId,
				errors.length > 0 ? errors.join("\n") : null,
			),
		);
		return { status: errors.length > 0 ? "failed" : "completed", errors };
	},
);
