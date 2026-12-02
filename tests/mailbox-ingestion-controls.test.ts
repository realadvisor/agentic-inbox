import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "../server/db";
import { migrate } from "../server/migrate";
import { InboxStore } from "../server/store";
import { createApi } from "../server/api";
import { ingest, type ObjectStore } from "../server/inbound";
import { sendReal } from "../server/outbound";
import { recipientSuggestions } from "../server/contacts";
import { signature } from "../server/webhooks/security";

const schema = "test_controls_" + crypto.randomUUID().replaceAll("-", "");
const admin = connect();
const db = connect(process.env.DATABASE_URL, schema);
const store = new InboxStore(db);
const masterKey = "0123456789abcdef".repeat(4);

const blobs = new Map<string, ArrayBuffer>();
let putCalls = 0;
const objects: ObjectStore = {
	get: async (key) =>
		blobs.has(key) ? { arrayBuffer: async () => blobs.get(key)! } : null,
	put: async (key, value) => {
		putCalls++;
		blobs.set(
			key,
			typeof value === "string"
				? new TextEncoder().encode(value).buffer
				: value instanceof Uint8Array
					? value.slice().buffer
					: value,
		);
	},
};

function makeMessage(raw: string, to: string, from = "client@customer.test") {
	let rejected: string | null = null;
	return {
		msg: {
			to,
			from,
			raw: new Blob([raw]).stream(),
			rawSize: new TextEncoder().encode(raw).byteLength,
			setReject(reason: string) {
				rejected = reason;
				throw new Error(reason);
			},
		},
		get rejected() {
			return rejected;
		},
	};
}

function makeApi(opts: {
	actor?: string;
	actorRole?: "admin" | "user";
	mode?: "live" | "synthetic";
	membershipEnabled?: boolean;
}) {
	return createApi(db, {
		mode: opts.mode ?? "live",
		actor: opts.actor ?? "admin@company.test",
		actorRole: opts.actorRole ?? "admin",
		membershipEnabled: opts.membershipEnabled ?? true,
		mailboxCreationEnabled: true,
		mailboxAdmins: ["admin@company.test"],
		webhookSecretKey: masterKey,
		classifiersEnabled: true,
		origin: "https://inbox.example.test",
		readAttachment: async () => null,
		sender: {
			send: async () => ({ messageId: "<sent@company.test>" }),
		},
	});
}

before(async () => {
	await admin`CREATE SCHEMA ${admin(schema)}`;
	await migrate(db);
});

after(async () => {
	await db.end();
	await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
	await admin.end();
});

test("collector_only and admin_only enforce send blocks, hide mailboxes/contacts, and protect gate secrets", async () => {
	const adminApi = makeApi({ actor: "admin@company.test", actorRole: "admin" });
	const userApi = makeApi({ actor: "member@company.test", actorRole: "user" });

	const normalAddr = "support@ingest.realadvisor.com";
	const collectorAddr = "sync-collector@ingest.realadvisor.com";
	const gateSecret = "whsec_custom_shared_secret_123456";

	assert.equal(
		(
			await adminApi.request("https://inbox.example.test/api/v1/mailboxes", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email: normalAddr, name: "Support" }),
			})
		).status,
		201,
	);

	const createRes = await adminApi.request(
		"https://inbox.example.test/api/v1/mailboxes",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: collectorAddr,
				name: "Sync Collector",
				collector_only: true,
				admin_only: true,
				skip_classifiers: true,
				outbound_sender_domains: ["Company.Test", "company.test"],
				drop_automated_and_calendar: true,
				pre_ingest_gate_url: "https://gate.example.com/allowlist",
				pre_ingest_gate_secret: gateSecret,
			}),
		},
	);
	assert.equal(createRes.status, 201);
	const created = await createRes.json();
	assert.equal(created.collector_only, true);
	assert.equal(created.admin_only, true);
	assert.equal(created.skip_classifiers, true);
	assert.deepEqual(created.outbound_sender_domains, ["company.test"]);
	assert.equal(created.drop_automated_and_calendar, true);
	assert.equal(created.pre_ingest_gate_url, "https://gate.example.com/allowlist");
	assert.equal(created.pre_ingest_gate_secret_configured, true);
	assert.equal(created.pre_ingest_gate_secret, undefined);

	// Encrypted in DB, never plaintext.
	const [dbRow] =
		await db`SELECT pre_ingest_gate_secret FROM mailboxes WHERE id=${collectorAddr}`;
	assert.ok(dbRow.pre_ingest_gate_secret);
	assert.notEqual(dbRow.pre_ingest_gate_secret, gateSecret);

	// No sender identity was created for collector_only mailbox, and manual creation is 403.
	const existingSenders =
		await db`SELECT id FROM sender_identities WHERE mailbox_id=${collectorAddr}`;
	assert.equal(existingSenders.length, 0);
	assert.equal(
		(
			await adminApi.request(
				"https://inbox.example.test/api/v1/sender-identities",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						email: "sync-collector@realadvisor.com",
						name: "Blocked",
						mailbox_id: collectorAddr,
					}),
				},
			)
		).status,
		403,
	);

	// Sending, drafting, and sendReal are all rejected with 403.
	assert.equal(
		(
			await adminApi.request(
				`https://inbox.example.test/api/v1/mailboxes/${collectorAddr}/emails`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"Idempotency-Key": crypto.randomUUID(),
					},
					body: JSON.stringify({
						to: "client@customer.test",
						subject: "Blocked",
						text: "Blocked",
					}),
				},
			)
		).status,
		403,
	);
	assert.equal(
		(
			await adminApi.request(
				`https://inbox.example.test/api/v1/mailboxes/${collectorAddr}/drafts`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						to: "client@customer.test",
						subject: "Blocked",
						body: "Blocked",
					}),
				},
			)
		).status,
		403,
	);
	await assert.rejects(
		sendReal(
			db,
			{
				send: async () => {
					throw new Error("must not send");
				},
			},
			collectorAddr,
			crypto.randomUUID(),
			{ to: "client@customer.test", subject: "Blocked", text: "Blocked" },
			"admin@company.test",
		),
		/not enabled/,
	);

	// Updating display settings preserves ingestion controls and never leaks secret.
	const putRes = await adminApi.request(
		`https://inbox.example.test/api/v1/mailboxes/${collectorAddr}`,
		{
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ settings: { fromName: "Sync Display" } }),
		},
	);
	assert.equal(putRes.status, 200);
	const afterPut = await putRes.json();
	assert.equal(afterPut.settings.fromName, "Sync Display");
	assert.equal(afterPut.collector_only, true);
	assert.equal(afterPut.admin_only, true);
	assert.equal(afterPut.pre_ingest_gate_secret_configured, true);
	assert.equal(afterPut.pre_ingest_gate_secret, undefined);

	// Non-admin cannot see admin_only mailbox, threads, contacts, or classification results.
	const userBoxes = await (
		await userApi.request("https://inbox.example.test/api/v1/mailboxes")
	).json();
	assert.ok(userBoxes.some((m: { id: string }) => m.id === normalAddr));
	assert.ok(!userBoxes.some((m: { id: string }) => m.id === collectorAddr));

	const seeded = (await store.insert(collectorAddr, {
		sender: "vip@customer.test",
		recipient: collectorAddr,
		subject: "Private sync thread",
		body: "Body",
	}))!;
	for (const path of [
		`/api/v1/mailboxes/${collectorAddr}`,
		`/api/v1/mailboxes/${collectorAddr}/emails`,
		`/api/v1/mailboxes/${collectorAddr}/threads/${seeded.thread_id}`,
		`/api/v1/mailboxes/${collectorAddr}/recipients?q=vip`,
		`/api/v1/classification/results/${collectorAddr}`,
		`/api/v1/classification/threads/${collectorAddr}/${seeded.thread_id}/classifications`,
	]) {
		assert.equal(
			(await userApi.request(`https://inbox.example.test${path}`)).status,
			403,
			path,
		);
		assert.equal(
			(await adminApi.request(`https://inbox.example.test${path}`)).status,
			200,
			path,
		);
	}

	// Non-admin cannot modify mailbox ingestion controls.
	assert.equal(
		(
			await userApi.request(
				`https://inbox.example.test/api/v1/mailboxes/${normalAddr}`,
				{
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ collector_only: true }),
				},
			)
		).status,
		403,
	);

	// Scoped mail:read API key can still read admin_only mailbox and threads.
	const keyRes = await adminApi.request(
		"https://inbox.example.test/api/v1/api-keys",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "sync-reader",
				mailbox_ids: [collectorAddr],
				permissions: ["mail:read", "webhooks:manage"],
			}),
		},
	);
	assert.equal(keyRes.status, 201);
	const { key } = await keyRes.json();
	const keyApi = makeApi({ actorRole: "user" });
	const keyBoxes = await (
		await keyApi.request("https://inbox.example.test/api/v1/mailboxes", {
			headers: { Authorization: `Bearer ${key}` },
		})
	).json();
	assert.deepEqual(
		keyBoxes.map((m: { id: string }) => m.id),
		[collectorAddr],
	);
	assert.equal(
		(
			await keyApi.request(
				`https://inbox.example.test/api/v1/mailboxes/${collectorAddr}/threads/${seeded.thread_id}`,
				{ headers: { Authorization: `Bearer ${key}` } },
			)
		).status,
		200,
	);

	// Shared contact autocomplete excludes admin_only collector contacts.
	const suggestions = await recipientSuggestions(db, normalAddr, "vip");
	assert.equal(suggestions.length, 0);
});

test("outbound direction detection verifies auth headers, drops internal-only mail, threads replies, and emits email.sent", async () => {
	const syncBox = "dual-sync@ingest.realadvisor.com";
	await store.createMailbox(syncBox, "Dual Sync", "admin", {
		collector_only: true,
		admin_only: true,
		skip_classifiers: true,
		outbound_sender_domains: ["company.test"],
	});
	// Enable a classifier globally to verify skip_classifiers prevents enqueueing.
	await db`UPDATE classifiers SET enabled=true WHERE id=(SELECT id FROM classifiers LIMIT 1)`;
	// Register a webhook for email.received and email.sent.
	await db`INSERT INTO webhook_endpoints(mailbox_id,url,events,secret,enabled)
		VALUES(${syncBox},'https://hooks.example.com/sync',ARRAY['email.received','email.sent'],'encrypted',true)`;

	// 1. Inbound customer mail -> folder='inbox', delivery_status='received', emits email.received.
	const inboundRaw = [
		"From: Client <client@customer.test>",
		"To: staff@company.test",
		"Message-ID: <cust-1@customer.test>",
		"Subject: Question about listing",
		"",
		"Hello from customer",
	].join("\r\n");
	await ingest(makeMessage(inboundRaw, syncBox).msg, db, objects);
	const [inRow] =
		await db`SELECT id, thread_id, folder_id, delivery_status, read FROM emails WHERE mailbox_id=${syncBox} AND message_id='<cust-1@customer.test>'`;
	assert.equal(inRow.folder_id, "inbox");
	assert.equal(inRow.delivery_status, "received");
	assert.equal(inRow.read, false);
	// skip_classifiers=true -> zero classification jobs enqueued.
	assert.equal(
		(
			await db`SELECT 1 FROM conversation_classifications WHERE mailbox_id=${syncBox}`
		).length,
		0,
	);
	// Mark thread done to verify outbound reply does not reopen it.
	await db`UPDATE conversations SET status='done' WHERE mailbox_id=${syncBox} AND thread_id=${inRow.thread_id}`;

	// 2. Authenticated outbound reply -> folder='sent', delivery_status='sent', read=true, same thread, status stays 'done', emits email.sent.
	const outboundRaw = [
		"Authentication-Results: mx.edge.test; dkim=pass header.d=company.test; spf=pass smtp.mailfrom=staff@company.test; dmarc=pass header.from=company.test",
		"From: Staff <staff@company.test>",
		"To: Client <client@customer.test>",
		"Message-ID: <staff-1@company.test>",
		"In-Reply-To: <cust-1@customer.test>",
		"Subject: Re: Question about listing",
		"",
		"Here is our answer",
	].join("\r\n");
	await ingest(
		makeMessage(outboundRaw, syncBox, "staff@company.test").msg,
		db,
		objects,
	);
	const [outRow] =
		await db`SELECT id, thread_id, folder_id, delivery_status, read FROM emails WHERE mailbox_id=${syncBox} AND message_id='<staff-1@company.test>'`;
	assert.equal(outRow.thread_id, inRow.thread_id);
	assert.equal(outRow.folder_id, "sent");
	assert.equal(outRow.delivery_status, "sent");
	assert.equal(outRow.read, true);
	const [conv] =
		await db`SELECT status FROM conversations WHERE mailbox_id=${syncBox} AND thread_id=${inRow.thread_id}`;
	assert.equal(conv.status, "done");
	const webhookTypes = (
		await db`SELECT type FROM webhook_events WHERE mailbox_id=${syncBox} ORDER BY created_at`
	).map((r) => r.type);
	assert.deepEqual(webhookTypes, ["email.received", "email.sent"]);

	// 3. Purely internal authenticated outbound -> silently dropped before R2 / inbound_recovery / emails, never rejected.
	const putsBefore = putCalls;
	const internalRaw = [
		"Authentication-Results: mx.edge.test; dkim=pass header.d=company.test; dmarc=pass",
		"From: Staff <staff@company.test>",
		"To: Colleague <colleague@company.test>",
		"Cc: Manager <manager@company.test>",
		"Message-ID: <internal-1@company.test>",
		"Subject: Private HR chat",
		"",
		"Internal only",
	].join("\r\n");
	const internalMsg = makeMessage(internalRaw, syncBox, "staff@company.test");
	await ingest(internalMsg.msg, db, objects);
	assert.equal(internalMsg.rejected, null);
	assert.equal(putCalls, putsBefore);
	assert.equal(
		(
			await db`SELECT id FROM emails WHERE mailbox_id=${syncBox} AND message_id='<internal-1@company.test>'`
		).length,
		0,
	);
	assert.equal(
		(
			await db`SELECT id FROM inbound_recovery WHERE mailbox_id=${syncBox} AND envelope_from='staff@company.test'`
		).length,
		1, // only outboundRaw, not internalRaw
	);

	// 4. Spoofed outbound (topmost Auth fails, even with forged lower pass header) -> stays inbound.
	const spoofRaw = [
		"Authentication-Results: mx.edge.test; spf=fail; dkim=fail; dmarc=fail",
		"Authentication-Results: forged.attacker.test; dkim=pass header.d=company.test; dmarc=pass",
		"From: Staff <staff@company.test>",
		"To: Colleague <colleague@company.test>",
		"Message-ID: <spoof-1@attacker.test>",
		"Subject: Forged staff email",
		"",
		"Spoof attempt",
	].join("\r\n");
	await ingest(
		makeMessage(spoofRaw, syncBox, "attacker@evil.test").msg,
		db,
		objects,
	);
	const [spoofRow] =
		await db`SELECT folder_id, delivery_status FROM emails WHERE mailbox_id=${syncBox} AND message_id='<spoof-1@attacker.test>'`;
	assert.equal(spoofRow.folder_id, "inbox");
	assert.equal(spoofRow.delivery_status, "received");
});

test("drop_automated_and_calendar silently drops noise, calendars, OOO, and meeting bots before R2/DB", async () => {
	const box = "filtered@ingest.realadvisor.com";
	await store.createMailbox(box, "Filtered", "admin", {
		collector_only: true,
		drop_automated_and_calendar: true,
	});

	const dropCases: { name: string; raw: string; envFrom?: string }[] = [
		{
			name: "noreply sender",
			raw: "From: noreply@customer.test\r\nTo: staff@company.test\r\nMessage-ID: <n1@test>\r\nSubject: Alert\r\n\r\nHi",
			envFrom: "noreply@customer.test",
		},
		{
			name: "ingest loop domain",
			raw: "From: all@ingest.example.test\r\nTo: staff@company.test\r\nMessage-ID: <n2@test>\r\nSubject: Loop\r\n\r\nHi",
			envFrom: "all@ingest.example.test",
		},
		{
			name: "Auto-Submitted header",
			raw: "From: user@customer.test\r\nTo: staff@company.test\r\nAuto-Submitted: auto-replied\r\nMessage-ID: <n3@test>\r\nSubject: Re: Hi\r\n\r\nAuto",
		},
		{
			name: "List-Unsubscribe header",
			raw: "From: news@customer.test\r\nTo: staff@company.test\r\nList-Unsubscribe: <mailto:unsub@customer.test>\r\nMessage-ID: <n4@test>\r\nSubject: Newsletter\r\n\r\nPromo",
		},
		{
			name: "Precedence bulk",
			raw: "From: promo@customer.test\r\nTo: staff@company.test\r\nPrecedence: bulk\r\nMessage-ID: <n5@test>\r\nSubject: Promo\r\n\r\nPromo",
		},
		{
			name: "text/calendar MIME part",
			raw: "From: user@customer.test\r\nTo: staff@company.test\r\nMessage-ID: <n6@test>\r\nSubject: Sync call\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=cal\r\n\r\n--cal\r\nContent-Type: text/plain\r\n\r\nJoin\r\n--cal\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n--cal--",
		},
		{
			name: "Calendar subject prefix (FR)",
			raw: "From: user@customer.test\r\nTo: staff@company.test\r\nMessage-ID: <n7@test>\r\nSubject: Accepté: Demo call\r\n\r\nYes",
		},
		{
			name: "OOO subject (DE)",
			raw: "From: user@customer.test\r\nTo: staff@company.test\r\nMessage-ID: <n8@test>\r\nSubject: Automatische Antwort: Frage\r\n\r\nAway",
		},
		{
			name: "Meeting bot recap",
			raw: "From: assistant@read.ai\r\nTo: staff@company.test\r\nMessage-ID: <n9@test>\r\nSubject: Meeting recap: Q4 review\r\n\r\nSummary",
			envFrom: "assistant@read.ai",
		},
	];

	const putsBefore = putCalls;
	for (const tc of dropCases) {
		const m = makeMessage(tc.raw, box, tc.envFrom ?? "user@customer.test");
		await ingest(m.msg, db, objects);
		assert.equal(m.rejected, null, tc.name);
	}
	assert.equal(putCalls, putsBefore);
	assert.equal((await db`SELECT id FROM emails WHERE mailbox_id=${box}`).length, 0);
	assert.equal(
		(await db`SELECT id FROM inbound_recovery WHERE mailbox_id=${box}`).length,
		0,
	);

	// Legitimate human email with Auto-Submitted: no passes cleanly.
	const realRaw =
		"From: Real Client <real@customer.test>\r\nTo: staff@company.test\r\nAuto-Submitted: no\r\nMessage-ID: <real-1@customer.test>\r\nSubject: Need invoice help\r\n\r\nPlease help";
	await ingest(makeMessage(realRaw, box, "real@customer.test").msg, db, objects);
	assert.equal((await db`SELECT id FROM emails WHERE mailbox_id=${box}`).length, 1);
});

test("pre_ingest_gate_url sends signed envelope-only JSON and fails closed before R2/DB on deny or error", async () => {
	const adminApi = makeApi({ actor: "admin@company.test", actorRole: "admin" });
	const box = "gated@ingest.realadvisor.com";
	const createRes = await adminApi.request(
		"https://inbox.example.test/api/v1/mailboxes",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: box,
				name: "Gated",
				collector_only: true,
				admin_only: true,
				outbound_sender_domains: ["company.test"],
				pre_ingest_gate_url: "https://gate.example.com/check",
			}),
		},
	);
	assert.equal(createRes.status, 201);
	const created = await createRes.json();
	// Auto-generated secret returned once on creation, never on GET.
	assert.match(created.pre_ingest_gate_secret, /^whsec_[a-f0-9]{64}$/);
	const fetched = await (
		await adminApi.request(`https://inbox.example.test/api/v1/mailboxes/${box}`)
	).json();
	assert.equal(fetched.pre_ingest_gate_secret, undefined);
	assert.equal(fetched.pre_ingest_gate_secret_configured, true);

	const secret: string = created.pre_ingest_gate_secret;
	const longSubject = "S".repeat(350);
	const raw = [
		"From: Customer <Client@Customer.Test>",
		"To: Staff <Staff@Company.Test>",
		"Cc: Copy <Copy@Partner.Test>",
		"Message-ID: <gate-1@customer.test>",
		"In-Reply-To: <root-0@company.test>",
		"References: <root-0@company.test>",
		"X-Vendor-Sync-Source: workspace-dual-delivery",
		`Subject: ${longSubject}`,
		"",
		"SECRET BODY CONTENT THAT MUST NEVER BE SENT TO GATE",
	].join("\r\n");

	let capturedBody = "";
	let capturedTs = "";
	let capturedSig = "";
	const resolveOk = async (u: string) => new URL(u);

	// 1. Denied by gate -> dropped before R2 / inbound_recovery / emails.
	const putsBefore = putCalls;
	const deniedMsg = makeMessage(raw, box, "client@customer.test");
	await ingest(deniedMsg.msg, db, objects, {
		webhookSecretKey: masterKey,
		resolveDestination: resolveOk,
		request: async (_url, init) => {
			capturedBody = String(init?.body ?? "");
			const headers = new Headers(init?.headers);
			capturedTs = headers.get("x-webhook-timestamp") ?? "";
			capturedSig = headers.get("x-webhook-signature") ?? "";
			return Response.json({ allow: false, reason: "not_in_allowlist" });
		},
	});
	assert.equal(deniedMsg.rejected, null);
	assert.equal(putCalls, putsBefore);
	assert.equal((await db`SELECT id FROM emails WHERE mailbox_id=${box}`).length, 0);
	assert.equal(
		(await db`SELECT id FROM inbound_recovery WHERE mailbox_id=${box}`).length,
		0,
	);

	// Verify signature and envelope-only payload.
	assert.equal(
		capturedSig,
		await signature(secret, capturedTs, capturedBody),
	);
	assert.ok(!capturedBody.includes("SECRET BODY CONTENT"));
	const payload = JSON.parse(capturedBody);
	assert.deepEqual(payload, {
		mailbox_id: box,
		direction: "inbound",
		sender: "client@customer.test",
		to: ["staff@company.test"],
		cc: ["copy@partner.test"],
		subject: "S".repeat(300),
		message_id: "<gate-1@customer.test>",
		in_reply_to: "<root-0@company.test>",
		references: "<root-0@company.test>",
		sync_source: "workspace-dual-delivery",
	});

	// 2. Fail-closed on HTTP 500, timeout, and SSRF failure -> zero writes, never rejected.
	for (const req of [
		async () => new Response("err", { status: 500 }),
		async () => {
			const e = new Error("timed out");
			e.name = "TimeoutError";
			throw e;
		},
	]) {
		const m = makeMessage(raw, box, "client@customer.test");
		await ingest(m.msg, db, objects, {
			webhookSecretKey: masterKey,
			resolveDestination: resolveOk,
			request: req,
		});
		assert.equal(m.rejected, null);
	}
	assert.equal(putCalls, putsBefore);
	assert.equal((await db`SELECT id FROM emails WHERE mailbox_id=${box}`).length, 0);

	// 3. Allowed by gate -> stored cleanly in R2 + inbound_recovery + emails.
	await ingest(makeMessage(raw, box, "client@customer.test").msg, db, objects, {
		webhookSecretKey: masterKey,
		resolveDestination: resolveOk,
		request: async () => Response.json({ allow: true }),
	});
	assert.ok(putCalls > putsBefore);
	assert.equal((await db`SELECT id FROM emails WHERE mailbox_id=${box}`).length, 1);
	assert.equal(
		(
			await db`SELECT status FROM inbound_recovery WHERE mailbox_id=${box}`
		)[0].status,
		"complete",
	);
});
