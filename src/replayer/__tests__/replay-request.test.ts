import { describe, expect, test } from 'bun:test';
import { parseReplayRequest, pollReplayRequestOnce, takeoverReplayRecord, TAKEOVER_REPLAY_DELAY_MS, type ReplayRequestPollDeps, type ReplayRequestRecord } from '../replay-request.ts';

const T = Date.parse('2026-12-07T12:00:00.000Z');

describe('takeoverReplayRecord (ADR 0017)', () => {
	test('from = unhealthySince - heartbeat-ttl - margin, open-ended, sent 5 s later', () => {
		const rec = takeoverReplayRecord(T - 30_000, 10_000, 120_000, T);
		expect(rec).toEqual({ from: '2026-12-07T11:57:20.000Z', to: '..', 'not-before': T + TAKEOVER_REPLAY_DELAY_MS, reason: 'arbiter takeover' });
	});
});

describe('parseReplayRequest', () => {
	test('valid and invalid records', () => {
		const rec: ReplayRequestRecord = { from: '2026-12-07T11:57:20.000Z', to: '..', 'not-before': T, reason: 'arbiter takeover' };
		expect(parseReplayRequest(JSON.stringify(rec))).toEqual(rec);
		expect(parseReplayRequest('{nope')).toBeNull();
		expect(parseReplayRequest(JSON.stringify({ ...rec, from: 'yesterday' }))).toBeNull();
		expect(parseReplayRequest(JSON.stringify({ ...rec, 'not-before': 'soon' }))).toBeNull();
	});
});

function setup(raw: string | null, opts: { primary?: boolean; now?: number; startError?: string | null } = {}) {
	const redis = { raw, takes: 0, peeks: 0, fail: false };
	const started: [string, string][] = [];
	const lines = { log: [] as string[], error: [] as string[] };
	const deps: ReplayRequestPollDeps = {
		store: {
			write: async () => {},
			peek: async () => {
				redis.peeks++;
				if (redis.fail) throw new Error('ECONNREFUSED');
				return redis.raw;
			},
			take: async () => {
				redis.takes++;
				const v = redis.raw;
				redis.raw = null;
				return v;
			},
		},
		isPrimary: () => opts.primary ?? true,
		now: () => opts.now ?? T,
		log: { log: (m: string) => lines.log.push(m), error: (m: string) => lines.error.push(m) },
		start: async (from, to) => {
			started.push([from, to]);
			return opts.startError ?? null;
		},
	};
	return { deps, redis, started, lines };
}

const due = JSON.stringify({ from: '2026-12-07T11:57:20.000Z', to: '..', 'not-before': T - 1, reason: 'arbiter takeover' });

describe('pollReplayRequestOnce', () => {
	test('primary takes a due request and sends it', async () => {
		const { deps, redis, started, lines } = setup(due);
		await pollReplayRequestOnce(deps);
		expect(started).toEqual([['2026-12-07T11:57:20.000Z', '..']]);
		expect(redis.raw).toBeNull();
		expect(lines.log).toEqual(['REPLAYER: replay request taken (arbiter takeover): 2026-12-07T11:57:20.000Z/..']);
	});

	test('a non-primary never reads the key', async () => {
		const { deps, redis, started } = setup(due, { primary: false });
		await pollReplayRequestOnce(deps);
		expect(redis.peeks).toBe(0);
		expect(started).toEqual([]);
	});

	test('not due yet: left in place', async () => {
		const { deps, redis, started } = setup(due, { now: T - 10 });
		await pollReplayRequestOnce(deps);
		expect(redis.takes).toBe(0);
		expect(started).toEqual([]);
	});

	test('malformed request is taken and discarded', async () => {
		const { deps, redis, started, lines } = setup('{nope');
		await pollReplayRequestOnce(deps);
		expect(redis.raw).toBeNull();
		expect(started).toEqual([]);
		expect(lines.error[0]).toStartWith('REPLAYER: malformed replay request discarded');
	});

	test('a refused replay is logged (e.g. global-replay unset)', async () => {
		const { deps, lines } = setup(due, { startError: 'replay: global-replay is not set' });
		await pollReplayRequestOnce(deps);
		expect(lines.error).toEqual(['REPLAYER: replay request (arbiter takeover) not sent: replay: global-replay is not set']);
	});

	test('Redis failure logged once per outage', async () => {
		const { deps, redis, lines } = setup(due);
		redis.fail = true;
		await pollReplayRequestOnce(deps);
		await pollReplayRequestOnce(deps);
		expect(lines.error).toEqual(['REPLAYER: replay-request read failed: ECONNREFUSED']);
		redis.fail = false;
		await pollReplayRequestOnce(deps);
		expect(lines.log[0]).toBe('REPLAYER: replay-request read recovered');
	});
});
