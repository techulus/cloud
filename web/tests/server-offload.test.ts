import { describe, expect, it } from "vitest";
import { movePlacements } from "@/lib/service-revision-spec";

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
