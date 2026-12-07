// ARBITER role (ADR 0014): static master/backup across two instances,
// each with its own Redis.
//
// Every tick (arbiter.heartbeat-interval):
//   1. Write this instance's heartbeat to its OWN Redis:
//      SET wis2gc:arbiter:heartbeat {"status","mode","worker"} PX <heartbeat-ttl>.
//      The key expires on that Redis's own clock, so the peer never
//      compares timestamps across hosts.
//   2. Backup only: GET the same key from the MASTER's Redis
//      (arbiter.peer.redis), classify it (decide.ts) and, when a timer
//      runs out, set this instance's process-mode (ADR 0014 step 1) to
//      run (take over) or halt (give back).
//
// The master never reads its peer and never changes its own mode.
// Neither side ever writes to the other's Redis.
//
// One ARBITER per instance is enough. Two on the same instance are
// harmless: they write the same heartbeat and take the same decisions
// from the same observations (no election needed).
import { ARBITER_DEFAULTS, type ArbiterSection, type Config } from '../config/schema.ts';
import type { ProcessMode } from '../config/runtime.ts';
import type { RuntimeConfigStore } from '../admin/runtime-store.ts';
import type { ProcessModeStore } from '../admin/process-mode.ts';
import { abortableSleep } from '../admin/process-mode.ts';
import { createRedisConnection, type RedisConnection } from '../redis/ioredis-store.ts';
import { withTimeout } from '../redis/with-timeout.ts';
import { arbiterHeartbeatKey } from '../wis2/redis-keys.ts';
import { IoredisReplayRequestStore, REPLAY_REQUEST_TTL_MS, takeoverReplayRecord, type ReplayRequestStore } from '../replayer/replay-request.ts';
import { decideBackup, initialBackupState, observePeer, type ArbiterHeartbeat, type BackupState, type PeerObservation } from './decide.ts';

export interface ArbiterOwnStore {
	writeHeartbeat(value: string, ttlMs: number): Promise<void>;
	quit(): Promise<void>;
}

export interface ArbiterPeerStore {
	/** The master's heartbeat JSON, or null when the key is absent. Rejects when the master's Redis can't be read. */
	readHeartbeat(): Promise<string | null>;
	quit(): Promise<void>;
}

export class IoredisArbiterOwnStore implements ArbiterOwnStore {
	constructor(private readonly redis: RedisConnection) {}
	async writeHeartbeat(value: string, ttlMs: number): Promise<void> {
		await this.redis.set(arbiterHeartbeatKey(), value, 'PX', ttlMs);
	}
	async quit(): Promise<void> {
		await this.redis.quit();
	}
}

export class IoredisArbiterPeerStore implements ArbiterPeerStore {
	constructor(private readonly redis: RedisConnection) {}
	async readHeartbeat(): Promise<string | null> {
		return this.redis.get(arbiterHeartbeatKey());
	}
	async quit(): Promise<void> {
		// disconnect, not quit: QUIT waits for a reply the down peer may never send.
		this.redis.disconnect();
	}
}

export interface ArbiterDeps {
	status: 'master' | 'backup';
	worker: string;
	intervalMs: number;
	ttlMs: number;
	failoverAfterMs: number;
	failbackAfterMs: number;
	own: ArbiterOwnStore;
	/** Null on the master. */
	peer: ArbiterPeerStore | null;
	processMode: ProcessModeStore;
	runtime: RuntimeConfigStore;
	log: Pick<typeof console, 'log' | 'warn' | 'error'>;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	/** Bound on each Redis call; defaults to the heartbeat interval. */
	readTimeoutMs?: number;
	/** ADR 0017: arbiter.takeover-replay in ms (backup only); absent = no replay on takeover. */
	takeoverReplayMs?: number;
	/** Own Redis, where the REPLAYER primary picks the request up. Required with takeoverReplayMs. */
	replayRequests?: ReplayRequestStore;
}

/** Mutable per-loop state, exposed for tests. */
export interface ArbiterLoopState {
	backup: BackupState;
	/** Last logged peer observation, so a steady state logs nothing. */
	lastObservation: string | null;
	ownWriteFailing: boolean;
}

export function initialLoopState(): ArbiterLoopState {
	return { backup: initialBackupState(), lastObservation: null, ownWriteFailing: false };
}

function describeObservation(obs: PeerObservation, error?: string): string {
	if (obs.healthy) return 'master healthy (heartbeat present, mode run)';
	switch (obs.reason) {
		case 'missing':
			return 'master heartbeat missing (master ARBITER down, or key expired)';
		case 'unreachable':
			return `master Redis unreachable: ${error ?? 'unknown error'}`;
		case 'halted':
			return 'master heartbeat says mode halt';
		case 'not-master':
			return 'peer heartbeat is not from a master (does arbiter.peer.redis point at the master?)';
		case 'malformed':
			return 'master heartbeat is not valid JSON';
	}
}

async function setMode(deps: ArbiterDeps, mode: ProcessMode, why: string): Promise<boolean> {
	try {
		await withTimeout(deps.processMode.set(mode), deps.readTimeoutMs ?? deps.intervalMs);
	} catch (err) {
		deps.log.error(`ARBITER: could not set process-mode ${mode} (${why}), retrying next tick: ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
	deps.runtime.applyPatch({ 'process-mode': mode });
	deps.log.log(`ARBITER: process-mode -> ${mode} (${why})`);
	return true;
}

/**
 * ADR 0017: after a takeover, hand the REPLAYER primary a replay of the
 * gap through the own Redis. Skipped (warning) when global-replay is
 * unset, since no SUBSCRIBER would receive it.
 */
async function requestTakeoverReplay(deps: ArbiterDeps, unhealthySince: number, now: number): Promise<void> {
	if (deps.takeoverReplayMs === undefined || !deps.replayRequests) return;
	if (deps.runtime.getGlobalReplay() === null) {
		deps.log.warn('ARBITER: takeover replay skipped: global-replay is not set on this instance, so the replay could not be received');
		return;
	}
	const record = takeoverReplayRecord(unhealthySince, deps.ttlMs, deps.takeoverReplayMs, now);
	try {
		await withTimeout(deps.replayRequests.write(record, REPLAY_REQUEST_TTL_MS), deps.readTimeoutMs ?? deps.intervalMs);
	} catch (err) {
		deps.log.error(`ARBITER: takeover replay request could not be written: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}
	deps.log.log(`ARBITER: takeover replay requested: ${record.from}/.. (margin ${Math.round(deps.takeoverReplayMs / 1000)}s), sent by the REPLAYER primary from ${new Date(record['not-before']).toISOString()}`);
}

/**
 * Backup start: a fresh instance (no process-mode key yet) starts halted,
 * so it doesn't download alongside a healthy master for failback-after
 * seconds. An existing key is left alone: a backup restarted while it
 * had taken over keeps running.
 */
export async function seedBackupMode(deps: ArbiterDeps): Promise<void> {
	let stored: ProcessMode | null;
	try {
		stored = await withTimeout(deps.processMode.get(), deps.readTimeoutMs ?? deps.intervalMs);
	} catch (err) {
		deps.log.error(`ARBITER: could not read process-mode at start, not seeding: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}
	if (stored === null) await setMode(deps, 'halt', 'backup start, no process-mode set yet');
}

export async function arbiterTick(deps: ArbiterDeps, state: ArbiterLoopState): Promise<void> {
	const timeoutMs = deps.readTimeoutMs ?? deps.intervalMs;

	const hb: ArbiterHeartbeat = { status: deps.status, mode: deps.runtime.getProcessMode(), worker: deps.worker };
	try {
		await withTimeout(deps.own.writeHeartbeat(JSON.stringify(hb), deps.ttlMs), timeoutMs);
		if (state.ownWriteFailing) deps.log.log('ARBITER: own heartbeat write recovered');
		state.ownWriteFailing = false;
	} catch (err) {
		if (!state.ownWriteFailing) deps.log.error(`ARBITER: own heartbeat write failed: ${err instanceof Error ? err.message : String(err)}`);
		state.ownWriteFailing = true;
	}

	if (deps.status !== 'backup' || !deps.peer) return;

	let obs: PeerObservation;
	let error: string | undefined;
	try {
		obs = observePeer(await withTimeout(deps.peer.readHeartbeat(), timeoutMs));
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
		obs = { healthy: false, reason: 'unreachable' };
	}

	const key = obs.healthy ? 'healthy' : obs.reason;
	if (key !== state.lastObservation) {
		const text = `ARBITER: ${describeObservation(obs, error)}`;
		if (obs.healthy) deps.log.log(text);
		else deps.log.warn(text);
		state.lastObservation = key;
	}

	const now = deps.now();
	const decision = decideBackup(state.backup, obs, deps.runtime.getProcessMode(), now, {
		failoverAfterMs: deps.failoverAfterMs,
		failbackAfterMs: deps.failbackAfterMs,
	});
	state.backup = decision.state;
	if (decision.action === 'run') {
		const secs = Math.round((now - (decision.state.unhealthySince ?? now)) / 1000);
		const since = decision.state.unhealthySince ?? now;
		if (await setMode(deps, 'run', `taking over: ${describeObservation(obs, error)} for ${secs}s`)) await requestTakeoverReplay(deps, since, now);
	} else if (decision.action === 'halt') {
		const secs = Math.round((now - (decision.state.healthySince ?? now)) / 1000);
		await setMode(deps, 'halt', `giving back: master healthy for ${secs}s`);
	}
}

export async function runArbiterLoop(deps: ArbiterDeps, signal: AbortSignal): Promise<void> {
	const state = initialLoopState();
	if (deps.status === 'backup') await seedBackupMode(deps);
	while (!signal.aborted) {
		await arbiterTick(deps, state);
		await deps.sleep(deps.intervalMs);
	}
}

export async function runArbiter(
	config: Config,
	log: typeof console,
	signal: AbortSignal,
	runtime: RuntimeConfigStore,
	processMode: ProcessModeStore,
): Promise<void> {
	const a: ArbiterSection | undefined = config.arbiter;
	if (!a) throw new Error('runArbiter called without an arbiter: config section (validation should have caught this)');
	const peerRedis = a.status === 'backup' ? a.peer?.redis : undefined;
	if (a.status === 'backup' && !peerRedis) throw new Error('arbiter.status is backup but arbiter.peer.redis is missing (validation should have caught this)');

	const peer = peerRedis ? new IoredisArbiterPeerStore(createRedisConnection(peerRedis, { enableOfflineQueue: false })) : null;
	const sec = (k: keyof typeof ARBITER_DEFAULTS): number => (a[k] ?? ARBITER_DEFAULTS[k]) * 1000;
	// ADR 0017: backup only (ignored on a master, validate.ts warns); written to the own Redis.
	const takeoverReplay = a.status === 'backup' ? a['takeover-replay'] : undefined;
	const ownConn = createRedisConnection(config.global.redis);
	const own = new IoredisArbiterOwnStore(ownConn);

	log.log(`ARBITER: starting as ${a.status}${peerRedis ? `, peer ${peerRedis.nodes.join(',')}` : ''}${a.status === 'backup' ? (takeoverReplay !== undefined ? `, takeover replay margin ${takeoverReplay}s` : ', no takeover replay') : ''}`);
	try {
		await runArbiterLoop(
			{
				status: a.status,
				worker: config.global.worker,
				intervalMs: sec('heartbeat-interval'),
				ttlMs: sec('heartbeat-ttl'),
				failoverAfterMs: sec('failover-after'),
				failbackAfterMs: sec('failback-after'),
				own,
				peer,
				processMode,
				runtime,
				log,
				now: Date.now,
				sleep: (ms) => abortableSleep(ms, signal),
				...(takeoverReplay !== undefined ? { takeoverReplayMs: takeoverReplay * 1000, replayRequests: new IoredisReplayRequestStore(ownConn) } : {}),
			},
			signal,
		);
	} finally {
		log.log('ARBITER: shutdown signalled, closing connections');
		await Promise.allSettled([own.quit(), peer?.quit()]);
	}
}
