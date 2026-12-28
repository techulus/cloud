import type { z } from "zod";
import {
	type PublicSource,
	replaceConfigurationSchema,
} from "@/lib/public-api";

export const configurationChangesSchema = replaceConfigurationSchema.partial();
type ConfigurationChanges = z.infer<typeof configurationChangesSchema>;

/** JSON body returned by `getServiceDetails`. */
export type ServiceDetails = {
	service: {
		name: string;
		source: PublicSource;
		hostname: string;
		ports: Array<{
			containerPort: number;
			public: boolean;
			domain: string | null;
		}>;
		placement:
			| {
					mode: "automatic";
					replicas: number;
					autoscaling?: { minReplicas: number; maxReplicas: number };
			  }
			| {
					mode: "manual";
					servers: Array<{ serverId: string; count: number }>;
			  };
		healthCheck: Record<string, unknown> | null;
		startCommand: string | null;
		resources: Record<string, unknown> | null;
		crons: Array<{ path: string; schedule: string }>;
	};
	management: {
		patchable: boolean;
		blockers: Array<{ code: string; message: string }>;
	};
};

/**
 * Overlay changes on the current service to build the complete replacement that
 * the configuration API requires. The read shape has fields the API rejects.
 */
export function mergeServiceChanges(
	{ service }: ServiceDetails,
	changes: ConfigurationChanges,
) {
	return {
		name: service.name,
		source: service.source,
		hostname: service.hostname,
		ports: service.ports.map(({ containerPort, public: isPublic, domain }) => ({
			containerPort,
			public: isPublic,
			domain,
		})),
		placement:
			service.placement.mode === "manual"
				? {
						mode: "manual",
						placements: service.placement.servers.map(
							({ serverId, count }) => ({ serverId, count }),
						),
					}
				: service.placement,
		healthCheck: service.healthCheck,
		startCommand: service.startCommand,
		resources: service.resources,
		crons: service.crons,
		...changes,
	};
}
