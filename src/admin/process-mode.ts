// Instance-wide process-mode (ADR 0014, step 1).
//
// process-mode used to be per-process, in-memory and storage-only:
// POST /set stored it, nothing read it. It now lives in the instance's
// own Redis (one key, processModeKey()) so that a halt or run reaches
// every replica of the instance, and a restarted replica comes back in
// the instance's current mode instead of always 'run'.
//
// Every replica runs runProcessModeSync(): read the key once at startup
// (before any role starts), then poll it every second and copy it into
// the local RuntimeConfigStore. Roles only ever read the local copy
// (RuntimeConfigStore.getProcessMode()), so a Redis outage leaves each
// replica in its last known mode rather than flapping.
//
// What 'halt' stops (ADR 0014): SUBSCRIBER drops incoming GB1/GB2
// messages at ingest and stops reading its raw stream; DOWNLOADER stops
// taking new work-queue entries. In-flight downloads finish. CLEANER,
// REPORTER, REPLAYER and the heartbeat are not affected.
import type { ProcessMode } from '../config/runtime.ts';
import type { RuntimeConfigStore } from './runtime-store.ts';
import type { RedisConnection } from '../redis/ioredis-store.ts';
import { randomUUID } from 'node:crypto';
import { processModeKey, replayIdKey, globalReplayKey } from '../wis2/redis-keys.ts';
import type { ReplayStateStore, ReplaySyncDeps } from './replay-state.ts';
import { syncReplayStateOnce } from './replay-state.ts';
import { withTimeout } from '../redis/with-timeout.ts';

export interface ProcessModeStore {
	/** The stored mode, or null when the key is absent or holds an unknown value. */
	get(): Promise<ProcessMode | null>;
	set(mode: ProcessMode): Promise<void>;
	quit(): Promise<void>;
}

export const PROCESS_MODE_POLL_MS = 1000;
/** Bound on one read: ioredis queues commands while (re)connecting, so an unreachable Redis would otherwise block startup forever. */
export const PROCESS_MODE_READ_TIMEOUT_MS = 5000;

/** setTimeout sleep that resolves early when `signal` aborts, so shutdown never waits out a poll interval. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done(): void {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		}
		signal.addEventListener('abort', done, { once: true });
	});
}

export function parseProcessMode(raw: unknown): ProcessMode | null {
	return raw === 'run' || raw === 'halt' ? raw : null;
}

/** The one instance-state connection every replica opens: process-mode (ADR 0014) and global replay (ADR 0016). */
export type InstanceStateStore = ProcessModeStore & ReplayStateStore;

export class IoredisProcessModeStore implements InstanceStateStore {
	constructor(private readonly redis: RedisConnection) {}

	async get(): Promise<ProcessMode | null> {
		return parseProcessMode(await this.redis.get(processModeKey()));
	}

	async set(mode: ProcessMode): Promise<void> {
		await this.redis.set(processModeKey(), mode);
	}

	async getGlobalReplay(): Promise<string | null> {
		const v = await this.redis.get(globalReplayKey());
		return v === null || v === '' ? null : v;
	}

	async setGlobalReplay(value: string | null): Promise<void> {
		await this.redis.set(globalReplayKey(), value ?? '');
	}

	async seedGlobalReplay(value: string): Promise<boolean> {
		return (await this.redis.set(globalReplayKey(), value, 'NX')) === 'OK';
	}

	async getReplayId(): Promise<string | null> {
		return this.redis.get(replayIdKey());
	}

	async ensureReplayId(): Promise<string> {
		await this.redis.set(replayIdKey(), randomUUID(), 'NX');
		const id = await this.redis.get(replayIdKey());
		if (id === null) throw new Error(`${replayIdKey()} vanished right after SET NX`);
		return id;
	}

	async quit(): Promise<void> {
		await this.redis.quit();
	}
}

export interface ProcessModeSyncDeps {
	store: ProcessModeStore;
	runtime: RuntimeConfigStore;
	log: Pick<typeof console, 'log' | 'error'>;
	sleep: (ms: number) => Promise<void>;
	pollMs?: number;
	readTimeoutMs?: number;
	/** Set while reads are failing, so an outage logs once (start) and once (recovered), not every poll. */
	failing?: boolean;
	/** ADR 0016: global-replay / replay-id, synced by the same loop. */
	replay?: ReplaySyncDeps;
}


/**
 * One read of the instance key into the local store. Absent key means
 * 'run'. Logs only on a change, so a steady state is silent. Returns
 * false when Redis could not be read (local mode left unchanged).
 */
export async function syncProcessModeOnce(deps: ProcessModeSyncDeps): Promise<boolean> {
	let stored: ProcessMode | null;
	try {
		stored = await withTimeout(deps.store.get(), deps.readTimeoutMs ?? PROCESS_MODE_READ_TIMEOUT_MS);
	} catch (err) {
		if (!deps.failing) deps.log.error(`process-mode: read failed, keeping '${deps.runtime.getProcessMode()}': ${err instanceof Error ? err.message : String(err)}`);
		deps.failing = true;
		return false;
	}
	if (deps.failing) deps.log.log('process-mode: Redis read recovered');
	deps.failing = false;
	const mode = stored ?? 'run';
	const change = deps.runtime.applyPatch({ 'process-mode': mode })['process-mode']!;
	if (change.changed) deps.log.log(`process-mode: now '${mode}' (instance-wide, from Redis)`);
	return true;
}

export async function runProcessModeSync(deps: ProcessModeSyncDeps, signal: AbortSignal): Promise<void> {
	const pollMs = deps.pollMs ?? PROCESS_MODE_POLL_MS;
	while (!signal.aborted) {
		await deps.sleep(pollMs);
		if (signal.aborted) return;
		await syncProcessModeOnce(deps);
		if (deps.replay) await syncReplayStateOnce(deps.replay);
	}
}
