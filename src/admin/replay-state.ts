// Instance-wide global-replay state (ADR 0016): the replay-id sent as
// `subscriber-id` and used in the replay topic, and the `global-replay`
// centre-id. Both live in the instance's Redis; every replica copies
// them into its RuntimeConfigStore on the one-second process-mode poll
// (./process-mode.ts), so SUBSCRIBER's subscription gate, the heartbeat
// and GET /get see the instance value.
import type { RuntimeConfigStore } from './runtime-store.ts';
import { withTimeout } from '../redis/with-timeout.ts';

export interface ReplayStateStore {
	/** null when absent or cleared (stored as ''). */
	getGlobalReplay(): Promise<string | null>;
	/** null clears it (stored as '' so a YAML seed does not bring it back). */
	setGlobalReplay(value: string | null): Promise<void>;
	/** SET NX: true when this call created the key. */
	seedGlobalReplay(value: string): Promise<boolean>;
	getReplayId(): Promise<string | null>;
	/** SET NX a random UUIDv4, then GET: every concurrent first caller ends up with the winner's value. */
	ensureReplayId(): Promise<string>;
}

export const REPLAY_STATE_TIMEOUT_MS = 5000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Global Replay service rejects any subscriber-id that is not a UUID (wmo-im/wis2-grep). */
export function isReplayId(value: unknown): value is string {
	return typeof value === 'string' && UUID_RE.test(value);
}

/** One MQTT topic level: non-empty, no '/', '+', '#' or whitespace. Used for global-replay. */
export function isTopicLevel(value: unknown): value is string {
	return typeof value === 'string' && /^[^/+#\s]+$/.test(value);
}

/**
 * The replay subscriptions for a SUBSCRIBER: one per `subscribe` pattern
 * P, `replay/a/wis2/<global-replay>/<replay-id>/P` -- not one `/#`, so
 * several queues on one Redis each receive only replays of their own
 * topics. Empty when global-replay is unset or the replay-id is unknown
 * or not a UUID.
 */
export function replayPatterns(subscribe: readonly string[], globalReplay: string | null, replayId: string | null): string[] {
	if (!isTopicLevel(globalReplay) || !isReplayId(replayId)) return [];
	return subscribe.map((p) => `replay/a/wis2/${globalReplay}/${replayId}/${p.trim()}`);
}

export interface ReplaySyncDeps {
	store: ReplayStateStore;
	runtime: RuntimeConfigStore;
	log: Pick<typeof console, 'log' | 'error'>;
	/** Create the replay-id when absent (replicas carrying SUBSCRIBER or REPLAYER). */
	ensureId: boolean;
	/** YAML subscriber.mqtt.global-replay still to SET NX (cleared once done; retried while Redis fails). */
	pendingSeed?: string;
	readTimeoutMs?: number;
	failing?: boolean;
	/** Last replay-id logged as invalid, so a bad value logs once. */
	invalidIdLogged?: string;
}

function msg(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * One sync: seed global-replay from YAML if still pending (only when the
 * key is absent: the runtime value wins), then copy global-replay and
 * replay-id into the runtime store. Logs changes only. Returns false when
 * Redis could not be read (local values left unchanged).
 */
export async function syncReplayStateOnce(deps: ReplaySyncDeps): Promise<boolean> {
	const t = deps.readTimeoutMs ?? REPLAY_STATE_TIMEOUT_MS;
	let globalReplay: string | null;
	let replayId: string | null;
	try {
		if (deps.pendingSeed !== undefined) {
			const created = await withTimeout(deps.store.seedGlobalReplay(deps.pendingSeed), t);
			if (created) deps.log.log(`global-replay: seeded '${deps.pendingSeed}' from the YAML (instance-wide)`);
			deps.pendingSeed = undefined;
		}
		[globalReplay, replayId] = await Promise.all([withTimeout(deps.store.getGlobalReplay(), t), withTimeout(deps.store.getReplayId(), t)]);
		if (replayId === null && deps.ensureId) {
			replayId = await withTimeout(deps.store.ensureReplayId(), t);
		}
	} catch (err) {
		if (!deps.failing) deps.log.error(`global-replay/replay-id: read failed, keeping the current values: ${msg(err)}`);
		deps.failing = true;
		return false;
	}
	if (deps.failing) deps.log.log('global-replay/replay-id: Redis read recovered');
	deps.failing = false;

	if (globalReplay !== null && !isTopicLevel(globalReplay)) {
		deps.log.error(`global-replay: '${globalReplay}' in Redis is not one topic level, ignored (no replay subscription)`);
		globalReplay = null;
	}
	if (deps.runtime.setGlobalReplay(globalReplay).changed) {
		deps.log.log(globalReplay === null ? 'global-replay: now unset (instance-wide, from Redis)' : `global-replay: now '${globalReplay}' (instance-wide, from Redis)`);
	}
	if (replayId !== null && !isReplayId(replayId)) {
		if (deps.invalidIdLogged !== replayId) deps.log.error(`replay-id: '${replayId}' in Redis is not a UUID, ignored (no replay subscription, no replay request); delete the key to get a new one`);
		deps.invalidIdLogged = replayId;
	} else {
		deps.invalidIdLogged = undefined;
	}
	if (deps.runtime.setReplayId(replayId).changed && replayId !== null) {
		deps.log.log(`replay-id: now ${replayId} (instance-wide, from Redis)`);
	}
	return true;
}
