import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	backups: [] as Array<Record<string, unknown>>,
	backupStatuses: [] as string[],
	restoreStatuses: [] as string[],
	backupFilter: vi.fn(),
	enqueueWork: vi.fn(),
	deployServiceInternal: vi.fn(),
	updates: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/db", async () => {
	const { volumeBackups } =
		await vi.importActual<typeof import("@/db/schema")>("@/db/schema");
	// The last status repeats, so a list describes how a transfer progresses.
	const next = (statuses: string[]) => [
		{
			status: statuses.length > 1 ? statuses.shift() : statuses[0],
			error: "agent error",
		},
	];
	const write = {
		execute: async () => undefined,
		delete: () => ({ where: async () => undefined }),
		insert: () => ({
			values: async (value: Record<string, unknown>) => {
				if ("storagePath" in value) {
					mocks.backups.push({ ...value, checksum: "sha" });
				}
			},
		}),
		update: () => ({
			set: (value: Record<string, unknown>) => {
				mocks.updates.push(value);
				return {
					where: () =>
						Object.assign(Promise.resolve(), {
							returning: () => Promise.resolve([]),
						}),
				};
			},
		}),
	};
	return {
		db: {
			...write,
			transaction: (run: (tx: typeof write) => unknown) => run(write),
			select: (fields?: unknown) => ({
				from: (table: unknown) => ({
					innerJoin: () => ({
						where: async () => next(mocks.restoreStatuses),
					}),
					where: async (condition: unknown) => {
						if (table !== volumeBackups) return [{ id: "service-1" }];
						if (fields) return next(mocks.backupStatuses);
						mocks.backupFilter(condition);
						return mocks.backups;
					},
				}),
			}),
		},
	};
});
vi.mock("@/db/queries", () => ({
	getBackupStorageConfig: async () => ({ provider: "s3" }),
}));
vi.mock("@/lib/deploy-service", () => ({
	deployServiceInternal: mocks.deployServiceInternal,
}));
vi.mock("@/lib/server-errors", () => ({ reportOperationFailure: vi.fn() }));
vi.mock("@/lib/work-queue", () => ({ enqueueWork: mocks.enqueueWork }));
vi.mock("@/lib/inngest/client", () => ({
	inngest: {
		createFunction: (_options: unknown, handler: unknown) => handler,
	},
}));

import { migrationWorkflow } from "@/lib/inngest/functions/migration-workflow";

function runMigration() {
	const handler = migrationWorkflow as unknown as (
		input: unknown,
	) => Promise<{ status: string; reason?: string }>;
	return handler({
		event: {
			data: {
				serviceId: "service-1",
				sourceServerId: "source",
				targetServerId: "target",
				sourceDeploymentId: "deployment-1",
				sourceServiceRevisionId: "revision-1",
				sourceContainerId: "container-1",
				volumes: [{ id: "volume-1", name: "data" }],
			},
		},
		step: {
			run: (_name: string, operation: () => unknown) => operation(),
			sleep: async () => undefined,
		},
	});
}

describe("migration workflow", () => {
	beforeEach(() => {
		mocks.backups.length = 0;
		mocks.updates.length = 0;
		mocks.backupStatuses = ["completed"];
		mocks.restoreStatuses = ["completed"];
		vi.clearAllMocks();
	});

	it("restores only the backups made by this migration", async () => {
		await runMigration();

		const backupId = mocks.backups[0].id;
		const query = new PgDialect().sqlToQuery(
			mocks.backupFilter.mock.calls[0][0] as SQL,
		);
		expect(query.sql).toContain('"volume_backups"."id" in');
		expect(query.params).toContain(backupId);
		expect(mocks.enqueueWork).toHaveBeenCalledWith(
			"target",
			"restore_volume",
			expect.objectContaining({ backupId }),
			{ id: `migration-restore-${backupId}` },
		);
	});

	it("finishes from stored statuses without receiving any event", async () => {
		mocks.backupStatuses = ["pending", "completed"];
		mocks.restoreStatuses = ["pending", "processing", "completed"];

		expect((await runMigration()).status).toBe("completed");
		expect(mocks.deployServiceInternal).toHaveBeenCalledOnce();
	});

	it("does not start the target when the restore fails", async () => {
		mocks.restoreStatuses = ["processing", "failed"];

		expect((await runMigration()).reason).toBe("restore_failed");
		expect(mocks.updates).toContainEqual({
			migrationStatus: "failed",
			migrationError: "agent error",
		});
		expect(mocks.deployServiceInternal).not.toHaveBeenCalled();
	});

	it("gives up when a restore never finishes", async () => {
		mocks.restoreStatuses = ["processing"];

		expect((await runMigration()).reason).toBe("restore_timeout");
		expect(mocks.deployServiceInternal).not.toHaveBeenCalled();
	});
});
