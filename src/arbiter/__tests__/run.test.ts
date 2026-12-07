import { describe, expect, test } from 'bun:test';
import { arbiterTick, initialLoopState, runArbiterLoop, seedBackupMode, type ArbiterDeps } from '../run.ts';
import { RuntimeConfigStore } from '../../admin/runtime-store.ts';
import type { ProcessMode } from '../../config/runtime.ts';
import type { Config } from '../../config/schema.ts';

const config: Config = {
	global: { roles: 'ARBITER', worker: 'arb-b', redis: { mode: 'single', nodes: ['localhost:6379'] }, log: { level: 'info' } },
};

function setup(status: 'master' | 'backup', opts: { stored?: ProcessMode | null; peer?: string | null | Error } = {}) {
	const lines = { log: [] as string[], warn: [] as string[], error: [] as string[] };
	const runtime = new RuntimeConfigStore(config);
	const written: { value: string; ttlMs: number }[] = [];
	const pm = {
		value: opts.stored === undefined ? null : opts.stored,
		sets: [] as ProcessMode[],
		fail: false,
		get: async () => pm.value,
		set: async (m: ProcessMode) => {
			if (pm.fail) throw new Error('READONLY');
			pm.sets.push(m);
			pm.value = m;
		},
		quit: async () => {},
	};
	if (pm.value) runtime.applyPatch({ 'process-mode': pm.value });
	const peerState = { value: opts.peer === undefined ? null : opts.peer };
	let clock = 0;
	const deps: ArbiterDeps = {
		status,
		worker: 'arb-b',
		intervalMs: 2000,
		ttlMs: 10_000,
		failoverAfterMs: 30_000,
		failbackAfterMs: 60_000,
		own: { writeHeartbeat: async (value, ttlMs) => void written.push({ value, ttlMs }), quit: async () => {} },
		peer:
			status === 'backup'
				? {
						readHeartbeat: async () => {
							if (peerState.value instanceof Error) throw peerState.value;
							return peerState.value;
						},
						quit: async () => {},
					}
				: null,
		processMode: pm,
		runtime,
		log: { log: (m: string) => lines.log.push(m), warn: (m: string) => lines.warn.push(m), error: (m: string) => lines.error.push(m) },
		now: () => clock,
		sleep: async () => {},
	};
	return { deps, lines, runtime, written, pm, peerState, advance: (ms: number) => (clock += ms) };
}

const MASTER_RUN = JSON.stringify({ status: 'master', mode: 'run', worker: 'arb-a' });

describe('arbiterTick: own heartbeat', () => {
	test('master writes status/mode/worker with the ttl, and never reads a peer', async () => {
		const { deps, written, pm } = setup('master');
		await arbiterTick(deps, initialLoopState());
		expect(written).toEqual([{ value: JSON.stringify({ status: 'master', mode: 'run', worker: 'arb-b' }), ttlMs: 10_000 }]);
		expect(pm.sets).toEqual([]);
	});

	test('heartbeat reflects the current mode', async () => {
		const { deps, written, runtime } = setup('master');
		runtime.applyPatch({ 'process-mode': 'halt' });
		await arbiterTick(deps, initialLoopState());
		expect(JSON.parse(written[0]!.value).mode).toBe('halt');
	});

	test('write failure logged once per outage, recovery logged', async () => {
		const { deps, lines } = setup('master');
		let fail = true;
		deps.own.writeHeartbeat = async () => {
			if (fail) throw new Error('ECONNREFUSED');
		};
		const state = initialLoopState();
		await arbiterTick(deps, state);
		await arbiterTick(deps, state);
		expect(lines.error).toEqual(['ARBITER: own heartbeat write failed: ECONNREFUSED']);
		fail = false;
		await arbiterTick(deps, state);
		expect(lines.log).toContain('ARBITER: own heartbeat write recovered');
	});
});

describe('arbiterTick: backup failover and failback', () => {
	test('master missing for failover-after -> backup runs; healthy for failback-after -> halts', async () => {
		const { deps, pm, runtime, peerState, advance, lines } = setup('backup', { stored: 'halt', peer: null });
		const state = initialLoopState();

		await arbiterTick(deps, state); // t=0, missing
		expect(lines.warn).toEqual(['ARBITER: master heartbeat missing (master ARBITER down, or key expired)']);
		advance(28_000);
		await arbiterTick(deps, state);
		expect(pm.sets).toEqual([]);
		advance(2_000);
		await arbiterTick(deps, state); // t=30s
		expect(pm.sets).toEqual(['run']);
		expect(runtime.getProcessMode()).toBe('run');
		expect(lines.log.at(-1)).toBe('ARBITER: process-mode -> run (taking over: master heartbeat missing (master ARBITER down, or key expired) for 30s)');

		peerState.value = MASTER_RUN;
		advance(2_000);
		await arbiterTick(deps, state);
		expect(lines.log).toContain('ARBITER: master healthy (heartbeat present, mode run)');
		advance(59_000);
		await arbiterTick(deps, state);
		expect(pm.sets).toEqual(['run']);
		advance(1_000);
		await arbiterTick(deps, state);
		expect(pm.sets).toEqual(['run', 'halt']);
		expect(runtime.getProcessMode()).toBe('halt');
	});

	test('master Redis unreachable counts as unhealthy', async () => {
		const { deps, pm, advance, lines } = setup('backup', { stored: 'halt', peer: new Error('connect ECONNREFUSED') });
		const state = initialLoopState();
		await arbiterTick(deps, state);
		advance(30_000);
		await arbiterTick(deps, state);
		expect(pm.sets).toEqual(['run']);
		expect(lines.warn[0]).toBe('ARBITER: master Redis unreachable: connect ECONNREFUSED');
	});

	test('a peer read that never answers times out (unreachable)', async () => {
		const { deps, lines } = setup('backup', { stored: 'halt' });
		deps.peer!.readHeartbeat = () => new Promise(() => {});
		deps.readTimeoutMs = 10;
		await arbiterTick(deps, initialLoopState());
		expect(lines.warn[0]).toBe('ARBITER: master Redis unreachable: timed out after 10ms');
	});

	test('a heartbeat from a backup (wrong peer.redis) is never healthy', async () => {
		const { deps, pm, advance, lines } = setup('backup', { stored: 'halt', peer: JSON.stringify({ status: 'backup', mode: 'run', worker: 'x' }) });
		const state = initialLoopState();
		await arbiterTick(deps, state);
		advance(30_000);
		await arbiterTick(deps, state);
		expect(pm.sets).toEqual(['run']);
		expect(lines.warn[0]).toContain('not from a master');
	});

	test('process-mode write failure: logged, retried next tick', async () => {
		const { deps, pm, runtime, advance, lines } = setup('backup', { stored: 'halt', peer: null });
		const state = initialLoopState();
		await arbiterTick(deps, state);
		advance(30_000);
		pm.fail = true;
		await arbiterTick(deps, state);
		expect(runtime.getProcessMode()).toBe('halt');
		expect(lines.error[0]).toContain('could not set process-mode run');
		pm.fail = false;
		advance(2_000);
		await arbiterTick(deps, state);
		expect(pm.sets).toEqual(['run']);
	});

	test('steady state logs nothing new', async () => {
		const { deps, lines, peerState } = setup('backup', { stored: 'halt', peer: MASTER_RUN });
		const state = initialLoopState();
		await arbiterTick(deps, state);
		await arbiterTick(deps, state);
		await arbiterTick(deps, state);
		expect(lines.log).toEqual(['ARBITER: master healthy (heartbeat present, mode run)']);
		expect(peerState.value).toBe(MASTER_RUN);
	});
});

describe('seedBackupMode', () => {
	test('fresh instance (no process-mode key) starts halted', async () => {
		const { deps, pm, runtime } = setup('backup', { stored: null });
		await seedBackupMode(deps);
		expect(pm.sets).toEqual(['halt']);
		expect(runtime.getProcessMode()).toBe('halt');
	});

	test('existing key is kept (restart while taken over keeps running)', async () => {
		const { deps, pm } = setup('backup', { stored: 'run' });
		await seedBackupMode(deps);
		expect(pm.sets).toEqual([]);
	});
});

describe('runArbiterLoop', () => {
	test('seeds the backup, ticks until aborted', async () => {
		const { deps, pm, written } = setup('backup', { stored: null, peer: MASTER_RUN });
		const ac = new AbortController();
		let ticks = 0;
		deps.sleep = async () => {
			if (++ticks >= 3) ac.abort();
		};
		await runArbiterLoop(deps, ac.signal);
		expect(pm.sets).toEqual(['halt']);
		expect(written).toHaveLength(3);
	});

	test('master never seeds or changes its mode', async () => {
		const { deps, pm } = setup('master', { stored: null });
		const ac = new AbortController();
		deps.sleep = async () => ac.abort();
		await runArbiterLoop(deps, ac.signal);
		expect(pm.sets).toEqual([]);
	});
});

describe('takeover replay (ADR 0017)', () => {
	function withReplay(opts: { gr?: string | null } = {}) {
		const t = setup('backup', { stored: 'halt', peer: null });
		const written: { record: unknown; ttlMs: number }[] = [];
		t.deps.takeoverReplayMs = 120_000;
		t.deps.replayRequests = { write: async (record, ttlMs) => void written.push({ record, ttlMs }), peek: async () => null, take: async () => null };
		if (opts.gr !== null) t.runtime.setGlobalReplay(opts.gr ?? 'gr-x');
		return { ...t, written };
	}

	test('on takeover, writes the gap window to the own Redis', async () => {
		const { deps, written, advance, lines } = withReplay();
		const state = initialLoopState();
		advance(1_000_000);
		await arbiterTick(deps, state); // first unhealthy at t=1000 s
		advance(30_000);
		await arbiterTick(deps, state); // takeover at t=1030 s
		expect(written).toEqual([
			{ record: { from: new Date(1_000_000 - 10_000 - 120_000).toISOString(), to: '..', 'not-before': 1_030_000 + 5_000, reason: 'arbiter takeover' }, ttlMs: 900_000 },
		]);
		expect(lines.log.at(-1)).toStartWith('ARBITER: takeover replay requested: ');
	});

	test('skipped with a warning when global-replay is unset', async () => {
		const { deps, written, advance, lines } = withReplay({ gr: null });
		const state = initialLoopState();
		await arbiterTick(deps, state);
		advance(30_000);
		await arbiterTick(deps, state);
		expect(written).toEqual([]);
		expect(lines.warn).toContain('ARBITER: takeover replay skipped: global-replay is not set on this instance, so the replay could not be received');
	});

	test('no takeover-replay: nothing written', async () => {
		const { deps, written, advance } = withReplay();
		delete deps.takeoverReplayMs;
		const state = initialLoopState();
		await arbiterTick(deps, state);
		advance(30_000);
		await arbiterTick(deps, state);
		expect(written).toEqual([]);
	});

	test('process-mode write fails: no request until the takeover succeeds, window from the first unhealthy observation', async () => {
		const { deps, written, pm, advance } = withReplay();
		const state = initialLoopState();
		await arbiterTick(deps, state); // t=0
		advance(30_000);
		pm.fail = true;
		await arbiterTick(deps, state);
		expect(written).toEqual([]);
		pm.fail = false;
		advance(2_000);
		await arbiterTick(deps, state);
		expect(written).toHaveLength(1);
		expect((written[0]!.record as { from: string }).from).toBe(new Date(-130_000).toISOString());
	});

	test('failback writes nothing', async () => {
		const { deps, written, advance, peerState } = withReplay();
		deps.runtime.applyPatch({ 'process-mode': 'run' });
		peerState.value = MASTER_RUN;
		const state = initialLoopState();
		await arbiterTick(deps, state);
		advance(60_000);
		await arbiterTick(deps, state);
		expect(deps.runtime.getProcessMode()).toBe('halt');
		expect(written).toEqual([]);
	});
});
