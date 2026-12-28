"use server";

import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { ZodError } from "zod";
import { db } from "@/db";
import { servers } from "@/db/schema";
import { enqueueAgentUpgrade } from "@/lib/agent-upgrades";
import { requireDeveloperRole, verifyDeleteConfirmation } from "@/lib/auth";
import { inngest } from "@/lib/inngest/client";
import { inngestEvents } from "@/lib/inngest/events";
import { nameSchema } from "@/lib/schemas";
import { getOffloadServices, getOffloadTarget } from "@/lib/server-offload";
import type { DeleteConfirmation } from "@/lib/two-factor";
import { getZodErrorMessage } from "@/lib/utils";

export async function createServer(name: string) {
	await requireDeveloperRole();
	try {
		const validatedName = nameSchema.parse(name);
		const id = randomBytes(12).toString("hex");
		const agentToken = randomBytes(32).toString("hex");
		const now = new Date();

		await db.insert(servers).values({
			id,
			name: validatedName,
			agentToken,
			tokenCreatedAt: now,
			createdAt: now,
		});

		return {
			id,
			name: validatedName,
			agentToken,
		};
	} catch (error) {
		if (error instanceof ZodError) {
			throw new Error(getZodErrorMessage(error, "Invalid server name"));
		}
		throw error;
	}
}

export async function deleteServer(
	id: string,
	confirmation?: DeleteConfirmation,
) {
	const session = await requireDeveloperRole();
	await verifyDeleteConfirmation(session, confirmation, "server");
	await db.delete(servers).where(eq(servers.id, id));
}

export async function updateServerName(id: string, name: string) {
	await requireDeveloperRole();
	try {
		const validatedName = nameSchema.parse(name);
		await db
			.update(servers)
			.set({ name: validatedName })
			.where(eq(servers.id, id));
	} catch (error) {
		if (error instanceof ZodError) {
			throw new Error(getZodErrorMessage(error, "Invalid server name"));
		}
		throw error;
	}
}

type ServerTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Serializes maintenance changes so a move's destination stays available. */
async function assertNotOffloadTarget(tx: ServerTransaction, serverId: string) {
	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtext('server-maintenance'))`,
	);
	const source = await tx
		.select({ name: servers.name })
		.from(servers)
		.where(
			and(
				eq(servers.offloadTargetServerId, serverId),
				eq(servers.offloadStatus, "running"),
			),
		)
		.limit(1)
		.then((rows) => rows[0]);
	if (source) {
		throw new Error(
			`Services are still being moved here from ${source.name}. Try again once that finishes`,
		);
	}
}

export async function setServerMaintenance(id: string, enabled: boolean) {
	await requireDeveloperRole();
	const updated = await db.transaction(async (tx) => {
		if (enabled) await assertNotOffloadTarget(tx, id);
		return tx
			.update(servers)
			.set({
				maintenanceMode: enabled,
				...(enabled
					? {}
					: {
							offloadStatus: null,
							offloadTargetServerId: null,
							offloadError: null,
							offloadStartedAt: null,
						}),
			})
			.where(
				and(
					eq(servers.id, id),
					enabled
						? undefined
						: or(
								isNull(servers.offloadStatus),
								ne(servers.offloadStatus, "running"),
							),
				),
			)
			.returning({ id: servers.id });
	});
	if (updated.length === 0) {
		throw new Error(
			enabled
				? "Server not found"
				: "Cannot leave maintenance mode while workloads are being offloaded",
		);
	}
	revalidatePath("/dashboard/servers");
	revalidatePath(`/dashboard/servers/${id}`);
}

export async function getServerOffloadServices(
	sourceServerId: string,
	targetServerId: string | null,
) {
	await requireDeveloperRole();
	return getOffloadServices(sourceServerId, targetServerId);
}

export async function startServerOffload(
	sourceServerId: string,
	targetServerId: string,
) {
	const session = await requireDeveloperRole();
	const services = await getOffloadServices(sourceServerId, targetServerId);
	if (
		!services.some(
			(service) => service.kind !== "automatic" && !service.blocker,
		)
	) {
		throw new Error("No services can be moved to this server");
	}

	const started = await db.transaction(async (tx) => {
		await assertNotOffloadTarget(tx, sourceServerId);
		// Repeat under the lock: the destination may have just entered maintenance.
		await getOffloadTarget(sourceServerId, targetServerId, tx);
		return tx
			.update(servers)
			.set({
				maintenanceMode: true,
				offloadStatus: "running",
				offloadTargetServerId: targetServerId,
				offloadError: null,
				offloadStartedAt: sql`now()`,
			})
			.where(
				and(
					eq(servers.id, sourceServerId),
					or(
						isNull(servers.offloadStatus),
						ne(servers.offloadStatus, "running"),
					),
				),
			)
			.returning({ id: servers.id });
	});
	if (started.length === 0) {
		throw new Error("Services are already being moved off this server");
	}

	const offloadId = randomUUID();
	try {
		await inngest.send(
			inngestEvents.serverOffloadStarted.create(
				{
					offloadId,
					sourceServerId,
					targetServerId,
					actor: session
						? {
								type: "user",
								userId: session.user.id,
								name: session.user.name,
							}
						: { type: "system" },
				},
				{ id: `server-offload-${offloadId}` },
			),
		);
	} catch (error) {
		await db
			.update(servers)
			.set({
				offloadStatus: "failed",
				offloadError: "Could not start moving services",
			})
			.where(eq(servers.id, sourceServerId));
		throw error;
	}
	revalidatePath("/dashboard/servers");
	revalidatePath(`/dashboard/servers/${sourceServerId}`);
}

export async function upgradeAgent(serverId: string, targetVersion: string) {
	await requireDeveloperRole();
	const result = await enqueueAgentUpgrade(serverId, targetVersion);
	revalidatePath("/dashboard/servers");
	revalidatePath(`/dashboard/servers/${serverId}`);
	return result;
}
