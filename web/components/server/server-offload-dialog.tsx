"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import {
	getServerOffloadServices,
	setServerMaintenance,
	startServerOffload,
} from "@/actions/servers";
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
import { Label } from "@/components/ui/label";
import {
	NativeSelect,
	NativeSelectOption,
} from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import type { Server } from "@/db/types";
import { fetcher } from "@/lib/fetcher";
import type { OffloadService } from "@/lib/server-offload";

const LEAVE_SERVICES = "leave";

const MOVE_NOTES: Record<OffloadService["kind"], string> = {
	manual: "Keeps running until the new copy is ready",
	automatic: "Moves by itself",
	stateful: "Stops while its volumes move",
};

type ServerOption = Pick<
	Server,
	"id" | "name" | "status" | "wireguardIp" | "maintenanceMode"
>;

/** Turns maintenance on, moves services off the server, or both. */
export function ServerOffloadDialog({
	serverId,
	serverName,
	maintenanceMode,
	open,
	onOpenChange,
}: {
	serverId: string;
	serverName: string;
	maintenanceMode: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const router = useRouter();
	const [isSaving, setIsSaving] = useState(false);
	const [destination, setDestination] = useState("");
	const targetId =
		destination && destination !== LEAVE_SERVICES ? destination : null;

	const { data: servers } = useSWR<ServerOption[]>(
		open ? "/api/servers" : null,
		fetcher,
	);
	const {
		data: services,
		error,
		isLoading,
		isValidating,
	} = useSWR(
		open ? ["server-offload-services", serverId, targetId] : null,
		() => getServerOffloadServices(serverId, targetId),
		{ keepPreviousData: true, revalidateOnFocus: false },
	);

	const targets = (servers ?? []).filter(
		(server) =>
			server.id !== serverId &&
			server.status === "online" &&
			server.wireguardIp &&
			!server.maintenanceMode,
	);
	const needsDestination = (services ?? []).some(
		(service) => service.kind !== "automatic",
	);
	const canMove = (services ?? []).some(
		(service) => service.kind !== "automatic" && !service.blocker,
	);
	const movesStateful =
		targetId !== null &&
		(services ?? []).some(
			(service) => service.kind === "stateful" && !service.blocker,
		);
	const canConfirm = targetId
		? !error && !isValidating && canMove
		: !maintenanceMode &&
			!isLoading &&
			(!needsDestination || destination === LEAVE_SERVICES);

	const handleConfirm = async () => {
		setIsSaving(true);
		try {
			if (targetId) {
				await startServerOffload(serverId, targetId);
				toast.success("Moving services");
			} else {
				await setServerMaintenance(serverId, true);
				toast.success("Maintenance mode enabled");
			}
			onOpenChange(false);
			setDestination("");
			router.refresh();
		} catch (e) {
			toast.error(
				e instanceof Error ? e.message : "Failed to update maintenance mode",
			);
		} finally {
			setIsSaving(false);
		}
	};

	let confirmLabel = "Enable maintenance";
	if (maintenanceMode) confirmLabel = "Move services";
	else if (targetId) confirmLabel = "Enable and move services";

	return (
		<AlertDialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (!isSaving) onOpenChange(nextOpen);
			}}
		>
			<AlertDialogContent className="data-[size=default]:sm:max-w-md">
				<AlertDialogHeader>
					<AlertDialogTitle>
						{maintenanceMode
							? `Move services off ${serverName}?`
							: `Put ${serverName} into maintenance mode?`}
					</AlertDialogTitle>
					<AlertDialogDescription>
						{maintenanceMode
							? "Services stay on the destination after maintenance ends."
							: "Builds and new deployments will stop using this server. Services you leave here keep running, but redeploying them will fail until you move them."}
					</AlertDialogDescription>
				</AlertDialogHeader>

				{isLoading && <Spinner className="mx-auto" />}
				{error && (
					<p className="text-sm text-destructive">
						{error instanceof Error ? error.message : "Failed to load services"}
					</p>
				)}
				{services && services.length > 0 && (
					<ul className="max-h-48 divide-y overflow-y-auto rounded-lg border text-sm">
						{services.map((service) => (
							<li key={service.id} className="px-3 py-2">
								<p className="truncate font-medium">{service.name}</p>
								<p
									className={
										service.blocker
											? "text-destructive"
											: "text-muted-foreground"
									}
								>
									{service.blocker
										? `Can't be moved: ${service.blocker}`
										: MOVE_NOTES[service.kind]}
								</p>
								{service.warning && !service.blocker && (
									<p className="text-orange-600 dark:text-orange-500">
										{service.warning}
									</p>
								)}
							</li>
						))}
					</ul>
				)}
				{(needsDestination || error) && (
					<div className="space-y-2">
						<Label htmlFor="offload-destination">Move services to</Label>
						<NativeSelect
							id="offload-destination"
							className="w-full"
							value={destination}
							onChange={(event) => setDestination(event.target.value)}
							disabled={isSaving}
						>
							<NativeSelectOption value="" disabled>
								Choose an option
							</NativeSelectOption>
							{targets.map((server) => (
								<NativeSelectOption key={server.id} value={server.id}>
									{server.name}
								</NativeSelectOption>
							))}
							{!maintenanceMode && (
								<NativeSelectOption value={LEAVE_SERVICES}>
									Leave them on this server
								</NativeSelectOption>
							)}
						</NativeSelect>
						{servers && targets.length === 0 && (
							<p className="text-sm text-muted-foreground">
								No other server is available.
							</p>
						)}
					</div>
				)}
				{movesStateful && (
					<p className="text-sm text-orange-600 dark:text-orange-500">
						Stateful services are offline while they move, and stay stopped if
						the move fails. Any unreleased configuration changes on them go
						live.
					</p>
				)}

				<AlertDialogFooter>
					<AlertDialogCancel disabled={isSaving}>Cancel</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						onClick={() => void handleConfirm()}
						disabled={isSaving || !canConfirm}
					>
						{isSaving ? "Saving..." : confirmLabel}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
