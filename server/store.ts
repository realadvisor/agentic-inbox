import type {
	MailMessage as Email,
	MessageSummary,
	ConversationSummary,
	MessageDetail,
	MailListResponse,
	Attachment,
	ConversationTag,
	ConversationScore,
} from "../shared/mail";
import { liveSender } from "./mailboxes";
import { HTTPException } from "hono/http-exception";
import type { Mailbox } from "../app/types/index";
import { FOLDER_DISPLAY_NAMES } from "../shared/folders";
import type { Database } from "./db";

export interface MessageRow extends Omit<
	MessageDetail,
	"date" | "attachments" | "draft_version" | "tags" | "scores" | "snippet"
> {
	date: Date;
	draft_version?: string | null;
}
export interface NewMessage {
	id?: string;
	sender_identity_id?: string;
	sender: string;
	recipient: string;
	subject: string;
	body: string;
	cc?: string;
	bcc?: string;
	date?: Date;
	folder_id?: string;
	thread_id?: string;
	message_id?: string;
	in_reply_to?: string;
	draft_mode?: Email["draft_mode"];
	draft_source_id?: string | null;
	email_references?: string;
	delivery_status?: MessageRow["delivery_status"];
	read?: boolean;
}

export function serialize<
	T extends Omit<MessageSummary, "date" | "tags" | "scores" | "snippet"> & {
		date: Date;
		body?: string;
		snippet?: string | null;
	},
>(row: T): Omit<T, "date"> & { date: string; snippet: string } {
	return {
		...row,
		date: row.date.toISOString(),
		snippet:
			row.snippet ?? row.body?.replace(/<[^>]*>/g, " ").slice(0, 180) ?? "",
	};
}

function required<T>(row: T | undefined): T {
	if (!row) throw new HTTPException(404, { message: "Not found" });
	return row;
}

export class InboxStore {
	constructor(
		readonly db: Database,
		readonly options: { classifierPreview?: boolean } = {},
	) {}

	async tagsForThreads(mailbox: string, threads: string[]) {
		if (!threads.length) return [];
		return this.db<
			(ConversationTag & { thread_id: string })[]
		>`SELECT t.id, t.name, t.color,t.group_id,g.name AS group_name,g.selection AS group_selection, ct.thread_id, ct.source, ct.actor, ct.created_at, ct.updated_at
		FROM conversation_tags ct JOIN tags t ON t.id=ct.tag_id
		LEFT JOIN tag_groups g ON g.id=t.group_id
		WHERE ct.mailbox_id=${mailbox} AND ct.thread_id IN ${this.db([...new Set(threads)])} AND ct.removed_at IS NULL AND t.archived_at IS NULL ORDER BY g.name,t.position,lower(t.name), t.id`;
	}

	async scoresForThreads(mailbox: string, threads: string[]) {
		if (!threads.length) return [];
		return this.db<
			(ConversationScore & { thread_id: string })[]
		>`SELECT DISTINCT ON (j.thread_id,g.id) j.thread_id,g.id AS group_id,g.name,j.score,j.confidence,(j.status='review') AS needs_review,(SELECT count(*)::int-1 FROM tags levels WHERE levels.group_id=g.id AND levels.archived_at IS NULL) AS maximum FROM conversation_classifications j JOIN classifiers c ON c.id=j.classifier_id JOIN tags t ON t.id=c.tag_id JOIN tag_groups g ON g.id=t.group_id JOIN conversations v ON v.mailbox_id=j.mailbox_id AND v.thread_id=j.thread_id WHERE j.mailbox_id=${mailbox} AND j.thread_id IN ${this.db([...new Set(threads)])} AND g.selection='score' AND t.archived_at IS NULL AND j.score IS NOT NULL AND j.revision=c.revision AND j.generation=v.generation AND j.status IN ('complete','review') AND NOT tag_manually_overridden(j.mailbox_id,j.thread_id,c.tag_id) ORDER BY j.thread_id,g.id,j.updated_at DESC`;
	}
	async listMailboxes() {
		return this.db<
			Mailbox[]
		>`SELECT id, email, name, settings, created_by, created_at, collector_only, admin_only, skip_classifiers, to_json(outbound_sender_domains) AS outbound_sender_domains, drop_automated_and_calendar, pre_ingest_gate_url, (pre_ingest_gate_secret IS NOT NULL) AS pre_ingest_gate_secret_configured FROM mailboxes ORDER BY name`;
	}
	async mailbox(id: string) {
		return required(
			(
				await this.db<
					Mailbox[]
				>`SELECT id, email, name, settings, created_by, created_at, collector_only, admin_only, skip_classifiers, to_json(outbound_sender_domains) AS outbound_sender_domains, drop_automated_and_calendar, pre_ingest_gate_url, (pre_ingest_gate_secret IS NOT NULL) AS pre_ingest_gate_secret_configured FROM mailboxes WHERE id = ${id}`
			)[0],
		);
	}
	async createMailbox(
		email: string,
		name: string,
		actor?: string,
		controls: {
			collector_only?: boolean;
			admin_only?: boolean;
			skip_classifiers?: boolean;
			outbound_sender_domains?: string[];
			drop_automated_and_calendar?: boolean;
			pre_ingest_gate_url?: string | null;
			pre_ingest_gate_secret_encrypted?: string | null;
		} = {},
	) {
		const collectorOnly = Boolean(controls.collector_only);
		const adminOnly = Boolean(controls.admin_only);
		const skipClassifiers = Boolean(controls.skip_classifiers);
		const outboundDomains = controls.outbound_sender_domains ?? [];
		const dropNoise = Boolean(controls.drop_automated_and_calendar);
		const gateUrl = controls.pre_ingest_gate_url ?? null;
		const gateSecret = controls.pre_ingest_gate_secret_encrypted ?? null;
		return this.db.begin(async (tx) => {
			const [mailbox] = await tx<
				Mailbox[]
			>`INSERT INTO mailboxes (id, email, name, created_by, collector_only, admin_only, skip_classifiers, outbound_sender_domains, drop_automated_and_calendar, pre_ingest_gate_url, pre_ingest_gate_secret)
    VALUES (${email}, ${email}, ${name}, ${actor ?? null}, ${collectorOnly}, ${adminOnly}, ${skipClassifiers}, ARRAY(SELECT jsonb_array_elements_text(${tx.json(outboundDomains)}::jsonb)), ${dropNoise}, ${gateUrl}, ${gateSecret})
    RETURNING id, email, name, settings, created_by, created_at, collector_only, admin_only, skip_classifiers, to_json(outbound_sender_domains) AS outbound_sender_domains, drop_automated_and_calendar, pre_ingest_gate_url, (pre_ingest_gate_secret IS NOT NULL) AS pre_ingest_gate_secret_configured`;
			for (const [id, label] of Object.entries(FOLDER_DISPLAY_NAMES)) {
				await tx`INSERT INTO folders (mailbox_id, id, name, is_deletable) VALUES (${email}, ${id}, ${label}, false)`;
			}
			if (!collectorOnly && email !== "all@ingest.realadvisor.com") {
				const address = liveSender(email) ?? email;
				await tx`INSERT INTO sender_identities (id,email,mailbox_id) VALUES (${address},${address},${email})
     ON CONFLICT (id) DO UPDATE SET mailbox_id=EXCLUDED.mailbox_id WHERE sender_identities.mailbox_id IS NULL OR (EXCLUDED.mailbox_id LIKE '%@ingest.realadvisor.com' AND sender_identities.mailbox_id NOT LIKE '%@ingest.realadvisor.com')`;
			}
			return required(mailbox);
		});
	}
	async folders(mailbox: string) {
		return this
			.db`SELECT f.*, count(e.id) FILTER (WHERE NOT e.read)::int AS "unreadCount"
			FROM folders f LEFT JOIN emails e ON e.mailbox_id = f.mailbox_id AND e.folder_id = f.id
			WHERE f.mailbox_id = ${mailbox} GROUP BY f.mailbox_id, f.id ORDER BY f.is_deletable, f.name`;
	}
	async message(mailbox: string, id: string): Promise<MessageDetail> {
		const row = required(
			(
				await this.db<
					MessageRow[]
				>`SELECT *, CASE WHEN delivery_status='draft' THEN md5(jsonb_build_array(recipient,cc,bcc,subject,body,sender_identity_id,draft_mode,draft_source_id)::text) END AS draft_version FROM emails WHERE mailbox_id = ${mailbox} AND id = ${id}`
			)[0],
		);
		const attachments = await this.db<
			Attachment[]
		>`SELECT id, filename, mimetype, size FROM attachments WHERE mailbox_id = ${mailbox} AND email_id = ${id}`;
		return {
			...serialize(row),
			draft_version: row.draft_version ?? null,
			attachments,
			scores: await this.scoresForThreads(mailbox, [row.thread_id!]),
			tags: await this.tagsForThreads(mailbox, [row.thread_id!]),
		};
	}
	async thread(mailbox: string, thread: string): Promise<MessageDetail[]> {
		const rows = await this.db<
			MessageRow[]
		>`SELECT *, CASE WHEN delivery_status='draft' THEN md5(jsonb_build_array(recipient,cc,bcc,subject,body,sender_identity_id,draft_mode,draft_source_id)::text) END AS draft_version FROM emails WHERE mailbox_id = ${mailbox} AND thread_id = ${thread} ORDER BY date, id`;
		const attachments = await this.db<
			(Attachment & { email_id: string })[]
		>`SELECT a.id, a.email_id, a.filename, a.mimetype, a.size
			FROM attachments a JOIN emails e ON e.id = a.email_id AND e.mailbox_id = a.mailbox_id
			WHERE e.mailbox_id = ${mailbox} AND e.thread_id = ${thread}`;
		const tags = await this.tagsForThreads(mailbox, [thread]);
		const scores = await this.scoresForThreads(mailbox, [thread]);
		return rows.map((row) => ({
			scores,
			tags,
			...serialize(row),
			draft_version: row.draft_version ?? null,
			attachments: attachments.filter((a) => a.email_id === row.id),
		}));
	}
	async insert(mailbox: string, input: NewMessage) {
		const id = input.id ?? crypto.randomUUID();
		const [row] = await this.db<MessageRow[]>`INSERT INTO emails ${this.db({
			id,
			mailbox_id: mailbox,
			sender: input.sender,
			...(input.sender_identity_id
				? { sender_identity_id: input.sender_identity_id }
				: {}),
			recipient: input.recipient,
			subject: input.subject,
			body: input.body,
			cc: input.cc ?? "",
			bcc: input.bcc ?? "",
			date: input.date ?? new Date(),
			folder_id: input.folder_id ?? "inbox",
			thread_id: input.thread_id ?? id,
			message_id: input.message_id ?? `<${id}@prototype.invalid>`,
			in_reply_to: input.in_reply_to ?? null,
			...(input.draft_mode !== undefined
				? { draft_mode: input.draft_mode }
				: {}),
			...(input.draft_source_id !== undefined
				? { draft_source_id: input.draft_source_id }
				: {}),
			email_references: input.email_references ?? null,
			delivery_status: input.delivery_status ?? "received",
			read: input.read ?? false,
		})} ON CONFLICT (mailbox_id, message_id) DO NOTHING RETURNING *`;
		return row ? serialize(row) : null;
	}
	async list(
		mailbox: string,
		params: Record<string, string>,
	): Promise<MailListResponse> {
		const page = Math.max(1, Number(params.page) || 1);
		const limit = Math.min(100, Math.max(1, Number(params.limit) || 25));
		const conditions = [this.db`e.mailbox_id = ${mailbox}`];
		const tagIds = [
			...new Set([
				...(params.tag_ids?.split(",").filter(Boolean) ?? []),
				...(params.tag_id ? [params.tag_id] : []),
			]),
		];
		if (tagIds.length) {
			// Find matching conversations once using the mailbox/tag index, rather
			// than counting tags again for every email in the mailbox.
			conditions.push(this.db`e.thread_id IN (
 SELECT ct.thread_id FROM conversation_tags ct JOIN tags t ON t.id=ct.tag_id
 WHERE ct.mailbox_id=${mailbox} AND ct.tag_id IN ${this.db(tagIds)}
 AND ct.removed_at IS NULL AND t.archived_at IS NULL
 ${tagIds.length > 1 && params.tag_match !== "any" ? this.db`GROUP BY ct.thread_id HAVING count(DISTINCT ct.tag_id)=${tagIds.length}` : this.db``}
 )`);
		}

		if (params.needs_review === "true") {
			const preview = this.options.classifierPreview;
			// Build the review set once rather than rechecking every email.
			conditions.push(this.db`e.thread_id IN (
				WITH manual_overrides AS MATERIALIZED (
 SELECT DISTINCT ct.thread_id,target.id AS tag_id FROM conversation_tags ct
 JOIN tags selected ON selected.id=ct.tag_id
 JOIN tags target ON target.id=ct.tag_id OR (target.group_id IS NOT NULL AND selected.group_id=target.group_id)
 WHERE ct.mailbox_id=${mailbox} AND ct.source='manual'
 )
 SELECT DISTINCT r.thread_id FROM ${this.db(preview ? "preview_classifications" : "conversation_classifications")} r
				JOIN ${this.db(preview ? "preview_classifiers" : "classifiers")} c ON c.id=r.classifier_id
				WHERE r.mailbox_id=${mailbox}
				AND ${preview ? this.db`c.enabled` : this.db`(c.enabled OR r.priority=2)`} ${preview ? this.db`AND r.answer IS NULL` : this.db`AND (r.answer IS NULL OR r.error='group_conflict')`}
				${preview ? this.db`` : this.db`AND r.status IN ('review','error')`}
				AND NOT EXISTS (
                    SELECT 1 FROM manual_overrides m
                    WHERE m.thread_id=r.thread_id AND m.tag_id=c.tag_id
                )
			)`);
		}
		if (params.status)
			conditions.push(
				this
					.db`EXISTS (SELECT 1 FROM conversations workflow WHERE workflow.mailbox_id = e.mailbox_id AND workflow.thread_id = e.thread_id AND workflow.status = ${params.status})`,
			);
		if (params.folder === "all")
			conditions.push(this.db`e.delivery_status = 'received'`);
		else if (params.folder)
			conditions.push(this.db`e.folder_id = ${params.folder}`);
		if (params.thread_id)
			conditions.push(this.db`e.thread_id = ${params.thread_id}`);
		if (params.query) {
			const value = `%${escapeLike(params.query)}%`;
			conditions.push(
				this
					.db`(e.subject ILIKE ${value} OR e.sender ILIKE ${value} OR e.recipient ILIKE ${value} OR e.body ILIKE ${value})`,
			);
		}
		for (const [parameter, column] of [
			["from", "sender"],
			["to", "recipient"],
			["subject", "subject"],
		]) {
			if (params[parameter])
				conditions.push(
					this.db`${this.db(`e.${column}`)} ILIKE ${`%${escapeLike(
						params[parameter],
					)}%`}`,
				);
		}
		for (const [parameter, column] of [
			["is_read", "read"],
			["is_starred", "starred"],
		]) {
			if (params[parameter] !== undefined)
				conditions.push(
					this.db`${this.db(`e.${column}`)} = ${params[parameter] === "true"}`,
				);
		}
		if (params.date_start)
			conditions.push(this.db`e.date >= ${params.date_start}::timestamptz`);
		if (params.date_end)
			conditions.push(this.db`e.date < ${params.date_end}::timestamptz`);
		if (params.has_attachment === "true")
			conditions.push(
				this
					.db`EXISTS (SELECT 1 FROM attachments a WHERE a.email_id = e.id AND a.mailbox_id = e.mailbox_id)`,
			);
		const where = conditions.reduce((a, b) => this.db`${a} AND ${b}`);
		const threaded = params.threaded === "true";
		const column = ["date", "subject", "sender"].includes(params.sortColumn)
			? params.sortColumn
			: "date";
		const sortFields =
			column === "date" ? this.db`` : this.db`,${this.db(`e.${column}`)}`;
		const selection = threaded
			? this
					.db`SELECT DISTINCT ON (e.thread_id) e.id,e.mailbox_id,e.thread_id,e.date${sortFields} FROM emails e WHERE ${where} ORDER BY e.thread_id, e.date DESC, e.id`
			: this
					.db`SELECT e.id,e.mailbox_id,e.thread_id,e.date${sortFields} FROM emails e WHERE ${where}`;
		const direction =
			params.sortDirection === "ASC" ? this.db`ASC` : this.db`DESC`;
		const scoreOrder = params.score_group
			? this
					.db`(SELECT max(j.score) FROM conversation_classifications j JOIN classifiers c ON c.id=j.classifier_id JOIN tags t ON t.id=c.tag_id JOIN tag_groups g ON g.id=t.group_id JOIN conversations v ON v.mailbox_id=j.mailbox_id AND v.thread_id=j.thread_id WHERE j.mailbox_id=selected.mailbox_id AND j.thread_id=selected.thread_id AND g.id=${params.score_group} AND g.selection='score' AND t.archived_at IS NULL AND j.revision=c.revision AND j.generation=v.generation AND j.status IN ('complete','review') AND NOT tag_manually_overridden(j.mailbox_id,j.thread_id,c.tag_id)) DESC NULLS LAST,`
			: this.db``;
		const projection =
			params.view === "summary"
				? this
						.db`e.id,e.mailbox_id,e.folder_id,e.subject,e.sender,e.recipient,e.cc,e.bcc,e.date,e.read,e.starred,e.thread_id,e.message_id,e.in_reply_to,e.email_references,e.draft_mode,e.draft_source_id,e.delivery_status,e.reply_to,e.sender_identity_id,
 left(regexp_replace(e.body, '<[^>]*>', ' ', 'g'),180) AS snippet`
				: this.db`e.*`;
		const records = await this.db<
			(Omit<ConversationSummary, "date" | "tags" | "scores"> & {
				date: Date;
				body?: string;
				raw_headers?: string | null;
				total_count: number;
			})[]
		>`WITH matched AS MATERIALIZED (${selection}), page AS MATERIALIZED (
 SELECT selected.* FROM matched selected ORDER BY ${scoreOrder} ${this.db(column)} ${direction},id LIMIT ${limit} OFFSET ${(page - 1) * limit}
 ) SELECT ${projection},workflow.status AS thread_status,stats.*,totals.total_count
 FROM (SELECT count(*)::int AS total_count FROM matched) totals
 LEFT JOIN page selected ON true LEFT JOIN emails e ON e.id=selected.id AND e.mailbox_id=selected.mailbox_id
 LEFT JOIN conversations workflow ON workflow.mailbox_id=selected.mailbox_id AND workflow.thread_id=selected.thread_id
 CROSS JOIN LATERAL (
 SELECT count(*)::int AS thread_count,count(*) FILTER (WHERE NOT t.read)::int AS thread_unread_count,
 bool_or(t.folder_id='draft') AS has_draft,string_agg(DISTINCT t.sender, ', ') AS participants
 FROM emails t WHERE t.mailbox_id=selected.mailbox_id AND t.thread_id=selected.thread_id
 ) stats ORDER BY ${scoreOrder} ${this.db(`selected.${column}`)} ${direction},selected.id`;
		const totalCount = records[0]?.total_count ?? 0;
		const rows = records
			.filter((row) => row.id)
			.map(({ total_count: _total, ...row }) => row);
		const threads = rows.map((row) => row.thread_id!);
		const [tags, scores] = await Promise.all([
			this.tagsForThreads(mailbox, threads),
			this.scoresForThreads(mailbox, threads),
		]);

		return {
			emails: rows.map((row) => ({
				...serialize(row),
				scores: scores.filter((score) => score.thread_id === row.thread_id),
				tags: tags.filter((tag) => tag.thread_id === row.thread_id),
			})),
			totalCount,
		};
	}
}

function escapeLike(value: string) {
	return value.replace(/[\\%_]/g, "\\$&");
}
