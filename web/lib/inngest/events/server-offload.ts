import type { ServiceRevisionActor } from "@/lib/service-revision-actor";

export type ServerOffloadEvents = {
	"server/offload-started": {
		data: {
			offloadId: string;
			sourceServerId: string;
			targetServerId: string;
			actor: ServiceRevisionActor | null;
		};
	};
};
