"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { setServerMaintenance } from "@/actions/servers";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Switch } from "@/components/ui/switch";

export function ServerMaintenance({
	serverId,
	serverName,
	maintenanceMode,
	offloadRunning,
}: {
	serverId: string;
	serverName: string;
	maintenanceMode: boolean;
	offloadRunning: boolean;
}) {
	const router = useRouter();
	const [isSaving, setIsSaving] = useState(false);
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [enabled, setEnabled] = useState(false);

	const handleConfirm = async () => {
		setIsSaving(true);
		try {
			await setServerMaintenance(serverId, enabled);
			toast.success(
				enabled ? "Maintenance mode enabled" : "Maintenance mode disabled",
			);
			setIsDialogOpen(false);
			router.refresh();
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update maintenance mode",
			);
		} finally {
			setIsSaving(false);
		}
	};

	return (
		<div className="rounded-lg border">
			<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5">
				<div className="min-w-0">
					<p className="text-sm font-medium">Maintenance mode</p>
					<p className="text-sm text-muted-foreground">
						New deployments and builds will not be placed on this server.
						Automatically placed services are moved to other servers.
					</p>
				</div>
				<Switch
					aria-label="Maintenance mode"
					checked={maintenanceMode}
					onCheckedChange={(checked) => {
						setEnabled(checked);
						setIsDialogOpen(true);
					}}
					disabled={isSaving || (maintenanceMode && offloadRunning)}
				/>
			</div>
			<AlertDialog
				open={isDialogOpen}
				onOpenChange={(open) => {
					if (!isSaving) setIsDialogOpen(open);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{enabled
								? `Put ${serverName} into maintenance mode?`
								: `Take ${serverName} out of maintenance mode?`}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{enabled
								? "Builds and new deployments will stop using this server, and automatically placed services will be moved to other servers. Manually placed services keep running, but redeploying them will fail until you move them to another server."
								: "This server will accept builds and new deployments again, and automatically placed services may be moved back onto it."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={isSaving}>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant={enabled ? "destructive" : "default"}
							onClick={() => void handleConfirm()}
							disabled={isSaving}
						>
							{isSaving
								? "Saving..."
								: enabled
									? "Enable maintenance"
									: "Disable maintenance"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
