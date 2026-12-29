import { SetBreadcrumbs } from "@/components/core/breadcrumb-data";
import { McpConnect } from "@/components/mcp/mcp-connect";
import { ApiKeySettings } from "@/components/settings/api-key-settings";

export default function McpPage() {
	const appUrl = process.env.APP_URL?.replace(/\/$/, "") ?? "";

	return (
		<>
			<SetBreadcrumbs
				items={[
					{ label: "Dashboard", href: "/dashboard" },
					{ label: "MCP", href: "/dashboard/mcp" },
				]}
			/>
			<div className="container max-w-7xl mx-auto px-4 py-6 space-y-6">
				<div>
					<h1 className="text-2xl font-semibold">MCP</h1>
					<p className="text-muted-foreground">
						Let AI agents inspect, configure, and deploy your services.{" "}
						<a
							href="https://docs.techulus.cloud/api/mcp"
							target="_blank"
							rel="noreferrer"
							className="underline underline-offset-2"
						>
							Read the docs
						</a>
					</p>
				</div>

				<McpConnect url={`${appUrl}/mcp`} />
				<ApiKeySettings />
			</div>
		</>
	);
}
