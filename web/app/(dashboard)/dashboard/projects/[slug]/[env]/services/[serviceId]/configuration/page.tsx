"use client";

import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { toast } from "sonner";
import { useSWRConfig } from "swr";
import { deleteService, updateServiceName } from "@/actions/projects";
import { DeleteConfirmationDialog } from "@/components/core/delete-confirmation-dialog";
import { EditableText } from "@/components/core/editable-text";
import { LocalDate } from "@/components/core/local-date";
import { ConfigPageLayout } from "@/components/service/details/config-index";
import { ConfigSection } from "@/components/service/details/config-section";
import { CronsSection } from "@/components/service/details/crons-section";
import { HealthCheckSection } from "@/components/service/details/health-check-section";
import { NetworkingSection } from "@/components/service/details/networking-section";
import { ReplicasSection } from "@/components/service/details/replicas-section";
import { ResourceLimitsSection } from "@/components/service/details/resource-limits-section";
import { ScheduleSection } from "@/components/service/details/schedule-section";
import { SecretsSection } from "@/components/service/details/secrets-section";
import { ServerlessSection } from "@/components/service/details/serverless-section";
import { SourceSection } from "@/components/service/details/source-section";
import { StartCommandSection } from "@/components/service/details/start-command-section";
import { VolumesSection } from "@/components/service/details/volumes-section";
import { useService } from "@/components/service/service-layout-client";
import { observedReadyPhases } from "@/lib/deployment-status";
import type { DeleteConfirmation } from "@/lib/two-factor";

export default function ConfigurationPage() {
	const router = useRouter();
	const { mutate: globalMutate } = useSWRConfig();
	const {
		service,
		pendingChanges,
		projectSlug,
		envName,
		edgeDomain,
		autoSubdomainDomain,
		onUpdate,
	} = useService();
	const hasActiveDeploymentForBackup = service.deployments.some(
		(deployment) =>
			(observedReadyPhases as readonly string[]).includes(
				deployment.observedPhase,
			) && !!deployment.containerId,
	);
	const hasVolumes = (service.volumes?.length ?? 0) > 0;
	const willReuseCompletedBackups =
		service.stateful && hasVolumes && !hasActiveDeploymentForBackup;
	const hasCompletedBackupForEveryVolume =
		service.deletionBackupFallback &&
		service.deletionBackupFallback.backedUpVolumeCount ===
			service.deletionBackupFallback.volumeCount;

	const handleConfigSave = useCallback(() => {
		onUpdate();
		toast.info("Changes saved. Deploy to apply them.");
	}, [onUpdate]);

	const handleNameChange = async (name: string) => {
		try {
			await updateServiceName(service.id, name);
			onUpdate();
			router.refresh();
			toast.success("Service name updated");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update service name",
			);
			throw error;
		}
	};

	const handleDelete = async (confirmation?: DeleteConfirmation) => {
		await deleteService(service.id, confirmation);
		await globalMutate(`/api/projects/${service.projectId}/services`);
		toast.success(
			service.stateful ? "Delete workflow started" : "Service deleted",
		);
		router.push(`/dashboard/projects/${projectSlug}/${envName}`);
	};

	return (
		<ConfigPageLayout pendingChanges={pendingChanges}>
			<ConfigSection id="name" title="Name">
				<div className="space-y-2">
					<EditableText
						value={service.name}
						onChange={handleNameChange}
						label="Service Name"
					/>
					<p className="text-sm text-muted-foreground">
						The display name used to identify this service. Renaming it does not
						change its hostname.
					</p>
				</div>
			</ConfigSection>

			<SourceSection
				service={service}
				projectSlug={projectSlug}
				autoSubdomainDomain={autoSubdomainDomain}
				onUpdate={handleConfigSave}
				onPreviewUpdate={onUpdate}
			/>

			<ReplicasSection service={service} onUpdate={handleConfigSave} />

			<VolumesSection service={service} onUpdate={handleConfigSave} />

			<SecretsSection service={service} onUpdate={handleConfigSave} />

			<NetworkingSection
				service={service}
				edgeDomain={edgeDomain}
				autoSubdomainDomain={autoSubdomainDomain}
				onUpdate={handleConfigSave}
			/>

			<HealthCheckSection service={service} onUpdate={handleConfigSave} />

			<ResourceLimitsSection service={service} onUpdate={handleConfigSave} />

			<ServerlessSection service={service} onUpdate={handleConfigSave} />

			<StartCommandSection service={service} onUpdate={handleConfigSave} />

			<ScheduleSection service={service} onUpdate={handleConfigSave} />

			<CronsSection service={service} />

			<section
				id="delete-service"
				data-config-section
				data-config-title="Delete Service"
				className="scroll-mt-4 rounded-lg border border-destructive/50"
			>
				<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
					<div className="min-w-0">
						<p className="text-sm font-medium">Delete this service</p>
						<p className="text-sm text-muted-foreground">
							{service.stateful
								? "Stateful services are backed up and retained for 7 days before permanent purge."
								: "Once deleted, this service and all its deployments will be permanently removed."}
						</p>
					</div>
					<DeleteConfirmationDialog
						resourceName={service.name}
						triggerLabel="Delete Service"
						description={
							service.stateful ? (
								<>
									This starts a backup-first delete workflow. The service will
									be restorable from Deleted services until its retention window
									expires.
									{willReuseCompletedBackups &&
										hasCompletedBackupForEveryVolume && (
											<>
												<br />
												<br />
												<span className="font-medium text-foreground">
													This service is not currently running.
												</span>{" "}
												Restore will use the latest completed backups for its
												volumes. The oldest selected backup is from{" "}
												<LocalDate
													value={
														service.deletionBackupFallback?.oldestLatestBackupAt
													}
													fallback="an unknown time"
												/>
												; changes after that backup will not be restored.
											</>
										)}
									{willReuseCompletedBackups &&
										!hasCompletedBackupForEveryVolume && (
											<>
												<br />
												<br />
												<span className="font-medium text-foreground">
													This service is not currently running.
												</span>{" "}
												{service.lockedServerId
													? "A fresh backup will be created from its stopped volumes before deletion."
													: "No server or completed backup is available for its volumes, so deletion cannot start."}
											</>
										)}
								</>
							) : (
								"This action cannot be undone. This will permanently delete the service and all its deployments."
							)
						}
						fallbackError="Failed to delete service"
						onDelete={handleDelete}
					/>
				</div>
			</section>
		</ConfigPageLayout>
	);
}
