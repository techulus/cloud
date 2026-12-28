import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { getBackupStorageConfig } from "@/db/queries";
import {
	deployments,
	serviceReplicas,
	services,
	volumeBackups,
	workQueue,
} from "@/db/schema";
import { deployServiceInternal } from "@/lib/deploy-service";
import { markDeploymentRemoved } from "@/lib/deployment-status";
import { reportOperationFailure } from "@/lib/server-errors";
import { enqueueWork } from "@/lib/work-queue";
import { inngest } from "../client";
import { inngestEvents } from "../events";

const activeMigrationStatuses: Array<
	NonNullable<typeof services.$inferSelect.migrationStatus>
> = ["stopping", "backing_up", "deploying_target", "restoring", "starting"];

// Every 5s for the first minute, then every 30s: about 30 minutes in total.
const FAST_STATUS_CHECKS = 12;
const MAX_STATUS_CHECKS = 70;

type TransferStatus = { status: string; error: string | null };

function restoreWorkId(backupId: string) {
	return `migration-restore-${backupId}`;
}

function summarizeTransfers(rows: TransferStatus[], expected: number) {
	const failure = rows.find((row) => row.status === "failed");
	if (failure) return { status: "failed" as const, error: failure.error };
	const isCompleted =
		rows.length === expected && rows.every((row) => row.status === "completed");
	return {
		status: isCompleted ? ("completed" as const) : ("pending" as const),
		error: null,
	};
}

async function markMigrationFailed(
	serviceId: string,
	failureStage: string,
	errorMessage: string,
) {
	const failed = await db
		.update(services)
		.set({ migrationStatus: "failed", migrationError: errorMessage })
		.where(
			and(
				eq(services.id, serviceId),
				inArray(services.migrationStatus, activeMigrationStatuses),
			),
		)
		.returning({ id: services.id })
		.then((rows) => rows[0]);
	if (failed) {
		reportOperationFailure("migration.failed", {
			occurrenceId: serviceId,
			reason: failureStage,
			tags: { serviceId, failureStage },
		});
	}
}

export const migrationWorkflow = inngest.createFunction(
	{
		id: "migration-workflow",
		triggers: [inngestEvents.migrationStarted],
		cancelOn: [
			{ event: inngestEvents.migrationCancelled, match: "data.serviceId" },
		],
	},
	async ({ event, step }) => {
		const {
			serviceId,
			targetServerId,
			sourceServerId,
			sourceDeploymentId,
			sourceServiceRevisionId,
			sourceContainerId,
			volumes,
			actor = null,
		} = event.data;

		// Reads the stored status rather than waiting for an event, which is lost
		// if the agent finishes before the workflow starts listening.
		const waitForTransfers = async (
			name: string,
			expected: number,
			readStatuses: () => Promise<TransferStatus[]>,
		) => {
			for (let check = 0; check < MAX_STATUS_CHECKS; check++) {
				const result = await step.run(`check-${name}-${check}`, async () =>
					summarizeTransfers(await readStatuses(), expected),
				);
				if (result.status !== "pending") return result;
				await step.sleep(
					`wait-${name}-${check}`,
					check < FAST_STATUS_CHECKS ? "5s" : "30s",
				);
			}
			return { status: "timed_out" as const, error: null };
		};

		const storageConfig = await step.run("validate-storage", async () => {
			const config = await getBackupStorageConfig();
			if (!config) {
				throw new Error("Backup storage not configured");
			}
			return config;
		});

		await step.run("get-service", async () => {
			const svc = await db
				.select()
				.from(services)
				.where(eq(services.id, serviceId))
				.then((r) => r[0]);

			if (!svc) {
				throw new Error("Service not found");
			}
		});

		await step.run("stop-source-volume", async () => {
			await db
				.update(services)
				.set({ migrationStatus: "stopping" })
				.where(eq(services.id, serviceId));

			await enqueueWork(sourceServerId, "stop", {
				deploymentId: sourceDeploymentId,
				containerId: sourceContainerId,
			});

			await db
				.update(deployments)
				.set(markDeploymentRemoved())
				.where(eq(deployments.id, sourceDeploymentId));
		});

		const backupIds = await step.run("start-backups", async () => {
			await db
				.update(services)
				.set({ migrationStatus: "backing_up" })
				.where(eq(services.id, serviceId));

			const ids: string[] = [];

			for (const volume of volumes) {
				const backupId = randomUUID();
				ids.push(backupId);
				const storagePath = `migrations/${serviceId}/${volume.name}/${backupId}.tar.gz`;

				await db.insert(volumeBackups).values({
					id: backupId,
					volumeId: volume.id,
					volumeName: volume.name,
					serviceId,
					serverId: sourceServerId,
					status: "pending",
					storagePath,
					isMigrationBackup: true,
				});

				await enqueueWork(sourceServerId, "backup_volume", {
					backupId,
					serviceId,
					containerId: sourceContainerId,
					volumeName: volume.name,
					storagePath,
					storageConfig: {
						provider: storageConfig.provider,
						bucket: storageConfig.bucket,
						region: storageConfig.region,
						endpoint: storageConfig.endpoint,
						accessKey: storageConfig.accessKey,
						secretKey: storageConfig.secretKey,
					},
				});
			}

			return ids;
		});

		const backupResult = await waitForTransfers(
			"backups",
			backupIds.length,
			() =>
				db
					.select({
						status: volumeBackups.status,
						error: volumeBackups.errorMessage,
					})
					.from(volumeBackups)
					.where(inArray(volumeBackups.id, backupIds)),
		);
		if (backupResult.status === "timed_out") {
			await step.run("handle-backup-timeout", async () => {
				await markMigrationFailed(
					serviceId,
					"backup_timeout",
					"Backup timed out",
				);
			});
			return { status: "failed", reason: "backup_timeout" };
		}
		if (backupResult.status === "failed") {
			await step.run("handle-backup-failure", async () => {
				await markMigrationFailed(
					serviceId,
					"backup_failed",
					backupResult.error || "Backup failed",
				);
			});
			return { status: "failed", reason: "backup_failed" };
		}

		const restoresQueued = await step.run("restore-volumes", async () => {
			await db
				.update(services)
				.set({ migrationStatus: "restoring" })
				.where(eq(services.id, serviceId));

			const backups = await db
				.select()
				.from(volumeBackups)
				.where(
					and(
						eq(volumeBackups.serviceId, serviceId),
						// Older migrations leave backups behind; restoring those would
						// overwrite current data.
						inArray(volumeBackups.id, backupIds),
						eq(volumeBackups.status, "completed"),
					),
				);
			const restorable = backups.flatMap(
				({ storagePath, checksum, ...rest }) =>
					storagePath && checksum ? [{ ...rest, storagePath, checksum }] : [],
			);
			if (restorable.length !== backupIds.length) return false;

			for (const backup of restorable) {
				await enqueueWork(
					targetServerId,
					"restore_volume",
					{
						backupId: backup.id,
						serviceId,
						volumeName: backup.volumeName,
						storagePath: backup.storagePath,
						expectedChecksum: backup.checksum,
						isMigrationRestore: true,
						storageConfig: {
							provider: storageConfig.provider,
							bucket: storageConfig.bucket,
							region: storageConfig.region,
							endpoint: storageConfig.endpoint,
							accessKey: storageConfig.accessKey,
							secretKey: storageConfig.secretKey,
						},
					},
					{ id: restoreWorkId(backup.id) },
				);
			}
			return true;
		});
		if (!restoresQueued) {
			await step.run("handle-incomplete-backups", async () => {
				await markMigrationFailed(
					serviceId,
					"backup_incomplete",
					"A volume backup is missing its archive or checksum",
				);
			});
			return { status: "failed", reason: "backup_incomplete" };
		}

		const restoreResult = await waitForTransfers(
			"restores",
			backupIds.length,
			() =>
				db
					.select({
						status: workQueue.status,
						error: volumeBackups.errorMessage,
					})
					.from(volumeBackups)
					.innerJoin(
						workQueue,
						eq(workQueue.id, sql`${restoreWorkId("")} || ${volumeBackups.id}`),
					)
					.where(inArray(volumeBackups.id, backupIds)),
		);
		if (restoreResult.status === "timed_out") {
			await step.run("handle-restore-timeout", async () => {
				await markMigrationFailed(
					serviceId,
					"restore_timeout",
					"Restore timed out",
				);
			});
			return { status: "failed", reason: "restore_timeout" };
		}
		if (restoreResult.status === "failed") {
			await step.run("handle-restore-failure", async () => {
				await markMigrationFailed(
					serviceId,
					"restore_failed",
					restoreResult.error || "Restore failed",
				);
			});
			return { status: "failed", reason: "restore_failed" };
		}

		await step.run("deploy-target", async () => {
			await db.transaction(async (tx) => {
				await tx.execute(
					sql`SELECT pg_advisory_xact_lock(hashtext(${serviceId}))`,
				);
				await tx
					.update(services)
					.set({ migrationStatus: "deploying_target" })
					.where(eq(services.id, serviceId));

				await tx
					.delete(serviceReplicas)
					.where(eq(serviceReplicas.serviceId, serviceId));

				await tx.insert(serviceReplicas).values({
					id: randomUUID(),
					serviceId,
					serverId: targetServerId,
					count: 1,
				});

				await tx
					.update(services)
					.set({ lockedServerId: targetServerId })
					.where(eq(services.id, serviceId));
			});

			await deployServiceInternal(serviceId, actor, {
				runtimeBaseRevisionId: sourceServiceRevisionId,
			});
		});

		await step.run("finalize-migration", async () => {
			await db
				.update(services)
				.set({
					migrationStatus: null,
					migrationTargetServerId: null,
					migrationBackupId: null,
					migrationError: null,
				})
				.where(eq(services.id, serviceId));
		});

		return { status: "completed", serviceId };
	},
);
