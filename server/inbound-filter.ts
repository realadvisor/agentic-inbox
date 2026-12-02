import type { Address, Email } from "postal-mime";
import {
	decryptSecret,
	signature,
	validateDestination,
} from "./webhooks/security";

export type IngestDirection = "inbound" | "outbound";

export interface DirectionDecision {
	direction: IngestDirection;
	dropInternal: boolean;
}

export function extractAddresses(list: Address[] = []): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of list) {
		const raw = item.address
			? [item.address]
			: (item.group?.map((x) => x.address) ?? []);
		for (const value of raw) {
			const normalized = value.trim().toLowerCase();
			if (normalized && !seen.has(normalized)) {
				seen.add(normalized);
				out.push(normalized);
			}
		}
	}
	return out;
}

export function emailDomain(address: string): string | null {
	const clean = address.trim().replace(/^<|>$/g, "").toLowerCase();
	const at = clean.lastIndexOf("@");
	if (at <= 0 || at === clean.length - 1) return null;
	return clean.slice(at + 1);
}

function headerValues(
	headers: { key: string; value: string }[],
	name: string,
): string[] {
	const target = name.toLowerCase();
	return headers
		.filter((h) => h.key.toLowerCase() === target)
		.map((h) => h.value);
}

function stripComments(value: string): string {
	return value.replace(/\([^)]*\)/g, " ");
}

function domainMatches(candidate: string | null, expected: string): boolean {
	if (!candidate) return false;
	const clean = candidate.toLowerCase().replace(/^\.+|\.+$/g, "");
	return clean === expected || expected.endsWith("." + clean);
}

function authHeaderPassesForDomain(
	headerValue: string,
	fromDomain: string,
	envelopeDomain: string | null,
): boolean {
	const cleaned = stripComments(headerValue);
	// RFC 8601 Authentication-Results sections are semicolon-delimited.
	const parts = cleaned.split(";").slice(1);
	for (const rawPart of parts) {
		const part = rawPart.trim();
		if (!part) continue;
		if (/\bdmarc\s*=\s*pass\b/i.test(part)) {
			const headerFrom = /\bheader\.from\s*=\s*([a-z0-9.-]+)/i.exec(part)?.[1];
			if (!headerFrom || domainMatches(headerFrom, fromDomain)) return true;
		}
		if (/\bdkim\s*=\s*pass\b/i.test(part)) {
			const headerD = /\bheader\.d\s*=\s*@?([a-z0-9.-]+)/i.exec(part)?.[1];
			const headerI = /\bheader\.i\s*=\s*[^\s;@]*@([a-z0-9.-]+)/i.exec(
				part,
			)?.[1];
			if (headerD || headerI) {
				if (
					domainMatches(headerD ?? null, fromDomain) ||
					domainMatches(headerI ?? null, fromDomain)
				)
					return true;
			} else if (envelopeDomain === fromDomain) {
				return true;
			}
		}
		if (/\bspf\s*=\s*pass\b/i.test(part)) {
			const mailfrom =
				/\bsmtp\.mailfrom\s*=\s*[^\s;@]*@([a-z0-9.-]+)/i.exec(part)?.[1] ??
				/\bsmtp\.mailfrom\s*=\s*([a-z0-9.-]+)/i.exec(part)?.[1] ??
				null;
			if (mailfrom) {
				if (domainMatches(mailfrom, fromDomain)) return true;
			} else if (envelopeDomain === fromDomain) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Only trust the topmost Authentication-Results header (added by the receiving MTA)
 * so external senders cannot spoof outbound direction with forged lower headers.
 */
export function isAuthenticatedOutboundSender(
	parsed: Pick<Email, "headers">,
	envelopeFrom: string,
	fromDomain: string,
): boolean {
	const envelopeDomain = emailDomain(envelopeFrom);
	const topAuth = headerValues(parsed.headers, "authentication-results")[0];
	if (!topAuth) return false;
	if (authHeaderPassesForDomain(topAuth, fromDomain, envelopeDomain))
		return true;
	if (/\barc\s*=\s*pass\b/i.test(stripComments(topAuth))) {
		const topArc = headerValues(
			parsed.headers,
			"arc-authentication-results",
		)[0];
		if (topArc && authHeaderPassesForDomain(topArc, fromDomain, envelopeDomain))
			return true;
	}
	return false;
}

export function detectDirection(
	parsed: Pick<Email, "from" | "to" | "cc" | "headers">,
	envelopeFrom: string,
	outboundSenderDomains: string[],
): DirectionDecision {
	if (!outboundSenderDomains.length)
		return { direction: "inbound", dropInternal: false };
	const domains = new Set(
		outboundSenderDomains.map((d) => d.trim().toLowerCase()).filter(Boolean),
	);
	const fromAddr = (parsed.from?.address ?? "").trim().toLowerCase();
	const fromDomain = emailDomain(fromAddr);
	if (!fromDomain || !domains.has(fromDomain))
		return { direction: "inbound", dropInternal: false };
	if (!isAuthenticatedOutboundSender(parsed, envelopeFrom, fromDomain))
		return { direction: "inbound", dropInternal: false };
	const recipients = [
		...extractAddresses(parsed.to),
		...extractAddresses(parsed.cc),
	];
	const dropInternal =
		recipients.length > 0 &&
		recipients.every((addr) => {
			const domain = emailDomain(addr);
			return domain !== null && domains.has(domain);
		});
	return { direction: "outbound", dropInternal };
}

const AUTOMATED_LOCAL_PART =
	/^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|calendar[-_.]?notification)(?:[+._-].*)?$/i;

const CALENDAR_SUBJECT_PREFIX =
	/^(?:accepted|declined|tentative|invitation|updated invitation|cancell?ed event|accepté|refusé|invitación|aceptado|rechazado|angenommen|zugesagt|abgesagt|accettato|rifiutato)\s*:/i;

const OOO_SUBJECT_PHRASES = [
	"out of office",
	"automatic reply",
	"réponse automatique",
	"absence du bureau",
	"automatische antwort",
	"respuesta automática",
	"risposta automatica",
];

const MEETING_BOT_DOMAINS =
	/(?:^|\.)(?:read\.ai|fathom\.video|fathom\.ai|fireflies\.ai|tldv\.io)$/i;

const MEETING_BOT_SUBJECT =
	/(?:meeting recap|read\.ai|fireflies|tldv|\bfathom\b)/i;

function isAutomatedAddress(address: string, mailbox: string): boolean {
	const clean = address.trim().replace(/^<|>$/g, "").toLowerCase();
	if (!clean) return false;
	if (clean === mailbox) return true;
	const at = clean.lastIndexOf("@");
	if (at <= 0 || at === clean.length - 1) return false;
	const local = clean.slice(0, at);
	const domain = clean.slice(at + 1);
	if (/(?:^|\.)ingest\./i.test(domain)) return true;
	return AUTOMATED_LOCAL_PART.test(local);
}

export function noiseDropReason(
	parsed: Pick<Email, "from" | "subject" | "headers" | "attachments">,
	envelopeFrom: string,
	mailbox: string,
): string | null {
	const cleanEnvelope = envelopeFrom.trim().replace(/^<|>$/g, "").toLowerCase();
	const fromAddr = (parsed.from?.address ?? "").trim().toLowerCase();
	if (
		!cleanEnvelope ||
		isAutomatedAddress(cleanEnvelope, mailbox) ||
		isAutomatedAddress(fromAddr, mailbox)
	)
		return "automated_sender";

	for (const value of headerValues(parsed.headers, "auto-submitted")) {
		const normalized = value.trim().toLowerCase();
		if (normalized && normalized !== "no") return "bulk_header";
	}
	for (const value of headerValues(parsed.headers, "x-autoreply")) {
		const normalized = value.trim().toLowerCase();
		if (normalized === "yes" || normalized === "true") return "bulk_header";
	}
	if (headerValues(parsed.headers, "x-autorespond").length)
		return "bulk_header";
	for (const value of headerValues(parsed.headers, "precedence")) {
		if (/^(?:bulk|junk|auto[-_]?reply)$/i.test(value.trim()))
			return "bulk_header";
	}
	if (headerValues(parsed.headers, "list-unsubscribe").length)
		return "bulk_header";

	for (const value of headerValues(parsed.headers, "content-type")) {
		const media = value.split(";")[0]?.trim().toLowerCase();
		if (media === "text/calendar" || media === "application/ics")
			return "calendar";
	}
	for (const attachment of parsed.attachments) {
		const media = attachment.mimeType?.split(";")[0]?.trim().toLowerCase();
		if (media === "text/calendar" || media === "application/ics")
			return "calendar";
	}

	const subject = (parsed.subject ?? "").trim();
	if (CALENDAR_SUBJECT_PREFIX.test(subject)) return "calendar";

	const lowerSubject = subject.toLowerCase();
	if (OOO_SUBJECT_PHRASES.some((phrase) => lowerSubject.includes(phrase)))
		return "auto_reply";

	const fromDomain = emailDomain(fromAddr) ?? emailDomain(cleanEnvelope);
	if (
		(fromDomain && MEETING_BOT_DOMAINS.test(fromDomain)) ||
		MEETING_BOT_SUBJECT.test(subject)
	)
		return "meeting_bot";

	return null;
}

export function extractSyncSource(
	headers: { key: string; value: string }[],
): string | null {
	const direct = headerValues(headers, "x-sync-source")[0]?.trim();
	if (direct) return direct.slice(0, 200);
	const vendor = headers.find((h) =>
		/^x-[a-z0-9-]+-sync-source$/i.test(h.key),
	)?.value;
	const trimmed = vendor?.trim();
	return trimmed ? trimmed.slice(0, 200) : null;
}

export interface PreIngestGateResult {
	allow: boolean;
	reason: string;
}

export async function checkPreIngestGate(params: {
	mailbox: string;
	direction: IngestDirection;
	parsed: Pick<
		Email,
		| "from"
		| "to"
		| "cc"
		| "subject"
		| "messageId"
		| "inReplyTo"
		| "references"
		| "headers"
	>;
	envelopeFrom: string;
	gateUrl: string;
	encryptedSecret: string | null;
	webhookSecretKey?: string;
	request?: typeof fetch;
	resolveDestination?: typeof validateDestination;
}): Promise<PreIngestGateResult> {
	const {
		mailbox,
		direction,
		parsed,
		envelopeFrom,
		gateUrl,
		encryptedSecret,
		webhookSecretKey,
		request = fetch,
		resolveDestination = validateDestination,
	} = params;
	if (!encryptedSecret || !webhookSecretKey)
		return { allow: false, reason: "gate_misconfigured" };
	try {
		await resolveDestination(gateUrl);
		const secret = await decryptSecret(encryptedSecret, webhookSecretKey);
		const body = JSON.stringify({
			mailbox_id: mailbox,
			direction,
			sender: (parsed.from?.address || envelopeFrom).trim().toLowerCase(),
			to: extractAddresses(parsed.to),
			cc: extractAddresses(parsed.cc),
			subject: (parsed.subject ?? "").trim().slice(0, 300),
			message_id: parsed.messageId ?? null,
			in_reply_to: parsed.inReplyTo ?? null,
			references: parsed.references ?? null,
			sync_source: extractSyncSource(parsed.headers),
		});
		const timestamp = String(Math.floor(Date.now() / 1000));
		const signed = await signature(secret, timestamp, body);
		const response = await request(gateUrl, {
			method: "POST",
			redirect: "manual",
			headers: {
				"Content-Type": "application/json",
				"X-Webhook-Timestamp": timestamp,
				"X-Webhook-Signature": signed,
			},
			body,
			signal: AbortSignal.timeout(2500),
		});
		if (response.status !== 200) {
			await response.body?.cancel().catch(() => {});
			return { allow: false, reason: `gate_http_${response.status}` };
		}
		let raw = "";
		const reader = response.body?.getReader();
		if (reader) {
			let size = 0;
			try {
				while (size < 4096) {
					const part = await reader.read();
					if (part.done) break;
					const bytes = part.value.slice(0, 4096 - size);
					size += bytes.length;
					raw += new TextDecoder().decode(bytes);
				}
			} finally {
				await reader.cancel();
			}
		} else {
			raw = (await response.text()).slice(0, 4096);
		}
		const data = JSON.parse(raw) as { allow?: unknown; reason?: unknown };
		if (data?.allow === true) return { allow: true, reason: "allowed" };
		const reason =
			typeof data?.reason === "string" && data.reason.trim()
				? data.reason.trim().replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 64)
				: "gate_denied";
		return { allow: false, reason };
	} catch (error) {
		const timeout =
			error instanceof Error &&
			["TimeoutError", "AbortError"].includes(error.name);
		return {
			allow: false,
			reason: timeout ? "gate_timeout" : "gate_error",
		};
	}
}
