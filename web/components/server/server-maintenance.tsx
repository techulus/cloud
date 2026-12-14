"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { setServerMaintenance } from "@/actions/servers";
import { Switch } from "@/components/ui/switch";

export function ServerMaintenance({
	serverId,
	maintenanceMode,
	offloadRunning,
}: {
	serverId: string;
	maintenanceMode: boolean;
	offloadRunning: boolean;
}) {
	const router = useRouter();
	const [isSaving, setIsSaving] = useState(false);

	const handleToggle = async (enabled: boolean) => {
		setIsSaving(true);
		try {
			await setServerMaintenance(serverId, enabled);
			toast.success(
				enabled ? "Maintenance mode enabled" : "Maintenance mode disabled",
			);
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
						Running workloads keep running.
					</p>
				</div>
				<Switch
					aria-label="Maintenance mode"
					checked={maintenanceMode}
					onCheckedChange={handleToggle}
					disabled={isSaving || (maintenanceMode && offloadRunning)}
				/>
			</div>
		</div>
	);
}
