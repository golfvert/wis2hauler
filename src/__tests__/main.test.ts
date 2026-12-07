import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { parseCli, CliUsageError, main, type RoleRunners } from '../main.ts';
import type { InstanceStateStore } from '../admin/process-mode.ts';
import type { ProcessMode } from '../config/runtime.ts';
import type { Config } from '../config/schema.ts';
import type { HttpRouter } from '../http/router.ts';
import type { RuntimeConfigStore } from '../admin/runtime-store.ts';
import type { MqttLike } from '../mqtt/types.ts';
import type { LogSink } from '../logging/sink.ts';

const validConfig = fileURLToPath(new URL('../../fixtures/example.valid.yaml', import.meta.url));
const invalidConfig = fileURLToPath(new URL('../../fixtures/example.invalid.yaml', import.meta.url));
const cleanerOnlyConfig = fileURLToPath(new URL('../../fixtures/example.cleaner-only.yaml', import.meta.url));

function fakeLog() {
	const lines = { log: [] as string[], warn: [] as string[], error: [] as string[] };
	const log = {
		log: (...args: unknown[]) => lines.log.push(args.join(' ')),
		warn: (...args: unknown[]) => lines.warn.push(args.join(' ')),
		error: (...args: unknown[]) => lines.error.push(args.join(' ')),
	} as unknown as typeof console;
	// Process loggers write through the sink at `info` with a `severity`
	// and a `message`; mirror them into the same buckets the console
	// used, so assertions read the same way.
	const sink: LogSink = {
		write: (_level, _source, data) => {
			const message = typeof data.message === 'string' ? data.message : undefined;
			if (message === undefined) return;
			const bucket = data.severity === 'error' ? lines.error : data.severity === 'warn' ? lines.warn : lines.log;
			bucket.push(message);
		},
	};
	return { log, lines, sink };
}

// A fake MqttLike -- backs every fake connectMqtt/connectMqttBestEffort
// below, so no test ever dials a real broker (main.ts's orchestrator
// now opens every MQTT connection itself -- see its RoleRunners doc
// comment on connectMqtt/connectMqttBestEffort being REQUIRED fields
// for exactly this reason).
function fakeMqttLike(): MqttLike {
	return {
		subscribe: async () => {},
		unsubscribe: async () => {},
		onMessage: () => {},
		publish: async () => {},
		end: async () => {},
	};
}

// In-memory instance process-mode store (ADR 0014) -- no Redis.
// Also the instance replay state (ADR 0016).
function fakeProcessModeStore(initial: ProcessMode | null = null, replay: { globalReplay?: string | null; replayId?: string | null } = {}) {
	const store = {
		value: initial,
		globalReplay: replay.globalReplay ?? null,
		replayId: replay.replayId ?? null,
		get: async () => store.value,
		set: async (mode: ProcessMode) => {
			store.value = mode;
		},
		getGlobalReplay: async () => (store.globalReplay === '' ? null : store.globalReplay),
		setGlobalReplay: async (v: string | null) => {
			store.globalReplay = v ?? '';
		},
		seedGlobalReplay: async (v: string) => {
			if (store.globalReplay !== null) return false;
			store.globalReplay = v;
			return true;
		},
		getReplayId: async () => store.replayId,
		ensureReplayId: async () => (store.replayId ??= '11111111-2222-4333-8444-555555555555'),
		quit: async () => {},
	};
	return store satisfies InstanceStateStore;
}

// A fake RoleRunners for tests: real MQTT/Redis/aria2/HTTP wiring
// (subscriber/run.ts, downloader/run.ts, cleaner/run.ts, reporter/
// run.ts, replayer/run.ts, election/run.ts) needs live infrastructure
// this test suite doesn't have, so the injected fakes just record that
// they were called and resolve immediately, instead of actually
// connecting to anything. connectMqtt/connectMqttBestEffort are faked
// the same way, via fakeMqttLike() above -- see main.ts's RoleRunners
// doc comment. (The shared HTTP server itself is NOT injectable -- see
// the fixture's 'http-port: 18723' -- so REPORTER/REPLAYER tests below
// do bind a real, empty Bun.serve() for the duration of the main()
// call.)
function fakeRunners() {
	const subscriberCalls: { config: Config; signal: AbortSignal }[] = [];
	const downloaderCalls: { config: Config; signal: AbortSignal }[] = [];
	const cleanerCalls: { config: Config; signal: AbortSignal; processUuid: string }[] = [];
	const reporterCalls: { config: Config; signal: AbortSignal; processUuid: string; router: HttpRouter }[] = [];
	const replayerCalls: { config: Config; signal: AbortSignal; processUuid: string; router: HttpRouter; runtimeStore: RuntimeConfigStore }[] = [];
	const heartbeatCalls: { config: Config; signal: AbortSignal; processUuid: string }[] = [];
	const runners: RoleRunners = {
		subscriber: async (config, _log, signal) => {
			subscriberCalls.push({ config, signal });
		},
		downloader: async (config, _log, signal) => {
			downloaderCalls.push({ config, signal });
		},
		cleaner: async (config, _log, signal, processUuid) => {
			cleanerCalls.push({ config, signal, processUuid });
		},
		reporter: async (config, _log, signal, processUuid, router) => {
			reporterCalls.push({ config, signal, processUuid, router });
		},
		replayer: async (config, _log, signal, processUuid, router, runtimeStore) => {
			replayerCalls.push({ config, signal, processUuid, router, runtimeStore });
		},
		heartbeat: async (config, _log, signal, processUuid) => {
			heartbeatCalls.push({ config, signal, processUuid });
		},
		connectMqtt: async () => fakeMqttLike(),
		connectMqttBestEffort: async () => fakeMqttLike(),
		processModeStore: () => fakeProcessModeStore(),
		arbiter: async () => {},
	};
	return { runners, subscriberCalls, downloaderCalls, cleanerCalls, reporterCalls, replayerCalls, heartbeatCalls };
}

describe('parseCli', () => {
	test('requires a config path positional', () => {
		expect(() => parseCli([])).toThrow(CliUsageError);
	});

	test('takes the config path as the first positional', () => {
		const cli = parseCli(['config.yaml']);
		expect(cli.configPath).toBe('config.yaml');
	});
});

describe('main', () => {
	test('exits 2 with usage on no config path', async () => {
		const { log, lines, sink } = fakeLog();
		const code = await main([], log, undefined, undefined, sink);
		expect(code).toBe(2);
		expect(lines.error[0]).toMatch(/usage:/);
	});

	test('exits 1 and reports errors for an invalid config', async () => {
		const { log, lines, sink } = fakeLog();
		const code = await main([invalidConfig], log, undefined, undefined, sink);
		expect(code).toBe(1);
		expect(lines.error[0]).toMatch(/config invalid/);
		expect(lines.error.some((l) => l.includes('global.worker'))).toBe(true);
	});

	test('exits 0, reports roles, and starts every active role plus the heartbeat via the injected runners', async () => {
		const { log, lines, sink } = fakeLog();
		const { runners, subscriberCalls, downloaderCalls, cleanerCalls, reporterCalls, replayerCalls, heartbeatCalls } = fakeRunners();
		const code = await main([validConfig], log, runners, undefined, sink);
		expect(code).toBe(0);
		expect(lines.log.some((l) => l.includes('roles=SUBSCRIBER, DOWNLOADER, CLEANER, REPORTER, REPLAYER'))).toBe(true);
		expect(lines.log.some((l) => l.includes('SUBSCRIBER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('SUBSCRIBER role stopped'))).toBe(true);
		expect(lines.log.some((l) => l.includes('DOWNLOADER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('DOWNLOADER role stopped'))).toBe(true);
		expect(lines.log.some((l) => l.includes('CLEANER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('CLEANER role stopped'))).toBe(true);
		expect(lines.log.some((l) => l.includes('REPORTER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('REPORTER role stopped'))).toBe(true);
		expect(lines.log.some((l) => l.includes('REPLAYER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('REPLAYER role stopped'))).toBe(true);
		expect(lines.warn).toEqual([]); // the valid fixture has no warnings
		expect(subscriberCalls).toHaveLength(1);
		expect(subscriberCalls[0]!.config.global.worker).toBe('wis2hauler-01');
		expect(downloaderCalls).toHaveLength(1);
		expect(downloaderCalls[0]!.config.global.worker).toBe('wis2hauler-01');
		expect(cleanerCalls).toHaveLength(1);
		expect(reporterCalls).toHaveLength(1);
		expect(replayerCalls).toHaveLength(1);
		// The heartbeat is unconditional (Setup tab's "Ready ?" gate has no
		// role condition), so it runs even though it isn't itself a role.
		expect(heartbeatCalls).toHaveLength(1);
	});

	test('cleaner/reporter/replayer/heartbeat all receive the same processUuid, generated once', async () => {
		const { log, sink } = fakeLog();
		const { runners, cleanerCalls, reporterCalls, replayerCalls, heartbeatCalls } = fakeRunners();
		await main([validConfig], log, runners, undefined, sink);
		const uuid = cleanerCalls[0]!.processUuid;
		expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
		expect(reporterCalls[0]!.processUuid).toBe(uuid);
		expect(replayerCalls[0]!.processUuid).toBe(uuid);
		expect(heartbeatCalls[0]!.processUuid).toBe(uuid);
	});

	test('reporter and replayer are handed the same shared HTTP router', async () => {
		const { log, sink } = fakeLog();
		const { runners, reporterCalls, replayerCalls } = fakeRunners();
		await main([validConfig], log, runners, undefined, sink);
		expect(reporterCalls[0]!.router).toBe(replayerCalls[0]!.router);
	});

	test('config infos are printed unconditionally, on every run', async () => {
		const { log, lines, sink } = fakeLog();
		const { runners } = fakeRunners();
		await main([validConfig], log, runners, undefined, sink);
		expect(lines.log.some((l) => l.startsWith('config: '))).toBe(true);
	});

	test('active roles run concurrently, not sequentially: a slow DOWNLOADER does not block CLEANER from starting and finishing', async () => {
		const { log, lines, sink } = fakeLog();
		let releaseDownloader: () => void = () => {};
		const runners: RoleRunners = {
			subscriber: async () => {},
			downloader: async () => {
				await new Promise<void>((resolve) => {
					releaseDownloader = resolve;
				});
			},
			cleaner: async () => {},
			reporter: async () => {},
			replayer: async () => {},
			heartbeat: async () => {},
			connectMqtt: async () => fakeMqttLike(),
			connectMqttBestEffort: async () => fakeMqttLike(),
		processModeStore: () => fakeProcessModeStore(),
		arbiter: async () => {},
		};

		const donePromise = main([validConfig], log, runners, undefined, sink);

		// Let every already-resolved fake's continuation run (microtasks
		// drain before a macrotask fires), while DOWNLOADER's fake is still
		// blocked on releaseDownloader.
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(lines.log.some((l) => l.includes('DOWNLOADER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('CLEANER role starting'))).toBe(true);
		expect(lines.log.some((l) => l.includes('CLEANER role stopped'))).toBe(true);
		// DOWNLOADER hasn't stopped yet -- proves CLEANER didn't wait for it
		// the way the old sequential `if (...) { await ... }` chain would
		// have required.
		expect(lines.log.some((l) => l.includes('DOWNLOADER role stopped'))).toBe(false);

		releaseDownloader();
		const code = await donePromise;
		expect(code).toBe(0);
		expect(lines.log.some((l) => l.includes('DOWNLOADER role stopped'))).toBe(true);
	});

	test('one role rejecting is reported and surfaces as exit code 1, without preventing the others from completing', async () => {
		const { log, lines, sink } = fakeLog();
		const runners: RoleRunners = {
			subscriber: async () => {},
			downloader: async () => {
				throw new Error('boom');
			},
			cleaner: async () => {},
			reporter: async () => {},
			replayer: async () => {},
			heartbeat: async () => {},
			connectMqtt: async () => fakeMqttLike(),
			connectMqttBestEffort: async () => fakeMqttLike(),
		processModeStore: () => fakeProcessModeStore(),
		arbiter: async () => {},
		};
		const code = await main([validConfig], log, runners, undefined, sink);
		expect(code).toBe(1);
		expect(lines.error.some((l) => l.includes('boom'))).toBe(true);
		// Every other role still started and stopped normally.
		expect(lines.log.some((l) => l.includes('CLEANER role stopped'))).toBe(true);
		expect(lines.log.some((l) => l.includes('SUBSCRIBER role stopped'))).toBe(true);
	});

	test('replayer receives the same RuntimeConfigStore that the admin API is wired to', async () => {
		const { log, sink } = fakeLog();
		const { runners, replayerCalls } = fakeRunners();
		await main([validConfig], log, runners, undefined, sink);
		expect(replayerCalls[0]!.runtimeStore.getLogLevel()).toBe('info');
	});

	test('the shared HTTP server + admin API (GET /get, POST /set) start even when neither REPORTER nor REPLAYER is active', async () => {
		const { log, sink } = fakeLog();
		let releaseCleaner: () => void = () => {};
		const runners: RoleRunners = {
			subscriber: async () => {},
			downloader: async () => {},
			cleaner: async () => {
				await new Promise<void>((resolve) => {
					releaseCleaner = resolve;
				});
			},
			reporter: async () => {},
			replayer: async () => {},
			heartbeat: async () => {},
			connectMqtt: async () => fakeMqttLike(),
			connectMqttBestEffort: async () => fakeMqttLike(),
		processModeStore: () => fakeProcessModeStore(),
		arbiter: async () => {},
		};

		const donePromise = main([cleanerOnlyConfig], log, runners, undefined, sink);
		// Let main() get past config loading and bind the HTTP server
		// before CLEANER's fake blocks forever.
		await new Promise((resolve) => setTimeout(resolve, 20));

		const getRes = await fetch('http://localhost:18724/get?key=process-mode');
		expect(getRes.status).toBe(200);
		expect(await getRes.json()).toEqual({ 'process-mode': 'run' });

		// worker/queue are unrestricted (roles: null) -- reachable even
		// though this replica carries only CLEANER.
		const workerRes = await fetch('http://localhost:18724/get?key=worker');
		expect(await workerRes.json()).toEqual({ worker: 'wis2-cleaner-only' });

		// subscribe list is SUBSCRIBER-gated -- 403 on a CLEANER-only replica.
		const subscribeRes = await fetch('http://localhost:18724/get?key=subscribe');
		expect(subscribeRes.status).toBe(403);

		const setRes = await fetch('http://localhost:18724/set', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ 'log-level': 'debug' }),
		});
		expect(setRes.status).toBe(200);
		const setBody = (await setRes.json()) as { changes: Record<string, unknown> };
		expect(setBody.changes['log-level']).toEqual({ value: 'debug', changed: true });

		releaseCleaner();
		const code = await donePromise;
		expect(code).toBe(0);
	});

	test('process-mode stored as halt in Redis reaches SUBSCRIBER/DOWNLOADER before they start (ADR 0014)', async () => {
		const { log, sink } = fakeLog();
		const { runners } = fakeRunners();
		const seen: Record<string, boolean | undefined> = {};
		runners.processModeStore = () => fakeProcessModeStore('halt');
		runners.subscriber = async (_c, _l, _s, _u, _p, _sink, _gate, live) => {
			seen.subscriber = live?.halted();
		};
		runners.downloader = async (_c, _l, _s, _p, _sink, _gate, halted) => {
			seen.downloader = halted?.();
		};
		const code = await main([validConfig], log, runners, undefined, sink);
		expect(code).toBe(0);
		expect(seen).toEqual({ subscriber: true, downloader: true });
	});
	test('global-replay and replay-id from Redis give SUBSCRIBER and the heartbeat one replay pattern per subscribe entry (ADR 0016)', async () => {
		const { log, sink } = fakeLog();
		const { runners } = fakeRunners();
		const id = '0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d';
		const store = fakeProcessModeStore(null, { globalReplay: 'gr-x', replayId: id });
		runners.processModeStore = () => store;
		const seen: { replay?: readonly string[]; subscribe?: readonly string[]; hb?: unknown } = {};
		runners.subscriber = async (_c, _l, _s, _u, _p, _sink, _gate, live) => {
			seen.subscribe = live?.subscribe();
			seen.replay = live?.replay?.();
		};
		runners.heartbeat = async (_c, _l, _s, _u, topicSource) => {
			seen.hb = topicSource();
		};
		expect(await main([validConfig], log, runners, undefined, sink)).toBe(0);
		expect(seen.subscribe!.length).toBeGreaterThan(0);
		expect(seen.replay).toEqual(seen.subscribe!.map((p) => `replay/a/wis2/gr-x/${id}/${p.trim()}`));
		expect(seen.hb).toEqual({ subscribe: seen.subscribe, globalReplay: 'gr-x', replayId: id });
	});

	test('a fresh instance gets a replay-id at startup; no global-replay means no replay patterns', async () => {
		const { log, sink } = fakeLog();
		const { runners } = fakeRunners();
		const store = fakeProcessModeStore();
		runners.processModeStore = () => store;
		let replay: readonly string[] | undefined;
		runners.subscriber = async (_c, _l, _s, _u, _p, _sink, _gate, live) => {
			replay = live?.replay?.();
		};
		expect(await main([validConfig], log, runners, undefined, sink)).toBe(0);
		expect(store.replayId).toBe('11111111-2222-4333-8444-555555555555');
		expect(replay).toEqual([]);
	});
});
