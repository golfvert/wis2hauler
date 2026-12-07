// The backup ARBITER's decision (ADR 0014), kept pure so it can be
// tested without Redis or clocks.
//
// The master is "healthy" when its heartbeat key exists in the master's
// Redis, says status=master and mode=run. Anything else (key missing,
// Redis unreachable, master halted, or a key written by a backup because
// peer.redis points at the wrong instance) is "unhealthy".
//
//   - unhealthy continuously for failover-after while the backup is
//     halted  -> run (take over);
//   - healthy continuously for failback-after while the backup runs
//     -> halt (give back).
//
// "Continuously": a single observation of the other kind resets the
// timer, so a flapping link does not cause flapping modes. The master
// never consults this: it always keeps its own mode, so a split brain
// ends with both instances running, never both halted.
import type { ProcessMode } from '../config/runtime.ts';

export type PeerObservation =
	| { healthy: true }
	| { healthy: false; reason: 'missing' | 'unreachable' | 'halted' | 'not-master' | 'malformed' };

export interface BackupState {
	/** When the current run of unhealthy observations started, or null. */
	unhealthySince: number | null;
	/** When the current run of healthy observations started, or null. */
	healthySince: number | null;
}

export interface BackupTimers {
	failoverAfterMs: number;
	failbackAfterMs: number;
}

export interface BackupDecision {
	state: BackupState;
	/** The mode to set on the backup instance, or null to leave it. */
	action: ProcessMode | null;
}

export function initialBackupState(): BackupState {
	return { unhealthySince: null, healthySince: null };
}

export function decideBackup(state: BackupState, obs: PeerObservation, localMode: ProcessMode, now: number, timers: BackupTimers): BackupDecision {
	if (obs.healthy) {
		const healthySince = state.healthySince ?? now;
		const next = { unhealthySince: null, healthySince };
		const giveBack = localMode === 'run' && now - healthySince >= timers.failbackAfterMs;
		return { state: next, action: giveBack ? 'halt' : null };
	}
	const unhealthySince = state.unhealthySince ?? now;
	const next = { unhealthySince, healthySince: null };
	const takeOver = localMode === 'halt' && now - unhealthySince >= timers.failoverAfterMs;
	return { state: next, action: takeOver ? 'run' : null };
}

export interface ArbiterHeartbeat {
	status: 'master' | 'backup';
	mode: ProcessMode;
	worker: string;
}

/** Classifies what the backup read from the master's Redis. `raw` null = key absent. */
export function observePeer(raw: string | null): PeerObservation {
	if (raw === null) return { healthy: false, reason: 'missing' };
	let hb: Partial<ArbiterHeartbeat>;
	try {
		hb = JSON.parse(raw) as Partial<ArbiterHeartbeat>;
	} catch {
		return { healthy: false, reason: 'malformed' };
	}
	if (hb === null || typeof hb !== 'object') return { healthy: false, reason: 'malformed' };
	if (hb.status !== 'master') return { healthy: false, reason: 'not-master' };
	if (hb.mode !== 'run') return { healthy: false, reason: 'halted' };
	return { healthy: true };
}
