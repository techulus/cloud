import {
	createMcpHandler,
	originValidationResponse,
} from "@modelcontextprotocol/server";
import { requireApiKeyRole } from "@/lib/api-auth";
import { createTechulusMcpServer } from "@/lib/mcp/server";

async function handleMcpRequest(request: Request) {
	const appUrl = process.env.APP_URL ?? "";
	const { hostname } = new URL(URL.canParse(appUrl) ? appUrl : request.url);
	const rejected = originValidationResponse(request, [hostname]);
	if (rejected) return rejected;

	const auth = await requireApiKeyRole(request, [
		"admin",
		"developer",
		"reader",
	]);
	if (!auth.ok) return auth.response;

	const apiKey = request.headers.get("x-api-key") ?? "";
	const { role } = auth.session.user;
	return createMcpHandler(() =>
		createTechulusMcpServer({ apiKey, role }),
	).fetch(request);
}

export {
	handleMcpRequest as DELETE,
	handleMcpRequest as GET,
	handleMcpRequest as POST,
};
