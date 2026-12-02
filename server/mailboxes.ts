import type { Database } from "./db";
export const mailboxes = {
	"privacy@ingest.realadvisor.com": {
		name: "Privacy",
		from: "privacy@realadvisor.com",
	},
	"info@ingest.realadvisor.com": { name: "Info", from: "info@realadvisor.com" },
} as const;
// Live identities are derived only from registered addresses on the ingest domain.
export function liveSender(address: string): string | undefined {
	const match =
		/^([a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?)@ingest\.realadvisor\.com$/.exec(
			address,
		);
	if (!match || match[1].includes("..")) return undefined;
	return `${match[1]}@realadvisor.com`;
}
export interface MailboxConfig {
	name: string;
	from: string;
	collector_only: boolean;
	admin_only: boolean;
	skip_classifiers: boolean;
	outbound_sender_domains: string[];
	drop_automated_and_calendar: boolean;
	pre_ingest_gate_url: string | null;
	pre_ingest_gate_secret: string | null;
}
export async function mailboxConfig(
	db: Database,
	address: string,
): Promise<MailboxConfig | undefined> {
	const from = liveSender(address);
	if (!from) return undefined;
	const [row] =
		await db`SELECT name, collector_only, admin_only, skip_classifiers, to_json(outbound_sender_domains) AS outbound_sender_domains, drop_automated_and_calendar, pre_ingest_gate_url, pre_ingest_gate_secret FROM mailboxes WHERE id=${address} AND email=${address}`;
	if (!row) return undefined;
	return {
		name: row.name as string,
		from,
		collector_only: Boolean(row.collector_only),
		admin_only: Boolean(row.admin_only),
		skip_classifiers: Boolean(row.skip_classifiers),
		outbound_sender_domains: Array.isArray(row.outbound_sender_domains)
			? (row.outbound_sender_domains as string[])
			: [],
		drop_automated_and_calendar: Boolean(row.drop_automated_and_calendar),
		pre_ingest_gate_url: (row.pre_ingest_gate_url as string | null) ?? null,
		pre_ingest_gate_secret:
			(row.pre_ingest_gate_secret as string | null) ?? null,
	};
}
