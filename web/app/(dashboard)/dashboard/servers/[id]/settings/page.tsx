import { notFound } from "next/navigation";
import { ServerDangerZone } from "@/components/server/server-danger-zone";
import { ServerMaintenance } from "@/components/server/server-maintenance";
import { getServerDetails } from "@/db/queries";
import { getOffloadServices } from "@/lib/server-offload";

export default async function ServerSettingsPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const server = await getServerDetails(id);

	if (!server) {
		notFound();
	}

	const isUnregistered = !server.wireguardIp && server.agentToken;
	const services = server.maintenanceMode
		? await getOffloadServices(id, null)
		: [];

	return (
		<div className="mx-auto max-w-5xl space-y-6 px-4 py-2">
			{!isUnregistered && (
				<ServerMaintenance
					serverId={id}
					serverName={server.name}
					maintenanceMode={server.maintenanceMode}
					offloadStatus={server.offloadStatus}
					offloadError={server.offloadError}
					services={services}
				/>
			)}
			<ServerDangerZone serverId={id} serverName={server.name} />
		</div>
	);
}
