import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import {
	deployments,
	githubRepos,
	rollouts,
	secrets,
	servicePorts,
	serviceReplicas,
	serviceRevisions,
	services,
	serviceVolumes,
} from "@/db/schema";
import { isObservedReady } from "@/lib/deployment-status";
import {
	assertConfigurationVersion,
	resolvePersistedSourceFromRows,
} from "@/lib/public-api";
import type { ServiceRevisionActor } from "@/lib/service-revision-actor";
import { parseServiceRevisionSpec } from "@/lib/service-revision-changes";
import {
	buildServiceRevisionSpec,
	movePlacements,
	type ServiceRevisionSource,
	type ServiceRevisionSpec,
	type ServiceRevisionSpecOverrides,
} from "@/lib/service-revision-spec";

type RevisionTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function specificationsMatch(
	actual: unknown,
	expected: ServiceRevisionSpec,
): boolean {
	try {
		return (
			JSON.stringify(parseServiceRevisionSpec(actual)) ===
			JSON.stringify(expected)
		);
	} catch {
		return false;
	}
}

function assertMatchingGitHubBuildRevision(
	revision: typeof serviceRevisions.$inferSelect,
	input: {
		serviceId: string;
		image: string;
		commitSha: string;
		expectedRepository: string;
		expectedBranch: string;
	},
) {
	if (revision.serviceId !== input.serviceId) {
		throw new Error("Service revision idempotency conflict");
	}
	try {
		const specification = parseServiceRevisionSpec(revision.specification);
		if (
			specification.image !== input.image ||
			specification.source.type !== "github" ||
			specification.source.repository !== input.expectedRepository ||
			specification.source.branch !== input.expectedBranch ||
			specification.source.commitSha !== input.commitSha.toLowerCase()
		) {
			throw new Error("Service revision idempotency conflict");
		}
	} catch (error) {
		if (
			error instanceof Error &&
			error.message === "Service revision idempotency conflict"
		) {
			throw error;
		}
		throw new Error("Service revision idempotency conflict");
	}
}

function imageRepository(image: string): string {
	const digestIndex = image.indexOf("@");
	if (digestIndex > 0) return image.slice(0, digestIndex);
	const lastColon = image.lastIndexOf(":");
	return lastColon > image.lastIndexOf("/") ? image.slice(0, lastColon) : image;
}

async function createServiceRevisionSnapshot(
	tx: RevisionTransaction,
	input: {
		id: string;
		serviceId: string;
		actor: ServiceRevisionActor | null;
		overrides?: ServiceRevisionSpecOverrides;
	},
) {
	const existing = await tx
		.select()
		.from(serviceRevisions)
		.where(eq(serviceRevisions.id, input.id))
		.then((rows) => rows[0]);
	if (existing) {
		if (existing.serviceId !== input.serviceId) {
			throw new Error("Service revision idempotency conflict");
		}
		return existing;
	}

	const service = await tx
		.select()
		.from(services)
		.where(and(eq(services.id, input.serviceId), isNull(services.deletedAt)))
		.then((rows) => rows[0]);

	if (!service) throw new Error("Service not found");

	const [placements, ports, revisionSecrets, volumes] = await Promise.all([
		tx
			.select({
				serverId: serviceReplicas.serverId,
				count: serviceReplicas.count,
			})
			.from(serviceReplicas)
			.where(eq(serviceReplicas.serviceId, input.serviceId)),
		tx
			.select()
			.from(servicePorts)
			.where(eq(servicePorts.serviceId, input.serviceId)),
		tx
			.select({
				key: secrets.key,
				encryptedValue: secrets.encryptedValue,
				updatedAt: secrets.updatedAt,
			})
			.from(secrets)
			.where(eq(secrets.serviceId, input.serviceId)),
		tx
			.select({
				name: serviceVolumes.name,
				containerPath: serviceVolumes.containerPath,
			})
			.from(serviceVolumes)
			.where(eq(serviceVolumes.serviceId, input.serviceId)),
	]);

	const specification = buildServiceRevisionSpec(
		{
			service,
			placements,
			ports,
			secrets: revisionSecrets,
			volumes,
		},
		input.overrides,
	);
	const revision = await tx
		.insert(serviceRevisions)
		.values({
			id: input.id,
			serviceId: input.serviceId,
			specification,
			actor: input.actor,
		})
		.onConflictDoNothing({ target: serviceRevisions.id })
		.returning()
		.then((rows) => rows[0]);

	if (revision) return revision;

	const conflictingRevision = await tx
		.select()
		.from(serviceRevisions)
		.where(eq(serviceRevisions.id, input.id))
		.then((rows) => rows[0]);
	if (
		!conflictingRevision ||
		conflictingRevision.serviceId !== input.serviceId ||
		!specificationsMatch(conflictingRevision.specification, specification)
	) {
		throw new Error("Service revision idempotency conflict");
	}
	return conflictingRevision;
}

export async function createGitHubBuildServiceRevision(input: {
	id: string;
	serviceId: string;
	image: string;
	commitSha: string;
	expectedRepository: string;
	expectedBranch: string;
	expectedVersion?: string;
	actor: ServiceRevisionActor | null;
}) {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${input.serviceId}))`,
		);
		const existing = await tx
			.select()
			.from(serviceRevisions)
			.where(eq(serviceRevisions.id, input.id))
			.then((rows) => rows[0]);
		if (existing) {
			assertMatchingGitHubBuildRevision(existing, input);
			return existing;
		}
		if (input.expectedVersion) {
			await assertConfigurationVersion(
				tx,
				input.serviceId,
				input.expectedVersion,
			);
		}

		const [service, repo] = await Promise.all([
			tx
				.select()
				.from(services)
				.where(
					and(eq(services.id, input.serviceId), isNull(services.deletedAt)),
				)
				.then((rows) => rows[0]),
			tx
				.select()
				.from(githubRepos)
				.where(eq(githubRepos.serviceId, input.serviceId))
				.then((rows) => rows[0]),
		]);
		if (!service || service.sourceType !== "github") {
			throw new Error("Active GitHub service not found");
		}

		const currentSource = resolvePersistedSourceFromRows(service, repo);
		if (
			currentSource.type !== "github" ||
			!currentSource.repository ||
			currentSource.repository !== input.expectedRepository ||
			currentSource.branch !== input.expectedBranch
		) {
			throw new Error("GitHub source changed while resolving the build commit");
		}

		const source: ServiceRevisionSource = {
			type: "github",
			repository: currentSource.repository,
			repositoryId: repo?.repoId ?? null,
			branch: currentSource.branch,
			commitSha: input.commitSha,
			rootDir: currentSource.rootDir?.trim() || null,
			authentication: repo
				? {
						type: "github_app",
						installationId: repo.installationId,
					}
				: { type: "anonymous" },
		};

		return createServiceRevisionSnapshot(tx, {
			id: input.id,
			serviceId: input.serviceId,
			actor: input.actor,
			overrides: {
				image: input.image,
				source,
				allowNoPlacements: true,
			},
		});
	});
}

export async function cloneGitHubBuildServiceRevision(input: {
	serviceId: string;
	sourceRevisionId: string;
	actor: ServiceRevisionActor | null;
}) {
	return db.transaction(async (tx) => {
		const [sourceRevision, activeService] = await Promise.all([
			tx
				.select()
				.from(serviceRevisions)
				.where(
					and(
						eq(serviceRevisions.id, input.sourceRevisionId),
						eq(serviceRevisions.serviceId, input.serviceId),
					),
				)
				.then((rows) => rows[0]),
			tx
				.select({ id: services.id })
				.from(services)
				.where(
					and(eq(services.id, input.serviceId), isNull(services.deletedAt)),
				)
				.then((rows) => rows[0]),
		]);
		if (!sourceRevision) throw new Error("Build service revision not found");
		if (!activeService) throw new Error("Active service not found");

		const sourceSpecification = parseServiceRevisionSpec(
			sourceRevision.specification,
		);
		if (sourceSpecification.source.type !== "github") {
			throw new Error("Build service revision is not a GitHub revision");
		}

		const id = randomUUID();
		const specification: ServiceRevisionSpec = {
			...sourceSpecification,
			image: `${imageRepository(sourceSpecification.image)}:revision-${id}`,
		};
		const revision = await tx
			.insert(serviceRevisions)
			.values({
				id,
				serviceId: input.serviceId,
				specification,
				actor: input.actor,
			})
			.returning()
			.then((rows) => rows[0]);
		if (!revision) throw new Error("Failed to create retry service revision");
		return revision;
	});
}

export async function createRolloutWithServiceRevision(
	serviceId: string,
	actor: ServiceRevisionActor | null,
	runtimeBaseRevisionId?: string,
	expectedVersion?: string,
) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${serviceId}))`);
		if (expectedVersion) {
			await assertConfigurationVersion(tx, serviceId, expectedVersion);
		}
		let overrides: ServiceRevisionSpecOverrides | undefined;
		if (runtimeBaseRevisionId) {
			const baseRevision = await tx
				.select({
					specification: serviceRevisions.specification,
				})
				.from(serviceRevisions)
				.where(
					and(
						eq(serviceRevisions.id, runtimeBaseRevisionId),
						eq(serviceRevisions.serviceId, serviceId),
					),
				)
				.then((rows) => rows[0]);
			if (!baseRevision) {
				throw new Error("Runtime base service revision not found");
			}
			const baseSpecification = parseServiceRevisionSpec(
				baseRevision.specification,
			);
			if (baseSpecification.source.type !== "github") {
				throw new Error("GitHub runtime base revision is not a GitHub build");
			}
			overrides = {
				image: baseSpecification.image,
				source: baseSpecification.source,
			};
		}
		const revision = await createServiceRevisionSnapshot(tx, {
			id: randomUUID(),
			serviceId,
			actor,
			overrides,
		});
		const rolloutId = randomUUID();
		await tx.insert(rollouts).values({
			id: rolloutId,
			serviceId,
			serviceRevisionId: revision.id,
			status: "queued",
			currentStage: "queued",
		});
		return { rolloutId, revision };
	});
}

/** Clone the deployed specification, never mutable service configuration. */
export async function cloneActiveRevisionAndQueueSystemRollout(
	serviceId: string,
	sourceRevisionId?: string,
) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${serviceId}))`);
		const activeService = await tx
			.select({ id: services.id })
			.from(services)
			.where(and(eq(services.id, serviceId), isNull(services.deletedAt)))
			.then((rows) => rows[0]);
		if (!activeService) throw new Error("Service not found");
		const pending = await tx
			.select({ id: rollouts.id })
			.from(rollouts)
			.where(
				and(
					eq(rollouts.serviceId, serviceId),
					inArray(rollouts.status, ["queued", "in_progress"]),
				),
			)
			.limit(1)
			.then((rows) => rows[0]);
		if (pending) return { rolloutId: pending.id, created: false };
		const active = await tx
			.select({ specification: serviceRevisions.specification })
			.from(serviceRevisions)
			.innerJoin(
				deployments,
				eq(deployments.serviceRevisionId, serviceRevisions.id),
			)
			.where(
				and(
					eq(serviceRevisions.serviceId, serviceId),
					...(sourceRevisionId
						? [eq(serviceRevisions.id, sourceRevisionId)]
						: []),
					inArray(deployments.runtimeDesiredState, ["running", "stopped"]),
					eq(deployments.trafficState, "active"),
				),
			)
			.orderBy(desc(deployments.createdAt), desc(deployments.id))
			.limit(1)
			.then((rows) => rows[0]);
		if (!active) throw new Error("Service has no active revision");
		const revisionId = randomUUID();
		await tx.insert(serviceRevisions).values({
			id: revisionId,
			serviceId,
			specification: active.specification,
			actor: { type: "system" },
		});
		const rolloutId = randomUUID();
		await tx.insert(rollouts).values({
			id: rolloutId,
			serviceId,
			serviceRevisionId: revisionId,
			status: "queued",
			currentStage: "queued",
		});
		return { rolloutId, created: true };
	});
}

/**
 * Queue a rollout of the deployed revision with one server's replicas moved to
 * another. Pending configuration changes are not deployed. The configured
 * placement is only updated by saveMovedPlacement, once the rollout succeeds.
 */
export async function queueServicePlacementMove(input: {
	rolloutId: string;
	serviceId: string;
	sourceServerId: string;
	targetServerId: string;
	actor: ServiceRevisionActor | null;
}): Promise<"queued" | "busy" | "not_on_source"> {
	const { rolloutId, serviceId, sourceServerId, targetServerId } = input;
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${serviceId}))`);
		const existing = await tx
			.select({ id: rollouts.id })
			.from(rollouts)
			.where(eq(rollouts.id, rolloutId))
			.then((rows) => rows[0]);
		if (existing) return "queued";
		const pending = await tx
			.select({ id: rollouts.id })
			.from(rollouts)
			.where(
				and(
					eq(rollouts.serviceId, serviceId),
					inArray(rollouts.status, ["queued", "in_progress"]),
				),
			)
			.limit(1)
			.then((rows) => rows[0]);
		if (pending) return "busy";

		const active = await tx
			.select({ specification: serviceRevisions.specification })
			.from(serviceRevisions)
			.innerJoin(
				deployments,
				eq(deployments.serviceRevisionId, serviceRevisions.id),
			)
			.innerJoin(services, eq(services.id, serviceRevisions.serviceId))
			.where(
				and(
					eq(serviceRevisions.serviceId, serviceId),
					isNull(services.deletedAt),
					inArray(deployments.runtimeDesiredState, ["running", "stopped"]),
					eq(deployments.trafficState, "active"),
				),
			)
			.orderBy(desc(deployments.createdAt), desc(deployments.id))
			.limit(1)
			.then((rows) => rows[0]);
		if (!active) throw new Error("Service has no active deployment");
		const specification = parseServiceRevisionSpec(active.specification);
		if (
			!specification.placements.some(
				(placement) => placement.serverId === sourceServerId,
			)
		) {
			return "not_on_source";
		}

		const revisionId = randomUUID();
		await tx.insert(serviceRevisions).values({
			id: revisionId,
			serviceId,
			specification: {
				...specification,
				placements: movePlacements(
					specification.placements,
					sourceServerId,
					targetServerId,
				),
			},
			actor: input.actor,
		});
		await tx.insert(rollouts).values({
			id: rolloutId,
			serviceId,
			serviceRevisionId: revisionId,
			status: "queued",
			currentStage: "queued",
		});
		return "queued";
	});
}

/** Point the configured placement at the server a service was moved to. */
export async function saveMovedPlacement(
	serviceId: string,
	sourceServerId: string,
	targetServerId: string,
) {
	await db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${serviceId}))`);
		const configured = await tx
			.select({
				serverId: serviceReplicas.serverId,
				count: serviceReplicas.count,
			})
			.from(serviceReplicas)
			.where(eq(serviceReplicas.serviceId, serviceId));
		if (!configured.some((replica) => replica.serverId === sourceServerId)) {
			return;
		}
		await tx
			.delete(serviceReplicas)
			.where(eq(serviceReplicas.serviceId, serviceId));
		await tx
			.insert(serviceReplicas)
			.values(
				movePlacements(configured, sourceServerId, targetServerId).map(
					(placement) => ({ id: randomUUID(), serviceId, ...placement }),
				),
			);
	});
}

export const AUTOSCALE_ATTEMPT_COOLDOWN_MS = 10 * 60 * 1000;

/** Compare the sampled active fleet under the service lock before scaling it. */
export async function cloneActiveRevisionForAutoscaling(input: {
	serviceId: string;
	expectedRevisionId: string;
	expectedDeploymentIds: string[];
	expectedDeploymentCount: number;
	expectedMinReplicas: number;
	expectedMaxReplicas: number;
	targetReplicas: number;
	now?: Date;
}) {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${input.serviceId}))`,
		);
		const service = await tx
			.select({
				id: services.id,
				deletedAt: services.deletedAt,
				migrationStatus: services.migrationStatus,
				lastAutoscaleAttemptAt: services.lastAutoscaleAttemptAt,
			})
			.from(services)
			.where(eq(services.id, input.serviceId))
			.then((rows) => rows[0]);
		if (!service || service.deletedAt || service.migrationStatus)
			return { created: false, reason: "service-unavailable" } as const;
		const now = input.now ?? new Date();
		if (
			service.lastAutoscaleAttemptAt &&
			now.getTime() - service.lastAutoscaleAttemptAt.getTime() <
				AUTOSCALE_ATTEMPT_COOLDOWN_MS
		)
			return { created: false, reason: "cooldown" } as const;
		const pending = await tx
			.select({ id: rollouts.id })
			.from(rollouts)
			.where(
				and(
					eq(rollouts.serviceId, input.serviceId),
					inArray(rollouts.status, ["queued", "in_progress"]),
				),
			)
			.limit(1)
			.then((rows) => rows[0]);
		if (pending) return { created: false, reason: "pending-rollout" } as const;
		const active = await tx
			.select({
				id: deployments.id,
				revisionId: deployments.serviceRevisionId,
				runtimeDesiredState: deployments.runtimeDesiredState,
				observedPhase: deployments.observedPhase,
				specification: serviceRevisions.specification,
			})
			.from(deployments)
			.innerJoin(
				serviceRevisions,
				eq(serviceRevisions.id, deployments.serviceRevisionId),
			)
			.where(
				and(
					eq(deployments.serviceId, input.serviceId),
					eq(deployments.trafficState, "active"),
					inArray(deployments.runtimeDesiredState, ["running", "stopped"]),
				),
			)
			.orderBy(deployments.id);
		const expectedIds = new Set(input.expectedDeploymentIds);
		if (
			expectedIds.size !== input.expectedDeploymentCount ||
			active.length !== expectedIds.size ||
			active.some(
				(deployment) =>
					!expectedIds.has(deployment.id) ||
					deployment.revisionId !== input.expectedRevisionId ||
					deployment.runtimeDesiredState !== "running" ||
					!isObservedReady(deployment.observedPhase),
			)
		)
			return { created: false, reason: "stale-topology" } as const;
		const source = active[0];
		if (!source) return { created: false, reason: "stale-topology" } as const;
		const specification = parseServiceRevisionSpec(source.specification);
		const autoscaling = specification.autoscaling;
		const targetDelta = input.targetReplicas - active.length;
		const scalesUpWithinPolicy =
			autoscaling?.enabled === true &&
			targetDelta > 0 &&
			input.targetReplicas <= autoscaling.maxReplicas &&
			(active.length >= autoscaling.minReplicas ||
				input.targetReplicas >= autoscaling.minReplicas);
		const scalesDownOne =
			autoscaling?.enabled === true &&
			targetDelta === -1 &&
			active.length <= autoscaling.maxReplicas &&
			input.targetReplicas >= autoscaling.minReplicas;
		const clampsToMaximum =
			autoscaling?.enabled === true &&
			active.length > autoscaling.maxReplicas &&
			input.targetReplicas === autoscaling.maxReplicas;
		if (
			specification.placement.mode !== "automatic" ||
			!autoscaling?.enabled ||
			autoscaling.minReplicas !== input.expectedMinReplicas ||
			autoscaling.maxReplicas !== input.expectedMaxReplicas ||
			specification.placement.replicas !== active.length ||
			input.targetReplicas < 1 ||
			input.targetReplicas > 32 ||
			(!scalesUpWithinPolicy && !scalesDownOne && !clampsToMaximum)
		)
			return { created: false, reason: "stale-policy" } as const;

		// Cool down capacity/preflight failures as well as successful creations.
		await tx
			.update(services)
			.set({ lastAutoscaleAttemptAt: now })
			.where(eq(services.id, input.serviceId));
		const revisionId = randomUUID();
		await tx.insert(serviceRevisions).values({
			id: revisionId,
			serviceId: input.serviceId,
			specification: {
				...specification,
				placement: {
					...specification.placement,
					replicas: input.targetReplicas,
				},
			},
			actor: { type: "system" },
		});
		const rolloutId = randomUUID();
		await tx.insert(rollouts).values({
			id: rolloutId,
			serviceId: input.serviceId,
			serviceRevisionId: revisionId,
			status: "queued",
			currentStage: "queued",
		});
		return { created: true, rolloutId, revisionId } as const;
	});
}

export async function createRolloutForServiceRevision(
	serviceId: string,
	serviceRevisionId: string,
	artifactImageUri: string,
) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${serviceId}))`);
		const [revision, activeService, latestRevision] = await Promise.all([
			tx
				.select()
				.from(serviceRevisions)
				.where(
					and(
						eq(serviceRevisions.id, serviceRevisionId),
						eq(serviceRevisions.serviceId, serviceId),
					),
				)
				.then((rows) => rows[0]),
			tx
				.select({
					id: services.id,
					previewOfService: services.previewOfService,
				})
				.from(services)
				.where(and(eq(services.id, serviceId), isNull(services.deletedAt)))
				.then((rows) => rows[0]),
			tx
				.select({ id: serviceRevisions.id })
				.from(serviceRevisions)
				.where(eq(serviceRevisions.serviceId, serviceId))
				.orderBy(desc(serviceRevisions.createdAt), desc(serviceRevisions.id))
				.limit(1)
				.then((rows) => rows[0]),
		]);
		if (!revision) throw new Error("Service revision not found");
		if (!activeService) {
			return { rolloutId: null, revision, created: false };
		}
		if (
			activeService.previewOfService &&
			latestRevision?.id !== serviceRevisionId
		) {
			return { rolloutId: null, revision, created: false };
		}

		const specification = parseServiceRevisionSpec(revision.specification);
		if (specification.image !== artifactImageUri) {
			throw new Error("Built artifact does not match the service revision");
		}
		if (
			specification.placement.mode === "manual" &&
			!specification.placements.some((placement) => placement.count > 0)
		) {
			return { rolloutId: null, revision, created: false };
		}

		const rolloutId = randomUUID();
		const created = await tx
			.insert(rollouts)
			.values({
				id: rolloutId,
				serviceId,
				serviceRevisionId,
				status: "queued",
				currentStage: "queued",
			})
			.onConflictDoNothing({ target: rollouts.serviceRevisionId })
			.returning({ id: rollouts.id })
			.then((rows) => rows[0]);
		if (created) return { rolloutId: created.id, revision, created: true };

		const existing = await tx
			.select({ id: rollouts.id })
			.from(rollouts)
			.where(eq(rollouts.serviceRevisionId, serviceRevisionId))
			.then((rows) => rows[0]);
		if (!existing) throw new Error("Failed to create rollout");
		return { rolloutId: existing.id, revision, created: false };
	});
}

export async function getRolloutServiceRevision(rolloutId: string) {
	const result = await db
		.select({
			revision: serviceRevisions,
		})
		.from(rollouts)
		.innerJoin(
			serviceRevisions,
			eq(rollouts.serviceRevisionId, serviceRevisions.id),
		)
		.where(eq(rollouts.id, rolloutId))
		.then((rows) => rows[0]);

	if (!result) throw new Error("Rollout revision not found");
	return {
		...result.revision,
		specification: parseServiceRevisionSpec(result.revision.specification),
	};
}
