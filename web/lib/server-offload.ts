import { and, asc, eq, gte, inArray, isNull } from "drizzle-orm";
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
	isObservedReady,
	runtimeExpectedStates,
} from "@/lib/deployment-status";
import { startMigrationInternal } from "@/lib/migrations";
import { sendRolloutCreated } from "@/lib/rollout-enqueue";
import type { ServiceRevisionActor } from "@/lib/service-revision-actor";
import { parseServiceRevisionSpec } from "@/lib/service-revision-changes";
import type { ServiceRevisionSpec } from "@/lib/service-revision-spec";
import {
	queueServicePlacementMove,
	saveMovedPlacement,
} from "@/lib/service-revisions";

export type OffloadService = {
	id: string;
	name: string;
	kind: "manual" | "automatic" | "stateful";
	blocker: string | null;
	warning: string | null;
};

export type OffloadMove = Pick<OffloadService, "id" | "name" | "kind"> & {
	status: "waiting" | "moving" | "done" | "failed";
	error?: string;
};

export async function getOffloadTarget(
	sourceId: string,
	targetId: string,
	executor: Pick<typeof db, "select"> = db,
) {
	const target = await executor
		.select({
			id: servers.id,
			name: servers.name,
			status: servers.status,
			wireguardIp: servers.wireguardIp,
			isProxy: servers.isProxy,
			maintenanceMode: servers.maintenanceMode,
			meta: servers.meta,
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

export function getOffloadBlocker(input: {
	specification: ServiceRevisionSpec;
	migrationStatus: string | null;
	isReady: boolean;
	hasBackupStorage: boolean;
	requiresProxy: boolean;
	/** Architectures the deployed image is known to run on. */
	builtArchs: string[];
	target: { name: string; isProxy: boolean; arch?: string } | null;
}): string | null {
	const { specification, target } = input;
	if (specification.stateful) {
		if (input.migrationStatus) return "It has an unfinished migration";
		if (specification.volumes.length === 0)
			return "It has no volumes to migrate";
		if (!input.hasBackupStorage) return "Backup storage is not configured";
		if (!input.isReady) return "It must be running and healthy to move";
	} else if (specification.volumes.length > 0) {
		return "It has volumes but is not stateful";
	}
	if (!target) return null;
	if (input.requiresProxy && !target.isProxy)
		return "Serverless services need a proxy server";
	if (
		specification.source.type === "github" &&
		isArchMismatch(input.builtArchs, target.arch)
	)
		return `Its image was not built for ${target.arch}, which ${target.name} uses`;
	return null;
}

function isArchMismatch(knownArchs: string[], targetArch?: string): boolean {
	return (
		targetArch !== undefined &&
		knownArchs.length > 0 &&
		!knownArchs.includes(targetArch)
	);
}

/** Lists the services running on a server and what stops each from moving. */
export async function getOffloadServices(
	sourceId: string,
	targetId: string | null,
): Promise<OffloadService[]> {
	const [target, rows, storageConfig, allServers] = await Promise.all([
		targetId ? getOffloadTarget(sourceId, targetId) : null,
		db
			.select({
				id: services.id,
				name: services.name,
				migrationStatus: services.migrationStatus,
				serverlessEnabled: services.serverlessEnabled,
				trafficState: deployments.trafficState,
				observedPhase: deployments.observedPhase,
				containerId: deployments.containerId,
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
		db.select({ id: servers.id, meta: servers.meta }).from(servers),
	]);
	const archById = new Map(
		allServers.map((server) => [server.id, server.meta?.arch]),
	);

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
				warning: null,
			};
		}
		if (
			!specification.stateful &&
			specification.placement.mode === "automatic"
		) {
			return {
				...base,
				kind: "automatic" as const,
				blocker: null,
				warning: null,
			};
		}
		// Placed GitHub services are only built for the servers they run on.
		const builtArchs = specification.placements.flatMap(
			({ serverId }) => archById.get(serverId) ?? [],
		);
		const targetArch = target?.meta?.arch;
		return {
			...base,
			kind: specification.stateful
				? ("stateful" as const)
				: ("manual" as const),
			blocker: getOffloadBlocker({
				specification,
				migrationStatus: row.migrationStatus,
				isReady:
					row.trafficState === "active" &&
					isObservedReady(row.observedPhase) &&
					row.containerId !== null,
				hasBackupStorage: Boolean(storageConfig),
				// A stateful move deploys the current settings, not the deployed ones.
				requiresProxy: specification.stateful
					? row.serverlessEnabled
					: specification.serverless.enabled,
				builtArchs,
				target: target && {
					name: target.name,
					isProxy: target.isProxy,
					arch: targetArch,
				},
			}),
			warning:
				specification.source.type !== "github" &&
				isArchMismatch(builtArchs, targetArch)
					? `Check that its image supports ${targetArch}`
					: null,
		};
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
	if (rollout?.status === "completed") {
		try {
			await saveMovedPlacement(
				move.id,
				context.sourceServerId,
				context.targetServerId,
			);
		} catch (error) {
			// The service has moved, so retry on the next check instead of failing.
			console.error(`[offload] failed to save placement:`, error);
			return move;
		}
		return { ...move, status: "done" };
	}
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
			// Earlier moves can take hours, so check again before stopping it.
			const current = (
				await getOffloadServices(context.sourceServerId, context.targetServerId)
			).find((candidate) => candidate.id === move.id);
			if (!current) return { ...move, status: "done" };
			if (current.blocker) throw new Error(current.blocker);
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
	// it is cancelled, so only the rollout shows the real outcome.
	if (service.migrationStatus) return move;

	const candidates = await db
		.select({
			status: rollouts.status,
			currentStage: rollouts.currentStage,
			specification: serviceRevisions.specification,
		})
		.from(rollouts)
		.innerJoin(
			serviceRevisions,
			eq(serviceRevisions.id, rollouts.serviceRevisionId),
		)
		.where(
			and(
				eq(rollouts.serviceId, move.id),
				gte(rollouts.createdAt, context.startedAt),
			),
		)
		.orderBy(asc(rollouts.createdAt), asc(rollouts.id));
	// Other deploys may have run while this move waited; only the migration's
	// own rollout is the first to place the service on the destination.
	const rollout = candidates.find(({ specification }) =>
		parseServiceRevisionSpec(specification).placements.some(
			({ serverId }) => serverId === context.targetServerId,
		),
	);
	if (!rollout) {
		throw new Error("Migration was cancelled; the service may be stopped");
	}
	if (["failed", "rolled_back"].includes(rollout.status)) {
		throw new Error(
			`Failed to start on the destination (${rollout.currentStage ?? "unknown stage"}); the service may be stopped`,
		);
	}
	// A rollout only completes once healthy. The service may sleep or crash after
	// that, but it has still moved.
	return rollout.status === "completed" ? { ...move, status: "done" } : move;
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
			// react-doctor-disable-next-line react-doctor/async-await-in-loop -- each call only queues or checks a rollout, so running them in turn limits database load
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
