import { describe, expect, it } from "vitest";
import {
	canonicalDesired,
	canonicalReplacementState,
	configurationVersion,
	planCanonicalConfiguration,
	replaceConfigurationSchema,
} from "@/lib/public-api";
import { parseConfigurationIfMatch } from "@/lib/public-api-routes";

const version = `sha256:${"a".repeat(64)}`;

describe("configuration plan protocol", () => {
	it.each([
		[null, null],
		[version, null],
		[`W/"${version}"`, null],
		[`"${version}", "${version}"`, null],
		[`"sha256:${"A".repeat(64)}"`, null],
		[`"${version}"`, version],
	])("parses If-Match %j", (input, expected) => {
		expect(parseConfigurationIfMatch(input)).toBe(expected);
	});

	// Deploys compare the version a plan promised with the saved rows, so the two
	// must agree or every deploy after an apply would be rejected as stale.
	it.each([
		{
			row: {
				sourceType: "image",
				image: "nginx:1.27",
				placementMode: "automatic",
				autoscalingEnabled: true,
				autoscalingMinReplicas: 2,
				autoscalingMaxReplicas: 8,
				resourceCpuLimit: 0.5,
				resourceMemoryLimitMb: 512,
				healthCheckCmd: "true",
				healthCheckInterval: 10,
				healthCheckTimeout: 5,
				healthCheckRetries: 3,
				healthCheckStartPeriod: 30,
			},
			source: { type: "image" as const, image: "nginx:1.27" },
			placements: [],
			input: {
				source: { image: "nginx:1.27", type: "image" },
				placement: {
					autoscaling: { maxReplicas: 8, minReplicas: 2, enabled: true },
					replicas: 4,
					mode: "automatic",
				},
				resources: { memoryMb: 512, cpuCores: 0.5 },
				healthCheck: {
					startPeriod: 30,
					retries: 3,
					timeout: 5,
					interval: 10,
					cmd: "true",
				},
			},
		},
		{
			row: { sourceType: "github", placementMode: "manual" },
			source: {
				type: "github" as const,
				repository: "https://github.com/Acme/web",
				branch: "main",
				rootDir: null,
			},
			placements: [
				{ serverId: "z", count: 1 },
				{ serverId: "a", count: 2 },
			],
			input: {
				source: {
					rootDir: null,
					branch: "main",
					repository: "https://github.com/acme/web",
					type: "github",
				},
				placement: {
					placements: [
						{ count: 1, serverId: "z" },
						{ count: 2, serverId: "a" },
					],
					mode: "manual",
				},
				resources: { cpuCores: null, memoryMb: null },
				healthCheck: null,
			},
		},
	])(
		"gives saved $source.type configuration the version its plan promised",
		({ row, source, placements, input }) => {
			const saved = canonicalReplacementState(
				{
					id: "service-1",
					name: "web",
					hostname: "web",
					startCommand: null,
					serverlessEnabled: false,
					...row,
				} as never,
				source,
				[
					{ port: 9000, isPublic: false, domain: null },
					{ port: 80, isPublic: true, domain: "example.com" },
				],
				placements,
				[{ path: "/daily", schedule: "0 5 * * *" }],
			);
			const desired = replaceConfigurationSchema.parse({
				crons: [{ schedule: "0 5 * * *", path: "/daily" }],
				startCommand: null,
				ports: [
					{ domain: "example.com", public: true, containerPort: 80 },
					{ public: false, containerPort: 9000 },
				],
				hostname: "web",
				name: "web",
				...input,
			});
			const previous = { ...saved, name: "old", ports: [] };
			expect(planCanonicalConfiguration(previous, desired).desiredVersion).toBe(
				configurationVersion(saved),
			);
		},
	);

	it("normalizes an omitted private port domain to the apply representation", () => {
		const desired = canonicalDesired({
			name: "web",
			source: { type: "image", image: "nginx:1.27" },
			hostname: "web",
			ports: [{ containerPort: 8080, public: false }],
			placement: { mode: "automatic", replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
		});
		expect(desired.ports).toEqual([
			{ containerPort: 8080, public: false, domain: null },
		]);
	});

	it("treats GitHub repository casing as the same repository identity", () => {
		const current = {
			name: "web",
			source: {
				type: "github" as const,
				repository: "https://github.com/Techulus/Cloud",
				branch: "main",
				rootDir: null,
			},
			hostname: "web",
			ports: [],
			placement: { mode: "automatic" as const, replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
			serverless: { enabled: false },
		};
		const result = planCanonicalConfiguration(current, {
			name: current.name,
			source: {
				...current.source,
				repository: "https://github.com/techulus/cloud",
			},
			hostname: current.hostname,
			ports: current.ports,
			placement: current.placement,
			healthCheck: current.healthCheck,
			startCommand: current.startCommand,
			resources: current.resources,
		});

		expect(result.action).toBe("noop");
		expect(result.changes).toEqual([]);
	});

	it("treats an echoed autoscaling placement as a no-op", () => {
		const current = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [],
			placement: {
				mode: "automatic" as const,
				autoscaling: { minReplicas: 2, maxReplicas: 8 },
			},
			healthCheck: null,
			startCommand: null,
			resources: { cpuCores: 1, memoryMb: 512 },
			serverless: { enabled: false },
		};
		const result = planCanonicalConfiguration(current, {
			name: current.name,
			source: current.source,
			hostname: current.hostname,
			ports: current.ports,
			placement: {
				mode: "automatic",
				replicas: 4,
				autoscaling: {
					enabled: true,
					minReplicas: 2,
					maxReplicas: 8,
				},
			},
			healthCheck: current.healthCheck,
			startCommand: current.startCommand,
			resources: current.resources,
		});

		expect(result.action).toBe("noop");
		expect(result.changes).toEqual([]);
		expect(result.desiredVersion).toBe(result.currentVersion);
	});

	it("sorts ports and manual placements deterministically", () => {
		const desired = canonicalDesired({
			name: "web",
			source: { type: "image", image: "nginx" },
			hostname: "web",
			ports: [
				{ containerPort: 9000, public: false },
				{ containerPort: 8000, public: false },
			],
			placement: {
				mode: "manual",
				placements: [
					{ serverId: "z", count: 1 },
					{ serverId: "a", count: 1 },
				],
			},
			healthCheck: null,
			startCommand: null,
			resources: null,
		});
		expect(desired.ports.map((port) => port.containerPort)).toEqual([
			8000, 9000,
		]);
		expect(
			desired.placement.mode === "manual" &&
				desired.placement.placements.map((placement) => placement.serverId),
		).toEqual(["a", "z"]);
	});

	it("sorts crons by path and includes schedule changes in the plan", () => {
		const desired = canonicalDesired({
			name: "web",
			source: { type: "image", image: "nginx" },
			hostname: "web",
			ports: [],
			placement: { mode: "automatic", replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
			crons: [
				{ path: "/z", schedule: "0 5 * * *" },
				{ path: "/a", schedule: "0 6 * * *" },
			],
		});
		expect(desired.crons.map((cron) => cron.path)).toEqual(["/a", "/z"]);

		const result = planCanonicalConfiguration(
			{
				...desired,
				serverless: { enabled: false },
				crons: [{ path: "/a", schedule: "0 7 * * *" }],
			},
			{ ...desired, source: { type: "image", image: "nginx" } },
		);
		expect(result.changes).toContainEqual({
			field: "crons",
			from: [{ path: "/a", schedule: "0 7 * * *" }],
			to: desired.crons,
		});
	});

	it("excludes cron runtime summaries from configuration identity", () => {
		const definition = { path: "/job", schedule: "0 5 * * *" };
		const currentCron = {
			...definition,
			id: "cron-1",
			lastStatus: "succeeded",
			lastStatusCode: 204,
		};
		const failedCurrentCron = {
			...currentCron,
			lastStatus: "failed",
			lastStatusCode: 500,
		};
		const base = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [],
			placement: { mode: "automatic" as const, replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
		};

		const first = planCanonicalConfiguration(
			{ ...base, crons: [currentCron], serverless: { enabled: false } },
			{ ...base, crons: [definition] },
		);
		const second = planCanonicalConfiguration(
			{
				...base,
				crons: [failedCurrentCron],
				serverless: { enabled: false },
			},
			{ ...base, crons: [definition] },
		);

		expect(first.action).toBe("noop");
		expect(first.changes).toEqual([]);
		expect(second.currentVersion).toBe(first.currentVersion);
	});

	it("reports every managed field change, including removals and null clears", () => {
		const current = {
			name: "old-web",
			source: {
				type: "github" as const,
				repository: "https://github.com/acme/web",
				branch: "develop",
				rootDir: "apps/web",
			},
			hostname: "web",
			ports: [{ containerPort: 8080, public: true, domain: "old.example.com" }],
			placement: {
				mode: "manual" as const,
				placements: [{ serverId: "server-a", count: 1 }],
			},
			healthCheck: {
				cmd: "curl localhost:8080",
				interval: 10,
				timeout: 5,
				retries: 3,
				startPeriod: 30,
			},
			startCommand: "npm start",
			resources: { cpuCores: 2, memoryMb: 512 },
			serverless: { enabled: false },
		};
		const result = planCanonicalConfiguration(current, {
			name: "web",
			source: {
				type: "github",
				repository: "https://github.com/acme/web",
				branch: "main",
				rootDir: null,
			},
			hostname: "web-internal",
			ports: [{ containerPort: 3000, public: false }],
			placement: { mode: "automatic", replicas: 3 },
			healthCheck: null,
			startCommand: null,
			resources: null,
		});

		expect(result.action).toBe("updated");
		expect(result.currentVersion).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(result.desiredVersion).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(result.changes.map((change) => change.field)).toEqual([
			"name",
			"source.branch",
			"source.rootDir",
			"hostname",
			"ports",
			"placement.mode",
			"placement.placements",
			"placement.replicas",
			"healthCheck",
			"startCommand",
			"resources",
		]);
		expect(
			result.changes.find((change) => change.field === "source.rootDir"),
		).toEqual({ field: "source.rootDir", from: "apps/web", to: null });
		for (const change of JSON.parse(JSON.stringify(result.changes))) {
			expect(Object.hasOwn(change, "from")).toBe(true);
			expect(Object.hasOwn(change, "to")).toBe(true);
		}
	});

	it("produces a no-op and stable desired fingerprint for equivalent ordering", () => {
		const current = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [
				{ containerPort: 8000, public: false, domain: null },
				{ containerPort: 9000, public: false, domain: null },
			],
			placement: {
				mode: "manual" as const,
				placements: [
					{ serverId: "a", count: 1 },
					{ serverId: "z", count: 1 },
				],
			},
			healthCheck: null,
			startCommand: null,
			resources: null,
			serverless: { enabled: false },
		};
		const desired = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [
				{ containerPort: 9000, public: false },
				{ containerPort: 8000, public: false },
			],
			placement: {
				mode: "manual" as const,
				placements: [
					{ serverId: "z", count: 1 },
					{ serverId: "a", count: 1 },
				],
			},
			healthCheck: null,
			startCommand: null,
			resources: null,
		};
		const first = planCanonicalConfiguration(current, desired);
		const second = planCanonicalConfiguration(current, {
			...desired,
			ports: desired.ports.toReversed(),
			placement: {
				...desired.placement,
				placements: desired.placement.placements.toReversed(),
			},
		});

		expect(first.action).toBe("noop");
		expect(first.changes).toEqual([]);
		expect(second.desiredVersion).toBe(first.desiredVersion);
	});

	it("plans disabling serverless when the final public HTTP domain is removed", () => {
		const current = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [{ containerPort: 8080, public: true, domain: "web.example.com" }],
			placement: { mode: "automatic" as const, replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
			serverless: { enabled: true },
		};
		const desired = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [{ containerPort: 8080, public: false }],
			placement: { mode: "automatic" as const, replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
		};

		const result = planCanonicalConfiguration(current, desired);

		expect(result.changes).toContainEqual({
			field: "serverless.enabled",
			from: true,
			to: false,
		});
		expect(
			planCanonicalConfiguration(
				{ ...current, serverless: { enabled: false } },
				desired,
			).changes,
		).not.toContainEqual(
			expect.objectContaining({ field: "serverless.enabled" }),
		);
	});

	it("preserves serverless and fingerprints its state when a public domain remains", () => {
		const current = {
			name: "web",
			source: { type: "image" as const, image: "nginx" },
			hostname: "web",
			ports: [{ containerPort: 8080, public: true, domain: "web.example.com" }],
			placement: { mode: "automatic" as const, replicas: 1 },
			healthCheck: null,
			startCommand: null,
			resources: null,
			serverless: { enabled: true },
		};
		const desired = {
			name: current.name,
			source: current.source,
			hostname: current.hostname,
			ports: current.ports,
			placement: current.placement,
			healthCheck: current.healthCheck,
			startCommand: current.startCommand,
			resources: current.resources,
		};

		const enabled = planCanonicalConfiguration(current, desired);
		const disabled = planCanonicalConfiguration(
			{ ...current, serverless: { enabled: false } },
			desired,
		);

		expect(enabled.action).toBe("noop");
		expect(enabled.changes).toEqual([]);
		expect(disabled.action).toBe("noop");
		expect(disabled.currentVersion).not.toBe(enabled.currentVersion);
		expect(disabled.desiredVersion).not.toBe(enabled.desiredVersion);
	});
});
