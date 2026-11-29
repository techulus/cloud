import type { ReactNode } from "react";

export function ConfigSection({
	id,
	title,
	children,
}: {
	id: string;
	title: string;
	children: ReactNode;
}) {
	return (
		<section
			id={id}
			data-config-section
			data-config-title={title}
			className="scroll-mt-4 rounded-lg border"
		>
			<h2 className="border-b px-4 py-3 text-sm font-medium">{title}</h2>
			<div className="px-4 py-4">{children}</div>
		</section>
	);
}
