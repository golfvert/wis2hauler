// Replay request handed from the backup ARBITER to the REPLAYER primary
// of the same instance through the instance's Redis (ADR 0017). The
// ARBITER writes it on takeover; the REPLAYER primary polls the key and,
// once `not-before` has passed, takes it atomically (GETDEL) and sends
// the replay like a POST /replayer.
import type { RedisConnection } from '../redis/ioredis-store.ts';
import { replayRequestKey } from '../wis2/redis-keys.ts';

export interface ReplayRequestRecord {
	from: string;
	/** '..' = open-ended (up to now). */
	to: string;
	/** Epoch ms: not sent before this, so SUBSCRIBERs have subscribed the replay topics. */
	'not-before': number;
	reason: string;
}

/** A request no REPLAYER takes disappears after this. */
export const REPLAY_REQUEST_TTL_MS = 15 * 60 * 1000;
/** Gap between takeover and sending: process-mode poll (~1 s) + subscription gate (~1 s) + margin. */
export const TAKEOVER_REPLAY_DELAY_MS = 5000;
/** How often the REPLAYER primary checks the key. */
export const REPLAY_REQUEST_POLL_MS = 2000;

export interface ReplayRequestStore {
	write(record: ReplayRequestRecord, ttlMs: number): Promise<void>;
	/** Raw JSON or null; does not remove it. */
	peek(): Promise<string | null>;
	/** GETDEL: only one caller gets it. */
	take(): Promise<string | null>;
}

export class IoredisReplayRequestStore implements ReplayRequestStore {
	constructor(private readonly redis: RedisConnection) {}
	async write(record: ReplayRequestRecord, ttlMs: number): Promise<void> {
		await this.redis.set(replayRequestKey(), JSON.stringify(record), 'PX', ttlMs);
	}
	async peek(): Promise<string | null> {
		return this.redis.get(replayRequestKey());
	}
	async take(): Promise<string | null> {
		return this.redis.getdel(replayRequestKey());
	}
}

export function parseReplayRequest(raw: string): ReplayRequestRecord | null {
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof v !== 'object' || v === null) return null;
	const r = v as Record<string, unknown>;
	if (typeof r.from !== 'string' || Number.isNaN(Date.parse(r.from))) return null;
	if (typeof r.to !== 'string' || (r.to !== '..' && Number.isNaN(Date.parse(r.to)))) return null;
	if (typeof r['not-before'] !== 'number') return null;
	return { from: r.from, to: r.to, 'not-before': r['not-before'], reason: typeof r.reason === 'string' ? r.reason : 'unknown' };
}

/**
 * ADR 0017 window: from the first unhealthy observation, minus
 * heartbeat-ttl (the key may have outlived the master by that much),
 * minus the configured margin (master backlog, clocks); up to now.
 */
export function takeoverReplayRecord(unhealthySince: number, heartbeatTtlMs: number, marginMs: number, now: number): ReplayRequestRecord {
	return {
		from: new Date(unhealthySince - heartbeatTtlMs - marginMs).toISOString(),
		to: '..',
		'not-before': now + TAKEOVER_REPLAY_DELAY_MS,
		reason: 'arbiter takeover',
	};
}

export interface ReplayRequestPollDeps {
	store: ReplayRequestStore;
	isPrimary: () => boolean;
	now: () => number;
	log: Pick<typeof console, 'log' | 'error'>;
	/** Sends the replay; resolves to an error message, or null when started. */
	start: (from: string, to: string) => Promise<string | null>;
	/** Set while Redis reads fail, so an outage logs once. */
	failing?: boolean;
}

/** One check: take and send a due request. Only the primary reads the key. */
export async function pollReplayRequestOnce(deps: ReplayRequestPollDeps): Promise<void> {
	if (!deps.isPrimary()) return;
	let raw: string | null;
	try {
		raw = await deps.store.peek();
		if (raw !== null) {
			const peeked = parseReplayRequest(raw);
			if (peeked && peeked['not-before'] > deps.now()) raw = null; // not due yet
			else raw = await deps.store.take();
		}
		if (deps.failing) deps.log.log('REPLAYER: replay-request read recovered');
		deps.failing = false;
	} catch (err) {
		if (!deps.failing) deps.log.error(`REPLAYER: replay-request read failed: ${err instanceof Error ? err.message : String(err)}`);
		deps.failing = true;
		return;
	}
	if (raw === null) return; // nothing due, or another primary took it
	const rec = parseReplayRequest(raw);
	if (!rec) {
		deps.log.error(`REPLAYER: malformed replay request discarded: ${raw.slice(0, 200)}`);
		return;
	}
	deps.log.log(`REPLAYER: replay request taken (${rec.reason}): ${rec.from}/${rec.to}`);
	const error = await deps.start(rec.from, rec.to);
	if (error) deps.log.error(`REPLAYER: replay request (${rec.reason}) not sent: ${error}`);
}

export async function runReplayRequestPoll(deps: ReplayRequestPollDeps, signal: AbortSignal, sleep: (ms: number) => Promise<void>): Promise<void> {
	while (!signal.aborted) {
		await pollReplayRequestOnce(deps);
		await sleep(REPLAY_REQUEST_POLL_MS);
	}
}
