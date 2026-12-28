"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { setServerMaintenance } from "@/actions/servers";
import { ServerOffloadDialog } from "@/components/server/server-offload-dialog";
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
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import type { Server } from "@/db/types";
import type { OffloadService } from "@/lib/server-offload";

const OFFLOAD_REFRESH_INTERVAL_MS = 5000;

export function ServerMaintenance({
	serverId,
	serverName,
	maintenanceMode,
	offloadStatus,
	offloadError,
	services,
}: {
	serverId: string;
	serverName: string;
	maintenanceMode: boolean;
	offloadStatus: Server["offloadStatus"];
	offloadError: string | null;
	services: OffloadService[];
}) {
	const router = useRouter();
	const [isSaving, setIsSaving] = useState(false);
	const [isDisableOpen, setIsDisableOpen] = useState(false);
	const [isOffloadOpen, setIsOffloadOpen] = useState(false);
	const isOffloading = offloadStatus === "running";

	useEffect(() => {
		if (!isOffloading) return;
		const interval = setInterval(
			() => router.refresh(),
			OFFLOAD_REFRESH_INTERVAL_MS,
		);
		return () => clearInterval(interval);
	}, [isOffloading, router]);

	const handleDisable = async () => {
		setIsSaving(true);
		try {
			await setServerMaintenance(serverId, false);
			toast.success("Maintenance mode disabled");
			setIsDisableOpen(false);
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
						New deployments and builds will not be placed on this server. You
						can move its services to another server.
					</p>
				</div>
				<Switch
					aria-label="Maintenance mode"
					checked={maintenanceMode}
					onCheckedChange={(checked) =>
						checked ? setIsOffloadOpen(true) : setIsDisableOpen(true)
					}
					disabled={isSaving || isOffloading}
				/>
			</div>

			{maintenanceMode && (
				<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-3 py-2.5 text-sm">
					<div className="min-w-0 space-y-1">
						{isOffloading && (
							<p className="flex items-center gap-2 font-medium">
								<Spinner /> Moving services
							</p>
						)}
						{offloadStatus === "failed" && (
							<p className="whitespace-pre-line text-destructive">
								{`Some services could not be moved.\n${offloadError ?? ""}`}
							</p>
						)}
						<p className="text-muted-foreground">
							{services.length === 0
								? "No services are running on this server."
								: `Still on this server: ${services.map((service) => service.name).join(", ")}`}
						</p>
					</div>
					{!isOffloading &&
						services.some((service) => service.kind !== "automatic") && (
							<Button
								variant="outline"
								size="sm"
								onClick={() => setIsOffloadOpen(true)}
							>
								Move services
							</Button>
						)}
				</div>
			)}

			<ServerOffloadDialog
				serverId={serverId}
				serverName={serverName}
				maintenanceMode={maintenanceMode}
				open={isOffloadOpen}
				onOpenChange={setIsOffloadOpen}
			/>
			<AlertDialog
				open={isDisableOpen}
				onOpenChange={(open) => {
					if (!isSaving) setIsDisableOpen(open);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{`Take ${serverName} out of maintenance mode?`}
						</AlertDialogTitle>
						<AlertDialogDescription>
							This server will accept builds and new deployments again, and
							automatically placed services may be moved back onto it. Services
							you moved to another server stay there.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={isSaving}>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => void handleDisable()}
							disabled={isSaving}
						>
							{isSaving ? "Saving..." : "Disable maintenance"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
