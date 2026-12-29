"use client";

import { Copy, Plug } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Item, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const API_KEY_PLACEHOLDER = "YOUR_API_KEY";

type AgentSetup = {
	id: string;
	label: string;
	/** Config file to edit. Agents without one are set up with a command. */
	file?: string;
	snippet: string;
};

function getAgentSetups(url: string): AgentSetup[] {
	const headers = { "X-API-Key": API_KEY_PLACEHOLDER };
	const mcpServersJson = (server: Record<string, unknown>) =>
		JSON.stringify({ mcpServers: { techulus: server } }, null, 2);

	return [
		{
			id: "claude-code",
			label: "Claude Code",
			snippet: `claude mcp add --transport http --scope user techulus ${url} --header "X-API-Key: ${API_KEY_PLACEHOLDER}"`,
		},
		{
			id: "codex",
			label: "Codex",
			file: "~/.codex/config.toml",
			snippet: `[mcp_servers.techulus]
url = "${url}"
http_headers = { "X-API-Key" = "${API_KEY_PLACEHOLDER}" }`,
		},
		{
			id: "grok-build",
			label: "Grok Build",
			file: "~/.cursor/mcp.json",
			snippet: mcpServersJson({ url, headers }),
		},
		{
			id: "vscode",
			label: "VS Code",
			file: "~/.copilot/mcp-config.json",
			snippet: mcpServersJson({ type: "http", url, headers, tools: ["*"] }),
		},
		{
			id: "gemini",
			label: "Gemini CLI",
			snippet: `gemini mcp add --transport http --scope user --header "X-API-Key: ${API_KEY_PLACEHOLDER}" techulus ${url}`,
		},
		{
			id: "opencode",
			label: "OpenCode",
			snippet: `opencode mcp add techulus --global --url ${url} --header 'X-API-Key=${API_KEY_PLACEHOLDER}'`,
		},
	];
}

function CopyableCode({ value, label }: { value: string; label: string }) {
	async function copy() {
		try {
			await navigator.clipboard.writeText(value);
			toast.success("Copied to clipboard");
		} catch {
			toast.error("Failed to copy. Select the text and copy it manually.");
		}
	}

	return (
		<div className="flex items-start gap-2 rounded-lg bg-muted p-3">
			<pre className="min-w-0 flex-1 self-center whitespace-pre-wrap break-all font-mono text-sm">
				{value}
			</pre>
			<Button
				type="button"
				variant="outline"
				size="sm"
				aria-label={`Copy ${label}`}
				onClick={() => void copy()}
			>
				<Copy className="size-4" />
				Copy
			</Button>
		</div>
	);
}

export function McpConnect({ url }: { url: string }) {
	const agents = getAgentSetups(url);

	return (
		<div className="rounded-lg border">
			<Item className="border-0 border-b rounded-none">
				<ItemMedia variant="icon">
					<Plug className="size-5 text-muted-foreground" />
				</ItemMedia>
				<ItemContent>
					<ItemTitle>Connect an agent</ItemTitle>
					<p className="text-sm text-muted-foreground">
						Create an API key below, then replace{" "}
						<code>{API_KEY_PLACEHOLDER}</code> with it. New keys are read-only.
						Turn off Read-only to let the agent change or deploy services.
					</p>
				</ItemContent>
			</Item>

			<div className="p-4 space-y-5">
				<div className="space-y-2">
					<p className="text-sm font-medium">Server URL</p>
					<CopyableCode value={url} label="server URL" />
				</div>

				<Tabs defaultValue={agents[0].id}>
					<TabsList className="w-full justify-start overflow-x-auto">
						{agents.map((agent) => (
							<TabsTrigger
								key={agent.id}
								value={agent.id}
								className="px-4 shrink-0"
							>
								{agent.label}
							</TabsTrigger>
						))}
						<TabsTrigger value="other" className="px-4 shrink-0">
							Other
						</TabsTrigger>
					</TabsList>
					{agents.map((agent) => (
						<TabsContent
							key={agent.id}
							value={agent.id}
							className="space-y-2 pt-2"
						>
							<p className="text-muted-foreground">
								{agent.file ? (
									<>
										Add this to <code>{agent.file}</code>:
									</>
								) : (
									"Run this command:"
								)}
							</p>
							<CopyableCode
								value={agent.snippet}
								label={`${agent.label} setup`}
							/>
						</TabsContent>
					))}
					<TabsContent value="other" className="pt-2">
						<p className="text-muted-foreground">
							Use the server URL with the streamable HTTP transport, and send
							your API key in the <code>X-API-Key</code> header. The client must
							support custom request headers.
						</p>
					</TabsContent>
				</Tabs>
			</div>
		</div>
	);
}
