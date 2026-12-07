import { describe, expect, test } from 'bun:test';
import { isReplayId, isTopicLevel, replayPatterns, syncReplayStateOnce, type ReplayStateStore, type ReplaySyncDeps } from '../replay-state.ts';
import { RuntimeConfigStore } from '../runtime-store.ts';
import type { Config } from '../../config/schema.ts';

const ID = '0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d';
const config = {
	global: { roles: 'SUBSCRIBER', worker: 'w1', redis: { mode: 'single', nodes: ['localhost:6379'] }, log: { level: 'info' } },
	subscriber: { 'global-broker': [], mqtt: { subscribe: ['a/b/c/d'], 'global-replay': 'yaml-gr' } },
} as unknown as Config;

function fakeStore(init: { gr?: string | null; id?: string | null } = {}) {
	const s = {
		gr: init.gr === undefined ? null : init.gr, // '' = cleared, null = absent
		id: init.id === undefined ? null : init.id,
		fail: false,
		ensured: 0,
		check() {
			if (s.fail) throw new Error('ECONNREFUSED');
		},
		getGlobalReplay: async () => (s.check(), s.gr === '' ? null : s.gr),
		setGlobalReplay: async (v: string | null) => {
			s.check();
			s.gr = v ?? '';
		},
		seedGlobalReplay: async (v: string) => {
			s.check();
			if (s.gr !== null) return false;
			s.gr = v;
			return true;
		},
		getReplayId: async () => (s.check(), s.id),
		ensureReplayId: async () => {
			s.check();
			s.ensured++;
			s.id ??= ID;
			return s.id;
		},
	};
	return s satisfies ReplayStateStore;
}

function deps(store: ReturnType<typeof fakeStore>, extra: Partial<ReplaySyncDeps> = {}) {
	const lines = { log: [] as string[], error: [] as string[] };
	const runtime = new RuntimeConfigStore(config);
	const d: ReplaySyncDeps = {
		store,
		runtime,
		log: { log: (m: string) => lines.log.push(m), error: (m: string) => lines.error.push(m) },
		ensureId: true,
		...extra,
	};
	return { d, lines, runtime };
}

describe('validators and patterns', () => {
	test('isReplayId: canonical UUID only', () => {
		expect(isReplayId(ID)).toBe(true);
		expect(isReplayId(ID.toUpperCase())).toBe(true);
		expect(isReplayId('abc-123')).toBe(false);
		expect(isReplayId(null)).toBe(false);
	});

	test('isTopicLevel', () => {
		expect(isTopicLevel('ca-eccc-msc-global-replay')).toBe(true);
		for (const bad of ['', 'a/b', '+', '#', 'a b', null]) expect(isTopicLevel(bad)).toBe(false);
	});

	test('replayPatterns: one per subscribe pattern, none unless both values are valid', () => {
		expect(replayPatterns(['a/b/c/d', ' e/f/g/# '], 'gr', ID)).toEqual([`replay/a/wis2/gr/${ID}/a/b/c/d`, `replay/a/wis2/gr/${ID}/e/f/g/#`]);
		expect(replayPatterns(['a/b/c/d'], null, ID)).toEqual([]);
		expect(replayPatterns(['a/b/c/d'], 'gr', null)).toEqual([]);
		expect(replayPatterns(['a/b/c/d'], 'gr', 'nope')).toEqual([]);
	});
});

describe('syncReplayStateOnce', () => {
	test('seeds the YAML value when the key is absent, creates the replay-id', async () => {
		const store = fakeStore();
		const { d, runtime, lines } = deps(store, { pendingSeed: 'yaml-gr' });
		expect(await syncReplayStateOnce(d)).toBe(true);
		expect(store.gr).toBe('yaml-gr');
		expect(runtime.getGlobalReplay()).toBe('yaml-gr');
		expect(runtime.getReplayId()).toBe(ID);
		expect(d.pendingSeed).toBeUndefined();
		expect(lines.log).toContain("global-replay: seeded 'yaml-gr' from the YAML (instance-wide)");
		expect(lines.log).toContain(`replay-id: now ${ID} (instance-wide, from Redis)`);
	});

	test('runtime value wins over the YAML seed, including a cleared value', async () => {
		const set = fakeStore({ gr: 'api-gr', id: ID });
		const a = deps(set, { pendingSeed: 'yaml-gr' });
		await syncReplayStateOnce(a.d);
		expect(a.runtime.getGlobalReplay()).toBe('api-gr');

		const cleared = fakeStore({ gr: '', id: ID });
		const b = deps(cleared, { pendingSeed: 'yaml-gr' });
		await syncReplayStateOnce(b.d);
		expect(cleared.gr).toBe('');
		expect(b.runtime.getGlobalReplay()).toBeNull();
		expect(b.lines.log).toContain('global-replay: now unset (instance-wide, from Redis)');
	});

	test('existing replay-id is kept; ensureId false never creates one', async () => {
		const store = fakeStore({ id: ID });
		await syncReplayStateOnce(deps(store).d);
		expect(store.ensured).toBe(0);
		const none = fakeStore();
		const { d, runtime } = deps(none, { ensureId: false });
		await syncReplayStateOnce(d);
		expect(none.id).toBeNull();
		expect(runtime.getReplayId()).toBeNull();
	});

	test('a replay-id change in Redis is followed (key lost and recreated elsewhere)', async () => {
		const store = fakeStore({ id: ID });
		const { d, runtime } = deps(store);
		await syncReplayStateOnce(d);
		const other = '9b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d';
		store.id = other;
		await syncReplayStateOnce(d);
		expect(runtime.getReplayId()).toBe(other);
	});

	test('a non-UUID replay-id is logged once and gives no replay patterns', async () => {
		const store = fakeStore({ gr: 'gr', id: 'hand-made' });
		const { d, runtime, lines } = deps(store);
		await syncReplayStateOnce(d);
		await syncReplayStateOnce(d);
		expect(lines.error).toHaveLength(1);
		expect(lines.error[0]).toContain("replay-id: 'hand-made' in Redis is not a UUID");
		expect(replayPatterns(['a/b/c/d'], runtime.getGlobalReplay(), runtime.getReplayId())).toEqual([]);
	});

	test('an invalid global-replay in Redis is ignored', async () => {
		const { d, runtime, lines } = deps(fakeStore({ gr: 'a/b', id: ID }));
		await syncReplayStateOnce(d);
		expect(runtime.getGlobalReplay()).toBeNull();
		expect(lines.error[0]).toContain("global-replay: 'a/b' in Redis is not one topic level");
	});

	test('Redis down: keeps values, logs once, keeps the seed pending, recovers', async () => {
		const store = fakeStore();
		store.fail = true;
		const { d, runtime, lines } = deps(store, { pendingSeed: 'yaml-gr' });
		expect(await syncReplayStateOnce(d)).toBe(false);
		expect(await syncReplayStateOnce(d)).toBe(false);
		expect(runtime.getGlobalReplay()).toBe('yaml-gr'); // YAML seeded locally, not overwritten
		expect(d.pendingSeed).toBe('yaml-gr');
		expect(lines.error).toEqual(['global-replay/replay-id: read failed, keeping the current values: ECONNREFUSED']);
		store.fail = false;
		expect(await syncReplayStateOnce(d)).toBe(true);
		expect(store.gr).toBe('yaml-gr');
		expect(lines.log).toContain('global-replay/replay-id: Redis read recovered');
	});
});
