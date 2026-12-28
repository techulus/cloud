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

function useOffloadOptions(
	serverId: string,
	maintenanceMode: boolean,
	open: boolean,
) {
	const [destination, setDestination] = useState("");
	const targetId =
		destination && destination !== LEAVE_SERVICES ? destination : null;
	const {
		data: services = [],
		error,
		isLoading,
		isValidating,
	} = useSWR(
		open ? ["server-offload-services", serverId, targetId] : null,
		() => getServerOffloadServices(serverId, targetId),
		{ keepPreviousData: true, revalidateOnFocus: false },
	);

	const placed = services.filter((service) => service.kind !== "automatic");
	const movable = placed.filter((service) => !service.blocker);
	const canMove = !error && !isValidating && movable.length > 0;
	const canLeave =
		!maintenanceMode &&
		!isLoading &&
		(placed.length === 0 || destination === LEAVE_SERVICES);

	return {
		destination,
		setDestination,
		targetId,
		services,
		error,
		isLoading,
		needsDestination: placed.length > 0 || Boolean(error),
		movesStateful:
			targetId !== null &&
			movable.some((service) => service.kind === "stateful"),
		canConfirm: targetId ? canMove : canLeave,
	};
}

function getDialogText(
	serverName: string,
	maintenanceMode: boolean,
	hasTarget: boolean,
) {
	if (maintenanceMode) {
		return {
			title: `Move services off ${serverName}?`,
			description: "Services stay on the destination after maintenance ends.",
			confirmLabel: "Move services",
		};
	}
	return {
		title: `Put ${serverName} into maintenance mode?`,
		description:
			"Builds and new deployments will stop using this server. Services you leave here keep running, but redeploying them will fail until you move them.",
		confirmLabel: hasTarget ? "Enable and move services" : "Enable maintenance",
	};
}

function OffloadServiceItem({ service }: { service: OffloadService }) {
	return (
		<li className="px-3 py-2">
			<p className="truncate font-medium">{service.name}</p>
			{service.blocker ? (
				<p className="text-destructive">Can't be moved: {service.blocker}</p>
			) : (
				<>
					<p className="text-muted-foreground">{MOVE_NOTES[service.kind]}</p>
					{service.warning && (
						<p className="text-orange-600 dark:text-orange-500">
							{service.warning}
						</p>
					)}
				</>
			)}
		</li>
	);
}

function DestinationSelect({
	serverId,
	allowLeave,
	value,
	onChange,
	disabled,
}: {
	serverId: string;
	allowLeave: boolean;
	value: string;
	onChange: (value: string) => void;
	disabled: boolean;
}) {
	const { data: servers } = useSWR<ServerOption[]>("/api/servers", fetcher);
	const targets = servers?.filter(
		(server) =>
			server.id !== serverId &&
			server.status === "online" &&
			server.wireguardIp &&
			!server.maintenanceMode,
	);

	return (
		<div className="space-y-2">
			<Label htmlFor="offload-destination">Move services to</Label>
			<NativeSelect
				id="offload-destination"
				className="w-full"
				value={value}
				onChange={(event) => onChange(event.target.value)}
				disabled={disabled}
			>
				<NativeSelectOption value="" disabled>
					Choose an option
				</NativeSelectOption>
				{targets?.map((server) => (
					<NativeSelectOption key={server.id} value={server.id}>
						{server.name}
					</NativeSelectOption>
				))}
				{allowLeave && (
					<NativeSelectOption value={LEAVE_SERVICES}>
						Leave them on this server
					</NativeSelectOption>
				)}
			</NativeSelect>
			{targets?.length === 0 && (
				<p className="text-sm text-muted-foreground">
					No other server is available.
				</p>
			)}
		</div>
	);
}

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
	const {
		destination,
		setDestination,
		targetId,
		services,
		error,
		isLoading,
		needsDestination,
		movesStateful,
		canConfirm,
	} = useOffloadOptions(serverId, maintenanceMode, open);
	const { title, description, confirmLabel } = getDialogText(
		serverName,
		maintenanceMode,
		targetId !== null,
	);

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

	return (
		<AlertDialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (!isSaving) onOpenChange(nextOpen);
			}}
		>
			<AlertDialogContent className="data-[size=default]:sm:max-w-md">
				<AlertDialogHeader>
					<AlertDialogTitle>{title}</AlertDialogTitle>
					<AlertDialogDescription>{description}</AlertDialogDescription>
				</AlertDialogHeader>

				{isLoading && <Spinner className="mx-auto" />}
				{error && (
					<p className="text-sm text-destructive">
						{error instanceof Error ? error.message : "Failed to load services"}
					</p>
				)}
				{services.length > 0 && (
					<ul className="max-h-48 divide-y overflow-y-auto rounded-lg border text-sm">
						{services.map((service) => (
							<OffloadServiceItem key={service.id} service={service} />
						))}
					</ul>
				)}
				{needsDestination && (
					<DestinationSelect
						serverId={serverId}
						allowLeave={!maintenanceMode}
						value={destination}
						onChange={setDestination}
						disabled={isSaving}
					/>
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
