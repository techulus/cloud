import { eventType, staticSchema } from "inngest";

export type { BackupEvents } from "./backup";
export type { BuildEvents } from "./build";
export type { MigrationEvents } from "./migration";
export type { NotificationEvent, NotificationEvents } from "./notification";
export type { PreviewEvents } from "./preview";
export type { ResourceEvents } from "./resource";
export type { RestoreEvents } from "./restore";
export type { RolloutEvents } from "./rollout";
export type { ServerOffloadEvents } from "./server-offload";
export type { ServiceDeletionEvents } from "./service-deletion";
export type { ServiceCronEvents } from "./service-cron";

import type { BackupEvents } from "./backup";
import type { BuildEvents } from "./build";
import type { MigrationEvents } from "./migration";
import type { NotificationEvents } from "./notification";
import type { PreviewEvents } from "./preview";
import type { ResourceEvents } from "./resource";
import type { RestoreEvents } from "./restore";
import type { RolloutEvents } from "./rollout";
import type { ServerOffloadEvents } from "./server-offload";
import type { ServiceDeletionEvents } from "./service-deletion";
import type { ServiceCronEvents } from "./service-cron";

export type Events = RolloutEvents &
	MigrationEvents &
	BackupEvents &
	RestoreEvents &
	BuildEvents &
	ServerOffloadEvents &
	ServiceDeletionEvents &
	ResourceEvents &
	NotificationEvents &
	PreviewEvents &
	ServiceCronEvents;

type EventName = keyof Events & string;
type EventData<TName extends EventName> = Events[TName]["data"];

const defineEvent = <TName extends EventName>(name: TName) =>
	eventType(name, { schema: staticSchema<EventData<TName>>() });

export const inngestEvents = {
	resourceStatusChanged: defineEvent("resource/status-changed"),

	rolloutCreated: defineEvent("rollout/created"),
	rolloutCancelled: defineEvent("rollout/cancelled"),
	serverDnsSynced: defineEvent("server/dns-synced"),

	migrationStarted: defineEvent("migration/started"),
	migrationCancelled: defineEvent("migration/cancelled"),
	migrationRestoreFinished: defineEvent("migration/restore-finished"),

	backupStarted: defineEvent("backup/started"),

	restoreTrigger: defineEvent("restore/trigger"),
	restoreStarted: defineEvent("restore/started"),
	restoreCompleted: defineEvent("restore/completed"),
	restoreFailed: defineEvent("restore/failed"),

	serverOffloadStarted: defineEvent("server/offload-started"),

	serviceDeletionStarted: defineEvent("service-deletion/started"),
	serviceRestoreStarted: defineEvent("service-restore/started"),

	buildTrigger: defineEvent("build/trigger"),
	buildStarted: defineEvent("build/started"),
	buildCancelled: defineEvent("build/cancelled"),
	buildCompleted: defineEvent("build/completed"),
	manifestCompleted: defineEvent("manifest/completed"),
	manifestFailed: defineEvent("manifest/failed"),
	previewSyncRequested: defineEvent("preview/sync-requested"),
	previewCloseRequested: defineEvent("preview/close-requested"),
	previewServiceReconcileRequested: defineEvent(
		"preview/service-reconcile-requested",
	),
	notificationRequested: defineEvent("notification/requested"),
	serviceCronExecute: defineEvent("service-cron/execute"),
};
