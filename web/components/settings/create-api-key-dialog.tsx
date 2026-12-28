"use client";

import { Copy, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

export function CreateApiKeyDialog({
	onCreated,
}: {
	onCreated: () => Promise<void>;
}) {
	const [isOpen, setIsOpen] = useState(false);
	const [name, setName] = useState("");
	const [readOnly, setReadOnly] = useState(true);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [createdKey, setCreatedKey] = useState<string | null>(null);

	function handleOpenChange(open: boolean) {
		// The key is only shown once, so do not lose it to an early close.
		if (isSubmitting) return;
		setIsOpen(open);
		if (open) {
			setName("");
			setReadOnly(true);
			setCreatedKey(null);
		}
	}

	async function handleSubmit(event: FormEvent) {
		event.preventDefault();
		if (isSubmitting) return;
		try {
			setIsSubmitting(true);
			const response = await fetch("/api/v1/api-keys", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: name.trim(),
					metadata: { creationSource: "dashboard", readOnly },
				}),
			});
			if (!response.ok) {
				const error = (await response.json().catch(() => null)) as {
					message?: string;
				} | null;
				throw new Error(error?.message ?? "Failed to create API key");
			}
			const { apiKey } = (await response.json()) as { apiKey: string };
			setCreatedKey(apiKey);
			void onCreated();
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to create API key",
			);
		} finally {
			setIsSubmitting(false);
		}
	}

	async function copyKey(key: string) {
		try {
			await navigator.clipboard.writeText(key);
			toast.success("API key copied");
		} catch {
			toast.error("Failed to copy. Select the key and copy it manually.");
		}
	}

	return (
		<Dialog open={isOpen} onOpenChange={handleOpenChange}>
			<DialogTrigger render={<Button size="sm" />}>
				<Plus className="size-4" />
				Create key
			</DialogTrigger>
			<DialogContent className="sm:max-w-md">
				{createdKey ? (
					<>
						<DialogHeader>
							<DialogTitle>Copy your API key</DialogTitle>
							<DialogDescription>
								Store it somewhere safe. You won't be able to see it again.
							</DialogDescription>
						</DialogHeader>
						<div className="flex gap-2">
							<Input
								readOnly
								aria-label="API key"
								value={createdKey}
								className="font-mono"
								onFocus={(event) => event.target.select()}
							/>
							<Button
								type="button"
								variant="outline"
								onClick={() => void copyKey(createdKey)}
							>
								<Copy className="size-4" />
								Copy
							</Button>
						</div>
						<div className="flex justify-end">
							<Button type="button" onClick={() => handleOpenChange(false)}>
								Done
							</Button>
						</div>
					</>
				) : (
					<>
						<DialogHeader>
							<DialogTitle>Create API key</DialogTitle>
							<DialogDescription>
								The key acts as you, with your role on this installation.
							</DialogDescription>
						</DialogHeader>
						<form onSubmit={handleSubmit} className="space-y-4">
							<div className="space-y-2">
								<Label htmlFor="api-key-name">Name</Label>
								<Input
									id="api-key-name"
									value={name}
									onChange={(event) => setName(event.target.value)}
									placeholder="Claude Code"
									maxLength={32}
									autoFocus
								/>
							</div>
							<div className="flex items-center justify-between gap-4">
								<div className="space-y-1">
									<Label htmlFor="api-key-read-only">Read-only</Label>
									<p className="text-xs text-muted-foreground">
										Block configuration changes and deployments. You can change
										this later.
									</p>
								</div>
								<Switch
									id="api-key-read-only"
									checked={readOnly}
									onCheckedChange={setReadOnly}
								/>
							</div>
							<div className="flex justify-end gap-2">
								<Button
									type="button"
									variant="outline"
									onClick={() => handleOpenChange(false)}
								>
									Cancel
								</Button>
								<Button type="submit" disabled={isSubmitting || !name.trim()}>
									{isSubmitting ? "Creating..." : "Create"}
								</Button>
							</div>
						</form>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
