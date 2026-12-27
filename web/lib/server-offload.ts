import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { getBackupStorageConfig } from "@/db/queries";
import {
	deployments,
	rollouts,
	servers,
	serviceRevisions,
	services,
} from "@/db/schema";
import {
	observedReadyPhases,
	runtimeExpectedStates,
} from "@/lib/deployment-status";
import { startMigrationInternal } from "@/lib/migrations";
import { sendRolloutCreated } from "@/lib/rollout-enqueue";
import type { ServiceRevisionActor } from "@/lib/service-revision-actor";
import { parseServiceRevisionSpec } from "@/lib/service-revision-changes";
import type { ServiceRevisionSpec } from "@/lib/service-revision-spec";
import { queueServicePlacementMove } from "@/lib/service-revisions";

export type OffloadService = {
	id: string;
	name: string;
	kind: "manual" | "automatic" | "stateful";
	blocker: string | null;
};

export type OffloadMove = Pick<OffloadService, "id" | "name" | "kind"> & {
	status: "waiting" | "moving" | "done" | "failed";
	error?: string;
};

export async function getOffloadTarget(sourceId: string, targetId: string) {
	const target = await db
		.select({
			id: servers.id,
			name: servers.name,
			status: servers.status,
			wireguardIp: servers.wireguardIp,
			isProxy: servers.isProxy,
			maintenanceMode: servers.maintenanceMode,
		})
		.from(servers)
		.where(eq(servers.id, targetId))
		.then((rows) => rows[0]);
	if (!target) throw new Error("Destination server not found");
	if (target.id === sourceId)
		throw new Error("Choose a different destination server");
	if (target.status !== "online")
		throw new Error(`Server ${target.name} is not online`);
	if (!target.wireguardIp)
		throw new Error(`Server ${target.name} has no WireGuard IP`);
	if (target.maintenanceMode)
		throw new Error(`Server ${target.name} is in maintenance mode`);
	return target;
}

/** Lists the services running on a server and what stops each from moving. */
export async function getOffloadServices(
	sourceId: string,
	targetId: string | null,
): Promise<OffloadService[]> {
	const [target, rows, storageConfig] = await Promise.all([
		targetId ? getOffloadTarget(sourceId, targetId) : null,
		db
			.select({
				id: services.id,
				name: services.name,
				migrationStatus: services.migrationStatus,
				trafficState: deployments.trafficState,
				specification: serviceRevisions.specification,
			})
			.from(deployments)
			.innerJoin(services, eq(services.id, deployments.serviceId))
			.innerJoin(
				serviceRevisions,
				eq(serviceRevisions.id, deployments.serviceRevisionId),
			)
			.where(
				and(
					eq(deployments.serverId, sourceId),
					inArray(deployments.runtimeDesiredState, runtimeExpectedStates),
					isNull(services.deletedAt),
				),
			)
			.orderBy(services.name, services.id),
		getBackupStorageConfig(),
	]);

	const byService = new Map<string, (typeof rows)[number]>();
	for (const row of rows) {
		if (!byService.has(row.id) || row.trafficState === "active") {
			byService.set(row.id, row);
		}
	}

	return [...byService.values()].map((row) => {
		const base = { id: row.id, name: row.name };
		let specification: ServiceRevisionSpec;
		try {
			specification = parseServiceRevisionSpec(row.specification);
		} catch {
			return {
				...base,
				kind: "manual" as const,
				blocker: "Its deployed configuration is invalid",
			};
		}
		if (specification.stateful) {
			let blocker: string | null = null;
			if (row.migrationStatus) {
				blocker = "It has an unfinished migration";
			} else if (specification.volumes.length === 0) {
				blocker = "It has no volumes to migrate";
			} else if (!storageConfig) {
				blocker = "Backup storage is not configured";
			}
			return { ...base, kind: "stateful" as const, blocker };
		}
		if (specification.placement.mode === "automatic") {
			return { ...base, kind: "automatic" as const, blocker: null };
		}
		let blocker: string | null = null;
		if (specification.volumes.length > 0) {
			blocker = "It has volumes but is not stateful";
		} else if (specification.serverless.enabled && target && !target.isProxy) {
			blocker = "Serverless services need a proxy server";
		}
		return { ...base, kind: "manual" as const, blocker };
	});
}

type OffloadContext = {
	offloadId: string;
	sourceServerId: string;
	targetServerId: string;
	startedAt: Date;
	actor: ServiceRevisionActor | null;
};

async function advanceStatelessMove(
	move: OffloadMove,
	context: OffloadContext,
): Promise<OffloadMove> {
	// Deterministic, so a retried step finds its rollout instead of adding one.
	const rolloutId = `offload-${context.offloadId}-${move.id}`;
	if (move.status === "waiting") {
		const result = await queueServicePlacementMove({
			rolloutId,
			serviceId: move.id,
			sourceServerId: context.sourceServerId,
			targetServerId: context.targetServerId,
			actor: context.actor,
		});
		if (result === "busy") return move;
		if (result === "not_on_source") return { ...move, status: "done" };
		await sendRolloutCreated(rolloutId, move.id);
		return { ...move, status: "moving" };
	}
	const rollout = await db
		.select({ status: rollouts.status, currentStage: rollouts.currentStage })
		.from(rollouts)
		.where(eq(rollouts.id, rolloutId))
		.then((rows) => rows[0]);
	if (rollout?.status === "completed") return { ...move, status: "done" };
	if (!rollout || ["failed", "rolled_back"].includes(rollout.status)) {
		throw new Error(
			`Deployment failed (${rollout?.currentStage ?? "rollout missing"})`,
		);
	}
	return move;
}

async function advanceStatefulMove(
	move: OffloadMove,
	context: OffloadContext,
): Promise<OffloadMove> {
	const service = await db
		.select({
			migrationStatus: services.migrationStatus,
			migrationTargetServerId: services.migrationTargetServerId,
			migrationError: services.migrationError,
		})
		.from(services)
		.where(and(eq(services.id, move.id), isNull(services.deletedAt)))
		.then((rows) => rows[0]);
	if (!service) return { ...move, status: "done" };

	if (move.status === "waiting") {
		const alreadyStarted =
			service.migrationStatus !== null &&
			service.migrationStatus !== "failed" &&
			service.migrationTargetServerId === context.targetServerId;
		if (!alreadyStarted) {
			await startMigrationInternal(
				move.id,
				context.targetServerId,
				context.actor,
			);
		}
		return { ...move, status: "moving" };
	}

	if (service.migrationStatus === "failed") {
		throw new Error(
			`Migration failed (${service.migrationError ?? "unknown error"}); the service may be stopped`,
		);
	}
	// The migration clears its status once the target rollout is queued, or when
	// it is cancelled, so only the rollout and deployment show the real outcome.
	if (service.migrationStatus) return move;

	const [rollout, ready] = await Promise.all([
		db
			.select({ status: rollouts.status, currentStage: rollouts.currentStage })
			.from(rollouts)
			.where(
				and(
					eq(rollouts.serviceId, move.id),
					gte(rollouts.createdAt, context.startedAt),
				),
			)
			.orderBy(desc(rollouts.createdAt), desc(rollouts.id))
			.limit(1)
			.then((rows) => rows[0]),
		db
			.select({ id: deployments.id })
			.from(deployments)
			.where(
				and(
					eq(deployments.serviceId, move.id),
					eq(deployments.serverId, context.targetServerId),
					eq(deployments.trafficState, "active"),
					inArray(deployments.observedPhase, observedReadyPhases),
				),
			)
			.limit(1)
			.then((rows) => rows[0]),
	]);
	if (!rollout) {
		throw new Error("Migration was cancelled; the service may be stopped");
	}
	if (["failed", "rolled_back"].includes(rollout.status)) {
		throw new Error(
			`Failed to start on the destination (${rollout.currentStage ?? "unknown stage"}); the service may be stopped`,
		);
	}
	return rollout.status === "completed" && ready
		? { ...move, status: "done" }
		: move;
}

/** Stateless moves run together; stateful ones follow one at a time. */
export async function advanceOffload(
	moves: OffloadMove[],
	context: OffloadContext,
): Promise<OffloadMove[]> {
	const advance = async (
		move: OffloadMove,
		run: typeof advanceStatelessMove,
	): Promise<OffloadMove> => {
		try {
			return await run(move, context);
		} catch (error) {
			console.error(`[offload] failed to move ${move.name}:`, error);
			return {
				...move,
				status: "failed",
				error: error instanceof Error ? error.message : "Unknown error",
			};
		}
	};

	const next = [...moves];
	for (const [index, move] of next.entries()) {
		if (move.kind !== "stateful" && isOffloadMovePending(move)) {
			next[index] = await advance(move, advanceStatelessMove);
		}
	}
	const pendingIndex = next.findIndex(isOffloadMovePending);
	if (pendingIndex !== -1 && next[pendingIndex].kind === "stateful") {
		const statelessPending = next.some(
			(move) => move.kind !== "stateful" && isOffloadMovePending(move),
		);
		if (!statelessPending) {
			next[pendingIndex] = await advance(
				next[pendingIndex],
				advanceStatefulMove,
			);
		}
	}
	return next;
}

export function isOffloadMovePending(move: OffloadMove): boolean {
	return move.status === "waiting" || move.status === "moving";
}
