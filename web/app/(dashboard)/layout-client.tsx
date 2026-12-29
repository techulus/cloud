"use client";

import { LogOut, Plug, Settings, User } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import {
	BreadcrumbDataProvider,
	useBreadcrumbs,
} from "@/components/core/breadcrumb-data";
import { DashboardCommandMenu } from "@/components/dashboard/dashboard-command-menu";
import { DashboardPageSkeleton } from "@/components/dashboard/dashboard-page-skeleton";
import { NotificationBell } from "@/components/dashboard/notification-bell";
import { OfflineServersBanner } from "@/components/server/offline-servers-banner";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Toaster } from "@/components/ui/sonner";
import { signOut, useSession } from "@/lib/auth-client";

function DashboardHeader({ email, name }: { email: string; name: string }) {
	const router = useRouter();
	const breadcrumbs = useBreadcrumbs();
	const getBreadcrumbKey = (
		crumb: (typeof breadcrumbs)[number],
		index: number,
	) => `${crumb.href}:${crumb.label}:${index}`;

	const mobileBreadcrumbs =
		breadcrumbs.length > 2 ? breadcrumbs.slice(-2) : breadcrumbs;
	const showEllipsis = breadcrumbs.length > 2;

	return (
		<header className="h-14 border-b">
			<div className="container max-w-full mx-auto px-4 h-full flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-3">
					<Link href="/dashboard" className="flex items-center">
						<Image
							src="/logo.png"
							alt="Techulus Cloud"
							className="h-6"
							width={24}
							height={24}
						/>
					</Link>
					{breadcrumbs.length > 0 ? (
						<>
							<nav className="hidden min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-sm sm:flex">
								{breadcrumbs.map((crumb, index) => (
									<span
										key={getBreadcrumbKey(crumb, index)}
										className="flex items-center gap-2"
									>
										<Link
											href={crumb.href}
											className={
												index === breadcrumbs.length - 1
													? "font-semibold text-foreground"
													: "text-muted-foreground hover:text-foreground transition-colors"
											}
										>
											{crumb.label}
										</Link>
										{index < breadcrumbs.length - 1 && (
											<span className="text-muted-foreground">/</span>
										)}
									</span>
								))}
							</nav>
							<nav className="flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-sm sm:hidden">
								{showEllipsis && (
									<>
										<span className="text-muted-foreground">...</span>
										<span className="text-muted-foreground">/</span>
									</>
								)}
								{mobileBreadcrumbs.map((crumb, index) => (
									<span
										key={getBreadcrumbKey(crumb, index)}
										className="flex items-center gap-2"
									>
										<Link
											href={crumb.href}
											className={
												index === mobileBreadcrumbs.length - 1
													? "font-semibold text-foreground"
													: "text-muted-foreground hover:text-foreground transition-colors"
											}
										>
											{crumb.label}
										</Link>
										{index < mobileBreadcrumbs.length - 1 && (
											<span className="text-muted-foreground">/</span>
										)}
									</span>
								))}
							</nav>
						</>
					) : (
						<span className="text-sm font-semibold">techulus.cloud</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<DashboardCommandMenu />
					<NotificationBell />
					<DropdownMenu>
						<DropdownMenuTrigger
							className="flex items-center rounded-md p-2 hover:bg-accent transition-colors cursor-pointer"
							render={<button type="button" />}
						>
							<User className="size-4" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" sideOffset={8} className="w-40">
							<DropdownMenuGroup>
								<DropdownMenuLabel>
									<span className="block truncate text-sm font-semibold">
										{name}
									</span>
									<span className="block truncate text-xs font-normal text-muted-foreground">
										{email}
									</span>
								</DropdownMenuLabel>
							</DropdownMenuGroup>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								render={<Link href="/dashboard/settings" />}
								className="cursor-pointer"
							>
								<Settings className="size-4" />
								Settings
							</DropdownMenuItem>
							<DropdownMenuItem
								render={<Link href="/dashboard/mcp" />}
								className="cursor-pointer"
							>
								<Plug className="size-4" />
								MCP
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								variant="destructive"
								onClick={() => signOut().then(() => router.push("/"))}
								className="cursor-pointer"
							>
								<LogOut className="size-4" />
								Sign Out
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>
		</header>
	);
}

export function DashboardLayoutClient({
	children,
}: {
	children: React.ReactNode;
}) {
	const router = useRouter();
	const { data: session, isPending } = useSession();

	useEffect(() => {
		if (!isPending && !session) {
			router.push("/");
		}
	}, [session, isPending, router]);

	if (isPending) {
		return <DashboardPageSkeleton />;
	}

	if (!session) {
		return null;
	}

	return (
		<BreadcrumbDataProvider>
			<div className="min-h-screen">
				<DashboardHeader email={session.user.email} name={session.user.name} />
				<OfflineServersBanner />
				<main>{children}</main>
				<Toaster />
			</div>
		</BreadcrumbDataProvider>
	);
}
