import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	backups: [] as Array<Record<string, unknown>>,
	backupFilter: vi.fn(),
	enqueueWork: vi.fn(),
}));

vi.mock("@/db", async () => {
	const { volumeBackups } =
		await vi.importActual<typeof import("@/db/schema")>("@/db/schema");
	return {
		db: {
			select: (fields?: unknown) => ({
				from: (table: unknown) => ({
					where: (condition: unknown) => {
						if (table !== volumeBackups)
							return Promise.resolve([{ id: "service-1" }]);
						if (fields) return Promise.resolve([{ status: "completed" }]);
						mocks.backupFilter(condition);
						return Promise.resolve(mocks.backups);
					},
				}),
			}),
			insert: () => ({
				values: async (value: Record<string, unknown>) => {
					mocks.backups.push({ ...value, checksum: "sha" });
				},
			}),
			update: () => ({
				set: () => ({
					where: () =>
						Object.assign(Promise.resolve(), {
							returning: () => Promise.resolve([]),
						}),
				}),
			}),
		},
	};
});
vi.mock("@/db/queries", () => ({
	getBackupStorageConfig: async () => ({ provider: "s3" }),
}));
vi.mock("@/lib/deploy-service", () => ({ deployServiceInternal: vi.fn() }));
vi.mock("@/lib/server-errors", () => ({ reportOperationFailure: vi.fn() }));
vi.mock("@/lib/work-queue", () => ({ enqueueWork: mocks.enqueueWork }));
vi.mock("@/lib/inngest/client", () => ({
	inngest: {
		createFunction: (_options: unknown, handler: unknown) => handler,
	},
}));

import { migrationWorkflow } from "@/lib/inngest/functions/migration-workflow";

describe("migration workflow", () => {
	it("restores only the backups made by this migration", async () => {
		const handler = migrationWorkflow as unknown as (
			input: unknown,
		) => Promise<{ reason: string }>;
		const result = await handler({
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
				waitForEvent: async () => null,
			},
			group: { parallel: (operation: () => unknown) => operation() },
		});

		expect(result.reason).toBe("restore_timeout");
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
		);
	});
});
