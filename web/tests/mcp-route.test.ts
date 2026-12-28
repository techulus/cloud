import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	verifyApiKey: vi.fn(),
	getUserRole: vi.fn(),
	details: vi.fn(),
	plan: vi.fn(),
	apply: vi.fn(),
	deploy: vi.fn(),
}));

vi.mock("@/db", () => ({
	db: {
		select: () => {
			const query = {
				from: () => query,
				where: () => query,
				limit: async () => [
					{ id: "user-1", name: "Alice", email: "alice@example.com" },
				],
			};
			return query;
		},
	},
}));
vi.mock("@/lib/auth", () => ({
	auth: { api: { verifyApiKey: mocks.verifyApiKey } },
}));
vi.mock("@/lib/members", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/members")>()),
	getUserRole: mocks.getUserRole,
}));
vi.mock("@/lib/public-api-routes", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/public-api-routes")>()),
	getServiceDetails: mocks.details,
	postConfigurationPlanRoute: mocks.plan,
	putConfigurationRoute: mocks.apply,
	postDeploy: mocks.deploy,
}));

import { POST } from "@/app/mcp/route";
import { requireApiKeyDeveloperRole } from "@/lib/api-auth";
import { replaceConfigurationSchema } from "@/lib/public-api";

const WRITE_TOOLS = [
	"plan_service_configuration",
	"apply_service_configuration",
	"deploy_service",
	"abort_rollout",
];
const version = `sha256:${"a".repeat(64)}`;
const currentService = {
	id: "service-1",
	name: "web",
	source: { type: "image", image: "nginx:1.27" },
	hostname: "web",
	ports: [
		{
			containerPort: 80,
			public: true,
			domain: "example.com",
			protocol: "http",
			externalPort: null,
			tlsPassthrough: false,
		},
	],
	replicas: 2,
	placement: { mode: "automatic", replicas: 2 } as Record<string, unknown>,
	healthCheck: null,
	startCommand: null,
	resources: { cpuCores: 1, memoryMb: 512 },
	crons: [{ path: "/daily", schedule: "0 5 * * *" }],
};

function mcpRequest(
	method: string,
	params: Record<string, unknown> = {},
	headers: Record<string, string> = { "x-api-key": "tcl_secret" },
) {
	return new Request("https://cloud.test/mcp", {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": "2025-06-18",
			...headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
}

async function rpc(method: string, params?: Record<string, unknown>) {
	const response = await POST(mcpRequest(method, params));
	const text = await response.text();
	const data = text.match(/^data: (\{.*)$/m)?.[1] ?? text;
	return JSON.parse(data).result;
}

async function toolNames() {
	const { tools } = await rpc("tools/list");
	return tools.map((tool: { name: string }) => tool.name);
}

function useKey(metadata: Record<string, unknown> | null) {
	mocks.verifyApiKey.mockResolvedValue({
		valid: true,
		error: null,
		key: { id: "key-1", referenceId: "user-1", expiresAt: null, metadata },
	});
}

function useService(
	service: Record<string, unknown>,
	blockers: unknown[] = [],
) {
	mocks.details.mockImplementation(async () =>
		Response.json({
			service,
			management: { patchable: blockers.length === 0, blockers },
		}),
	);
}

describe("MCP endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("APP_URL", "https://cloud.test");
		useKey(null);
		mocks.getUserRole.mockResolvedValue("developer");
		useService(currentService);
		mocks.plan.mockImplementation(async () =>
			Response.json({ action: "noop" }),
		);
		mocks.apply.mockImplementation(async () =>
			Response.json({ action: "updated" }),
		);
	});

	it("rejects missing keys and foreign origins", async () => {
		const missingKey = await POST(mcpRequest("tools/list", {}, {}));
		expect(missingKey.status).toBe(401);

		const foreignOrigin = await POST(
			mcpRequest(
				"tools/list",
				{},
				{ "x-api-key": "tcl_secret", origin: "https://evil.test" },
			),
		);
		expect(foreignOrigin.status).toBe(403);
	});

	it("offers write tools to developers only", async () => {
		expect(await toolNames()).toEqual(expect.arrayContaining(WRITE_TOOLS));

		mocks.getUserRole.mockResolvedValue("reader");
		const readerTools = await toolNames();
		expect(readerTools).toContain("get_service_status");
		expect(readerTools).not.toEqual(
			expect.arrayContaining([
				expect.stringMatching(/plan|apply|deploy|abort/),
			]),
		);
	});

	it("only explains write tools to connections that have them", async () => {
		const initialize = async () =>
			(
				await rpc("initialize", {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "test", version: "1.0.0" },
				})
			).instructions as string;
		expect(await initialize()).toContain("plan_service_configuration");

		useKey({ readOnly: true });
		const instructions = await initialize();
		expect(instructions).toContain("read-only");
		for (const tool of WRITE_TOOLS) expect(instructions).not.toContain(tool);
	});

	it("treats a read-only key as a reader across the API", async () => {
		useKey({ creationSource: "dashboard", readOnly: true });
		mocks.getUserRole.mockResolvedValue("admin");

		const names = await toolNames();
		for (const tool of WRITE_TOOLS) expect(names).not.toContain(tool);

		const write = await requireApiKeyDeveloperRole(mcpRequest("tools/list"));
		expect(write.ok).toBe(false);
		if (!write.ok) {
			expect(write.response.status).toBe(403);
			expect(await write.response.json()).toMatchObject({
				code: "API_KEY_READ_ONLY",
			});
		}
	});

	it("returns the API response without terminal colors", async () => {
		useService({ ...currentService, name: "\u001b[32mweb\u001b[0m" });
		const result = await rpc("tools/call", {
			name: "get_service",
			arguments: { serviceId: "service-1" },
		});
		expect(result.isError).toBeFalsy();
		expect(JSON.parse(result.content[0].text).service.name).toBe("web");
	});

	it.each([
		[
			{ mode: "automatic", replicas: 2 },
			{ mode: "automatic", replicas: 2 },
		],
		[
			{
				mode: "automatic",
				replicas: 3,
				autoscaling: { enabled: true, minReplicas: 2, maxReplicas: 8 },
			},
			{
				mode: "automatic",
				replicas: 3,
				autoscaling: { enabled: true, minReplicas: 2, maxReplicas: 8 },
			},
		],
		[
			{
				mode: "manual",
				servers: [{ serverId: "server-1", serverName: "one", count: 2 }],
			},
			{ mode: "manual", placements: [{ serverId: "server-1", count: 2 }] },
		],
	])(
		"keeps unchanged fields with placement %j",
		async (placement, expected) => {
			useService({ ...currentService, placement });
			const result = await rpc("tools/call", {
				name: "apply_service_configuration",
				arguments: {
					serviceId: "service-1",
					changes: { startCommand: "npm start" },
					expectedVersion: version,
				},
			});
			expect(result.isError).toBeFalsy();

			const request = mocks.apply.mock.calls[0][0] as Request;
			expect(request.headers.get("if-match")).toBe(`"${version}"`);
			const body = await request.json();
			expect(body).toEqual({
				name: "web",
				source: { type: "image", image: "nginx:1.27" },
				hostname: "web",
				ports: [{ containerPort: 80, public: true, domain: "example.com" }],
				placement: expected,
				healthCheck: null,
				startCommand: "npm start",
				resources: { cpuCores: 1, memoryMb: 512 },
				crons: [{ path: "/daily", schedule: "0 5 * * *" }],
			});
			expect(replaceConfigurationSchema.safeParse(body).success).toBe(true);
		},
	);

	it("only deploys the configuration version the caller names", async () => {
		mocks.deploy.mockImplementation(async () =>
			Response.json({ code: "CONFIGURATION_PLAN_STALE" }, { status: 409 }),
		);
		const stale = await rpc("tools/call", {
			name: "deploy_service",
			arguments: { serviceId: "service-1", expectedVersion: version },
		});
		expect(stale.isError).toBe(true);
		const request = mocks.deploy.mock.calls[0][0] as Request;
		expect(request.headers.get("if-match")).toBe(`"${version}"`);

		await POST(
			mcpRequest("tools/call", {
				name: "deploy_service",
				arguments: { serviceId: "service-1" },
			}),
		);
		expect(mocks.deploy).toHaveBeenCalledTimes(1);
	});

	it("does not submit changes for services managed in the web UI", async () => {
		useService(currentService, [{ code: "BLOCKED", message: "Has volumes" }]);
		const result = await rpc("tools/call", {
			name: "plan_service_configuration",
			arguments: { serviceId: "service-1", changes: { hostname: "api" } },
		});
		expect(result.isError).toBe(true);
		expect(mocks.plan).not.toHaveBeenCalled();
	});
});
