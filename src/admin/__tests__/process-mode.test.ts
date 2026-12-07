import { describe, expect, test } from 'bun:test';
import { abortableSleep, parseProcessMode, runProcessModeSync, syncProcessModeOnce, type ProcessModeStore, type ProcessModeSyncDeps } from '../process-mode.ts';
import { RuntimeConfigStore } from '../runtime-store.ts';
import type { ProcessMode } from '../../config/runtime.ts';
import type { Config } from '../../config/schema.ts';

const config: Config = {
	global: { roles: 'CLEANER', worker: 'w1', redis: { mode: 'single', nodes: ['localhost:6379'] }, log: { level: 'info' } },
};

function fakeStore(initial: ProcessMode | null = null) {
	const store = {
		value: initial,
		fail: false,
		reads: 0,
		get: async () => {
			store.reads++;
			if (store.fail) throw new Error('connection refused');
			return store.value;
		},
		set: async (mode: ProcessMode) => {
			store.value = mode;
		},
		quit: async () => {},
	};
	return store satisfies ProcessModeStore;
}

function setup(initial: ProcessMode | null = null) {
	const store = fakeStore(initial);
	const runtime = new RuntimeConfigStore(config);
	const lines = { log: [] as string[], error: [] as string[] };
	const deps: ProcessModeSyncDeps = {
		store,
		runtime,
		log: { log: (m: string) => lines.log.push(m), error: (m: string) => lines.error.push(m) },
		sleep: async () => {},
	};
	return { store, runtime, lines, deps };
}

describe('parseProcessMode', () => {
	test('accepts run/halt only', () => {
		expect(parseProcessMode('run')).toBe('run');
		expect(parseProcessMode('halt')).toBe('halt');
		expect(parseProcessMode('HALT')).toBeNull();
		expect(parseProcessMode(null)).toBeNull();
	});
});

describe('syncProcessModeOnce', () => {
	test('absent key means run, and a steady state logs nothing', async () => {
		const { runtime, lines, deps } = setup(null);
		expect(await syncProcessModeOnce(deps)).toBe(true);
		expect(runtime.getProcessMode()).toBe('run');
		expect(lines.log).toEqual([]);
	});

	test('halt in Redis is copied to the local store and logged once', async () => {
		const { runtime, lines, deps } = setup('halt');
		await syncProcessModeOnce(deps);
		await syncProcessModeOnce(deps);
		expect(runtime.getProcessMode()).toBe('halt');
		expect(lines.log).toEqual(["process-mode: now 'halt' (instance-wide, from Redis)"]);
	});

	test('back to run when the key changes', async () => {
		const { store, runtime, deps } = setup('halt');
		await syncProcessModeOnce(deps);
		store.value = 'run';
		await syncProcessModeOnce(deps);
		expect(runtime.getProcessMode()).toBe('run');
	});

	test('read failure keeps the last mode, logs once per outage, logs recovery', async () => {
		const { store, runtime, lines, deps } = setup('halt');
		await syncProcessModeOnce(deps);
		store.fail = true;
		expect(await syncProcessModeOnce(deps)).toBe(false);
		expect(await syncProcessModeOnce(deps)).toBe(false);
		expect(runtime.getProcessMode()).toBe('halt');
		expect(lines.error).toHaveLength(1);
		expect(lines.error[0]).toContain("keeping 'halt'");
		store.fail = false;
		expect(await syncProcessModeOnce(deps)).toBe(true);
		expect(lines.log).toContain('process-mode: Redis read recovered');
	});

	test('a read that never answers times out instead of blocking', async () => {
		const { runtime, lines, deps } = setup();
		deps.store = { get: () => new Promise(() => {}), set: async () => {}, quit: async () => {} };
		deps.readTimeoutMs = 10;
		expect(await syncProcessModeOnce(deps)).toBe(false);
		expect(runtime.getProcessMode()).toBe('run');
		expect(lines.error[0]).toContain('timed out after 10ms');
	});
});

describe('runProcessModeSync', () => {
	test('polls until aborted, picking up changes', async () => {
		const { store, runtime, deps } = setup(null);
		const ac = new AbortController();
		deps.sleep = async () => {
			if (store.reads === 2) store.value = 'halt';
			if (store.reads >= 3) ac.abort();
			await new Promise((r) => setTimeout(r, 1));
		};
		await runProcessModeSync(deps, ac.signal);
		expect(store.reads).toBe(3);
		expect(runtime.getProcessMode()).toBe('halt');
	});
});

describe('abortableSleep', () => {
	test('resolves early on abort', async () => {
		const ac = new AbortController();
		const started = Date.now();
		const p = abortableSleep(10_000, ac.signal);
		ac.abort();
		await p;
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe('runProcessModeSync — replay state (ADR 0016)', () => {
	test('the same poll also syncs global-replay and replay-id', async () => {
		const { store, runtime, deps } = setup(null);
		const id = '0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d';
		const ac = new AbortController();
		deps.replay = {
			store: {
				getGlobalReplay: async () => 'gr-x',
				setGlobalReplay: async () => {},
				seedGlobalReplay: async () => false,
				getReplayId: async () => id,
				ensureReplayId: async () => id,
			},
			runtime,
			log: deps.log,
			ensureId: true,
		};
		deps.sleep = async () => {
			if (store.reads >= 1) ac.abort();
		};
		await runProcessModeSync(deps, ac.signal);
		expect(runtime.getGlobalReplay()).toBe('gr-x');
		expect(runtime.getReplayId()).toBe(id);
	});
});
