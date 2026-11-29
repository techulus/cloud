"use client";

import {
	type MouseEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import type { ConfigChange } from "@/lib/service-config";
import { cn } from "@/lib/utils";

type IndexEntry = { id: string; title: string };

// A section counts as "in view" once its top passes this line from the viewport top.
const ACTIVE_OFFSET_PX = 96;

// Maps diffConfigs() field labels (lib/service-config.ts) to section ids.
function sectionIdsForChange(field: string): string[] {
	if (field === "Image" || field === "Source" || field.startsWith("GitHub ")) {
		return ["source"];
	}
	if (
		field === "Placement mode" ||
		field === "Desired replicas" ||
		field === "Autoscaling" ||
		field.endsWith(" replicas")
	) {
		return ["replicas", "placement"];
	}
	// Adding the first volume / removing the last one flips stateful.
	if (field === "Service type" || field.startsWith("Volume")) {
		return ["volumes"];
	}
	if (field === "Secret") return ["environment-variables"];
	if (field.startsWith("Port ") || field === "Private endpoint") {
		return ["networking"];
	}
	if (field.startsWith("Health check")) return ["health-check"];
	if (field === "CPU limit" || field === "Memory limit") {
		return ["resource-limits"];
	}
	if (field.startsWith("Serverless")) return ["serverless"];
	if (field === "Start command") return ["start-command"];
	return [];
}

export function ConfigPageLayout({
	pendingChanges,
	children,
}: {
	pendingChanges: ConfigChange[];
	children: ReactNode;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const pendingSectionIds = new Set(
		pendingChanges.flatMap((change) => sectionIdsForChange(change.field)),
	);

	return (
		<div className="lg:grid lg:grid-cols-[minmax(0,1fr)_200px] lg:gap-8">
			<div ref={containerRef} className="min-w-0 space-y-4">
				{children}
			</div>
			<aside className="hidden lg:block">
				<ConfigIndex
					containerRef={containerRef}
					pendingSectionIds={pendingSectionIds}
				/>
			</aside>
		</div>
	);
}

function sameEntries(a: IndexEntry[], b: IndexEntry[]) {
	return (
		a.length === b.length &&
		a.every((entry, i) => entry.id === b[i].id && entry.title === b[i].title)
	);
}

type PendingRelease = { handler: () => void; timer: number };

function cancelPendingRelease(ref: RefObject<PendingRelease | null>) {
	const pending = ref.current;
	if (!pending) return;
	window.removeEventListener("scrollend", pending.handler);
	window.clearTimeout(pending.timer);
	ref.current = null;
}

function ConfigIndex({
	containerRef,
	pendingSectionIds,
}: {
	containerRef: RefObject<HTMLDivElement | null>;
	pendingSectionIds: ReadonlySet<string>;
}) {
	const [entries, setEntries] = useState<IndexEntry[]>([]);
	const [activeId, setActiveId] = useState<string | null>(null);
	const scrollingToRef = useRef(false);
	const pendingReleaseRef = useRef<PendingRelease | null>(null);

	// Read sections from the DOM so conditionally rendered ones (Placement vs
	// Replicas, Serverless) are listed only when present, in render order.
	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;

		const read = () => {
			const next = Array.from(
				container.querySelectorAll<HTMLElement>(
					":scope > [data-config-section]",
				),
			).map((el) => ({ id: el.id, title: el.dataset.configTitle ?? el.id }));
			setEntries((prev) => (sameEntries(prev, next) ? prev : next));
		};

		read();
		const observer = new MutationObserver(read);
		// A section can also change identity in place (ReplicasSection swaps
		// Replicas <-> Placement when the service flips stateful), so watch the
		// attributes the index reads, not just additions/removals.
		observer.observe(container, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["id", "data-config-title"],
		});
		return () => observer.disconnect();
	}, [containerRef]);

	// Sections render client-side after the service loads, so the browser's own
	// hash navigation has already run against an empty page.
	useEffect(() => {
		let id: string;
		try {
			id = decodeURIComponent(window.location.hash.slice(1));
		} catch {
			return;
		}
		if (id) document.getElementById(id)?.scrollIntoView();
	}, []);

	useEffect(() => {
		if (entries.length === 0) return;
		let frame = 0;

		const update = () => {
			frame = 0;
			if (scrollingToRef.current) return;
			const atBottom =
				window.innerHeight + window.scrollY >=
				document.documentElement.scrollHeight - 2;
			if (atBottom) {
				setActiveId(entries[entries.length - 1].id);
				return;
			}
			let current = entries[0].id;
			for (const entry of entries) {
				const el = document.getElementById(entry.id);
				if (el && el.getBoundingClientRect().top <= ACTIVE_OFFSET_PX) {
					current = entry.id;
				}
			}
			setActiveId(current);
		};

		const onScroll = () => {
			if (!frame) frame = requestAnimationFrame(update);
		};

		update();
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			window.removeEventListener("scroll", onScroll);
			cancelAnimationFrame(frame);
		};
	}, [entries]);

	useEffect(() => () => cancelPendingRelease(pendingReleaseRef), []);

	const handleClick = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
		const el = document.getElementById(id);
		if (!el) return;
		event.preventDefault();

		// Pin the clicked entry while smooth-scrolling, otherwise the highlight
		// walks through every section in between (or never reaches a short
		// section near the bottom).
		scrollingToRef.current = true;
		setActiveId(id);
		cancelPendingRelease(pendingReleaseRef);
		const handler = () => {
			cancelPendingRelease(pendingReleaseRef);
			scrollingToRef.current = false;
		};
		window.addEventListener("scrollend", handler);
		pendingReleaseRef.current = {
			handler,
			// Fallback for clicks that don't scroll and browsers without scrollend.
			timer: window.setTimeout(handler, 1000),
		};

		el.scrollIntoView({ behavior: "smooth", block: "start" });
		window.history.replaceState(null, "", `#${id}`);
	};

	if (entries.length === 0) return null;

	return (
		<nav aria-label="On this page" className="sticky top-4 space-y-0.5">
			<p className="px-2 pb-2 text-xs font-medium text-muted-foreground">
				On this page
			</p>
			{entries.map((entry) => {
				const isActive = entry.id === activeId;
				const isPending = pendingSectionIds.has(entry.id);
				return (
					<a
						key={entry.id}
						href={`#${entry.id}`}
						onClick={(event) => handleClick(event, entry.id)}
						aria-current={isActive ? "location" : undefined}
						className={cn(
							"flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm transition-colors",
							isActive
								? "bg-muted font-medium text-foreground"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						<span className="truncate">{entry.title}</span>
						{isPending ? (
							<span
								role="img"
								aria-label="Undeployed changes"
								title="Saved changes not yet deployed"
								className="size-1.5 shrink-0 rounded-full bg-amber-500"
							/>
						) : null}
					</a>
				);
			})}
		</nav>
	);
}
