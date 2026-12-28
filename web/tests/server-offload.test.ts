import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	queryResults: [] as unknown[][],
	queueServicePlacementMove: vi.fn(),
	saveMovedPlacement: vi.fn(),
	startMigrationInternal: vi.fn(),
}));

vi.mock("@/db", () => ({
	db: {
		select: vi.fn(() => {
			const rows = mocks.queryResults.shift() ?? [];
			const query = Object.assign(Promise.resolve(rows), {
				from: () => query,
				innerJoin: () => query,
				where: () => query,
				orderBy: () => query,
			});
			return query;
		}),
	},
}));
vi.mock("@/db/queries", () => ({ getBackupStorageConfig: vi.fn() }));
vi.mock("@/lib/migrations", () => ({
	startMigrationInternal: mocks.startMigrationInternal,
}));
vi.mock("@/lib/service-revision-changes", () => ({
	parseServiceRevisionSpec: (specification: unknown) => specification,
}));
vi.mock("@/lib/rollout-enqueue", () => ({ sendRolloutCreated: vi.fn() }));
vi.mock("@/lib/service-revisions", () => ({
	queueServicePlacementMove: mocks.queueServicePlacementMove,
	saveMovedPlacement: mocks.saveMovedPlacement,
}));

import { advanceOffload, getOffloadBlocker } from "@/lib/server-offload";
import {
	movePlacements,
	type ServiceRevisionSpec,
} from "@/lib/service-revision-spec";

const context = {
	offloadId: "offload-1",
	sourceServerId: "source",
	targetServerId: "target",
	startedAt: new Date(),
	actor: null,
};

beforeEach(() => {
	mocks.queryResults.length = 0;
	mocks.saveMovedPlacement.mockReset();
	mocks.startMigrationInternal.mockReset();
});

describe("getOffloadBlocker", () => {
	const check = (
		overrides: Partial<Parameters<typeof getOffloadBlocker>[0]> = {},
		sourceType: "github" | "image" = "github",
	) =>
		getOffloadBlocker({
			specification: {
				stateful: true,
				volumes: [{ name: "data", containerPath: "/data" }],
				source: { type: sourceType },
			} as ServiceRevisionSpec,
			migrationStatus: null,
			isReady: true,
			hasBackupStorage: true,
			requiresProxy: false,
			builtArchs: ["amd64"],
			target: { name: "worker", isProxy: false, arch: "amd64" },
			...overrides,
		});

	it("allows a stateful service onto a compatible server", () => {
		expect(check()).toBeNull();
	});

	it("blocks a serverless stateful service from a non-proxy server", () => {
		expect(check({ requiresProxy: true })).toContain("proxy server");
	});

	it("blocks a stateful service that is asleep or unhealthy", () => {
		expect(check({ isReady: false })).toContain("running and healthy");
	});

	it("blocks GitHub images that were not built for the target", () => {
		const target = { name: "worker", isProxy: false, arch: "arm64" };
		expect(check({ target })).toContain("not built for arm64");
		expect(check({ target }, "image")).toBeNull();
	});
});

describe("advanceOffload", () => {
	const manual = {
		id: "service-1",
		name: "web",
		kind: "manual" as const,
		status: "moving" as const,
	};

	it("saves the new placement only after the rollout completes", async () => {
		mocks.queryResults.push([{ status: "failed", currentStage: "deploying" }]);
		expect((await advanceOffload([manual], context))[0].status).toBe("failed");
		expect(mocks.saveMovedPlacement).not.toHaveBeenCalled();

		mocks.queryResults.push([{ status: "completed" }]);
		expect((await advanceOffload([manual], context))[0].status).toBe("done");
		expect(mocks.saveMovedPlacement).toHaveBeenCalledWith(
			"service-1",
			"source",
			"target",
		);
	});

	it("tracks a stateful move by its own rollout, not other deploys", async () => {
		const stateful = {
			id: "db",
			name: "redis",
			kind: "stateful" as const,
			status: "moving" as const,
		};
		const unrelated = {
			status: "failed",
			specification: { placements: [{ serverId: "source", count: 1 }] },
		};
		const own = {
			status: "completed",
			specification: { placements: [{ serverId: "target", count: 1 }] },
		};
		mocks.queryResults.push([{ migrationStatus: null }], [unrelated, own]);
		expect((await advanceOffload([stateful], context))[0].status).toBe("done");

		mocks.queryResults.push([{ migrationStatus: null }], [unrelated]);
		expect((await advanceOffload([stateful], context))[0].error).toContain(
			"cancelled",
		);
	});

	it("does not stop a stateful service when the target became unavailable", async () => {
		mocks.queryResults.push(
			[{ migrationStatus: null, migrationTargetServerId: null }],
			[
				{
					id: "target",
					name: "worker",
					status: "online",
					wireguardIp: "10.0.0.2",
					maintenanceMode: true,
				},
			],
		);
		const [move] = await advanceOffload(
			[{ id: "db", name: "redis", kind: "stateful", status: "waiting" }],
			context,
		);
		expect(move.error).toContain("maintenance mode");
		expect(mocks.startMigrationInternal).not.toHaveBeenCalled();
	});
});

describe("movePlacements", () => {
	it("replaces the source server with the target", () => {
		expect(
			movePlacements(
				[
					{ serverId: "source", count: 2 },
					{ serverId: "other", count: 1 },
				],
				"source",
				"target",
			),
		).toEqual([
			{ serverId: "target", count: 2 },
			{ serverId: "other", count: 1 },
		]);
	});

	it("merges replicas when the target already runs the service", () => {
		expect(
			movePlacements(
				[
					{ serverId: "target", count: 1 },
					{ serverId: "source", count: 2 },
				],
				"source",
				"target",
			),
		).toEqual([{ serverId: "target", count: 3 }]);
	});

	it("leaves placements alone when the source is absent", () => {
		const placements = [{ serverId: "other", count: 1 }];
		expect(movePlacements(placements, "source", "target")).toEqual(placements);
	});
});
