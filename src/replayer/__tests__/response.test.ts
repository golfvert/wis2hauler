import { describe, expect, test } from 'bun:test';
import { buildReplayerResponse, type ReplayerResponseDeps } from '../run.ts';
import { RuntimeConfigStore } from '../../admin/runtime-store.ts';
import type { ReplayStateStore } from '../../admin/replay-state.ts';
import type { Config } from '../../config/schema.ts';

const ID = '0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d';
const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const config = { global: { roles: 'REPLAYER', worker: 'w1', redis: { mode: 'single', nodes: ['x:1'] }, log: { level: 'info' } } } as unknown as Config;

function setup(opts: { gr?: string | null; id?: string; failWrite?: boolean; failRead?: boolean } = {}) {
	const runtime = new RuntimeConfigStore(config);
	if (opts.gr) runtime.setGlobalReplay(opts.gr);
	const redis = { gr: null as string | null, id: opts.id ?? ID };
	const store: ReplayStateStore = {
		getGlobalReplay: async () => redis.gr,
		setGlobalReplay: async (v) => {
			if (opts.failWrite) throw new Error('READONLY');
			redis.gr = v ?? '';
		},
		seedGlobalReplay: async () => false,
		getReplayId: async () => redis.id,
		ensureReplayId: async () => {
			if (opts.failRead) throw new Error('ECONNREFUSED');
			return redis.id;
		},
	};
	const started: [string, string, string][] = [];
	const lines: string[] = [];
	const deps: ReplayerResponseDeps = {
		runtime,
		replayStore: store,
		now: NOW,
		log: { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
		startReplay: (f, t, id) => void started.push([f, t, id]),
	};
	return { deps, runtime, redis, started, lines };
}

describe('buildReplayerResponse (ADR 0016)', () => {
	test('global-replay is written to Redis, then applied locally', async () => {
		const { deps, runtime, redis } = setup();
		const r = await buildReplayerResponse({ 'global-replay': 'gr-x' }, deps);
		expect(r).toEqual({ status: 200, body: { changes: { 'global-replay': { value: 'gr-x', changed: true } } } });
		expect(redis.gr).toBe('gr-x');
		expect(runtime.getGlobalReplay()).toBe('gr-x');
	});

	test('null clears it (stored as empty, so a YAML seed does not return)', async () => {
		const { deps, runtime, redis } = setup({ gr: 'gr-x' });
		await buildReplayerResponse({ 'global-replay': null }, deps);
		expect(redis.gr).toBe('');
		expect(runtime.getGlobalReplay()).toBeNull();
	});

	test('a failed Redis write changes nothing', async () => {
		const { deps, runtime } = setup({ failWrite: true });
		const r = await buildReplayerResponse({ 'global-replay': 'gr-x' }, deps);
		expect(r.status).toBe(400);
		expect(r.body.errors).toEqual(['global-replay: could not be written to Redis: READONLY']);
		expect(runtime.getGlobalReplay()).toBeNull();
	});

	test('replay uses the instance replay-id, read for this request', async () => {
		const { deps, started, lines } = setup({ gr: 'gr-x' });
		const r = await buildReplayerResponse({ replay: { from: 60, to: 0 } }, deps);
		expect(r.status).toBe(200);
		expect(started).toEqual([['2026-12-07T11:00:00.000Z', '..', ID]]);
		expect(lines[0]).toBe(`REPLAYER: replay 2026-12-07T11:00:00.000Z/.. requested, global-replay gr-x, replay-id ${ID}`);
	});

	test('global-replay and replay in one request: global-replay applies first', async () => {
		const { deps, started } = setup();
		const r = await buildReplayerResponse({ 'global-replay': 'gr-x', replay: { from: 60, to: 0 } }, deps);
		expect(r.status).toBe(200);
		expect(started).toHaveLength(1);
	});

	test('replay refused without global-replay, with a non-UUID id, or when Redis fails', async () => {
		const a = setup();
		expect((await buildReplayerResponse({ replay: { from: 60, to: 0 } }, a.deps)).body.errors).toEqual([
			'replay: global-replay is not set, so no SUBSCRIBER is subscribed to the replay topic. Set it first (same request or before).',
		]);
		const b = setup({ gr: 'gr-x', id: 'hand-made' });
		const rb = await buildReplayerResponse({ replay: { from: 60, to: 0 } }, b.deps);
		expect(rb.status).toBe(400);
		expect(String((rb.body.errors as string[])[0])).toContain('is not a UUID');
		const c = setup({ gr: 'gr-x', failRead: true });
		expect((await buildReplayerResponse({ replay: { from: 60, to: 0 } }, c.deps)).body.errors).toEqual(['replay: could not read the replay-id from Redis: ECONNREFUSED']);
		expect([...a.started, ...b.started, ...c.started]).toEqual([]);
	});
});
