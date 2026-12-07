import { describe, expect, test } from 'bun:test';
import { processEntry, runConsumerLoop, type ConsumerDeps } from '../consumer.ts';
import { FakeStore, FakeMqtt } from './fakes.ts';
import type { Wnm } from '../../wis2/wnm.ts';
import type { RawStreamEntry } from '../store.ts';
import { computeDownloaderId } from '../content-id.ts';
import type { SourceLogger } from '../../logging/logger.ts';

function fakeInfoLogger(): { logger: SourceLogger; infoCalls: Record<string, unknown>[] } {
	const infoCalls: Record<string, unknown>[] = [];
	return { logger: { info: (d) => infoCalls.push(d), warn: () => {}, debug: () => {} }, infoCalls };
}

function fakeReceivedLogger(): { logger: SourceLogger; debugCalls: Record<string, unknown>[] } {
	const debugCalls: Record<string, unknown>[] = [];
	return { logger: { info: () => {}, warn: () => {}, debug: (d) => debugCalls.push(d) }, debugCalls };
}

function fakeLog() {
	const lines: string[] = [];
	return { log: { log: (...a: unknown[]) => lines.push(a.join(' ')), error: (...a: unknown[]) => lines.push(a.join(' ')), warn: () => {} } as unknown as typeof console, lines };
}

function baseDeps(store: FakeStore, overrides: Partial<ConsumerDeps> = {}): ConsumerDeps {
	const { log } = fakeLog();
	return {
		store,
		queue: 'q1',
		override: undefined,
		weightSources: undefined,
		// 0 by default -- computeDelaySeconds always returns 0 regardless of
		// weight/random when the scale parameter itself is 0, so tests that
		// don't care about the delay mechanism never have to wait for one.
		weightDelaySeconds: 0,
		// Infinity (no cap) by default, so it never interferes with a test
		// that isn't specifically exercising the cap -- see the dedicated
		// maxDelaySeconds coverage below and in order-links.test.ts.
		weightDelayMaxSeconds: Number.POSITIVE_INFINITY,
		random: () => 0.5,
		globalCacheMode: false,
		centreId: 'fr-meteofrance',
		publishClients: [],
		log,
		sleep: async () => {}, // never actually wait in tests
		now: () => new Date('2026-01-01T00:00:00.000Z'),
		...overrides,
	};
}

const wnm = (id: string, extra: Partial<Wnm['properties']> = {}): Wnm => ({
	id,
	links: [{ rel: 'canonical', href: 'https://origin.example.org/file.grib2', length: 123 }],
	properties: { pubtime: '2026-01-01T00:00:00Z', data_id: `data-${id}`, ...extra },
});

function entry(topic: string, w: Wnm, id = '1-0'): RawStreamEntry {
	return { id, topic, payload: JSON.stringify(w) };
}

describe('processEntry', () => {
	test('an ignored classification (neither origin nor cache) does nothing', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store);
		await processEntry(entry('metadata/a/wis2/fr-meteofrance/metadata/foo', wnm('m1')), deps);
		expect(store.claimedIds.size).toBe(0);
		expect(store.hashes.size).toBe(0);
	});

	test('malformed stream payload is logged, not thrown', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store);
		await expect(processEntry({ id: '1-0', topic: 'origin/a/wis2/fr-meteofrance/data/foo', payload: '{bad' }, deps)).resolves.toBeUndefined();
	});

	test('an unclaimed, not-already-complete origin message becomes a download job (HSET href="queue" + EXPIRE + XADD work queue)', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store);
		const w = wnm('m2');
		const downloaderId = computeDownloaderId(w);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		const hash = store.hashes.get(downloaderId);
		expect(hash).toBeDefined();
		expect(hash!['https://origin.example.org/file.grib2']).toBe('queue');
		expect(hash!['src:https://origin.example.org/file.grib2']).toBe('origin');
		expect(hash!.topic).toBe('origin/a/wis2/fr-meteofrance/data/foo');
		expect(hash!.published).toBe('2026-01-01T00:00:00Z');
		expect(hash!.attempt).toBe('1');
		expect(JSON.parse(hash!.wnm!).downloader_id).toBe(downloaderId); // stored wnm carries downloader_id, unlike the publish-only republish
		expect(store.expirations.get(downloaderId)).toBe(7200);

		expect(store.workQueue).toHaveLength(1);
		expect(store.workQueue[0]).toEqual({ queue: 'q1', downloaderId, href: 'https://origin.example.org/file.grib2', topic: 'origin/a/wis2/fr-meteofrance/data/foo', content: false, dataId: 'data-m2' });
		expect(hash!.data_id).toBe('data-m2'); // the downloader-side retry/complete record now also carries data_id directly (2026-09-20)
	});

	test('a download gets a deadline marker (default 600 s), written BEFORE the job is queued, and the job records when it was accepted', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store);
		const w = wnm('m-marker');
		const downloaderId = computeDownloaderId(w);
		const before = Date.now();

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.cacheMarkers.get(downloaderId)).toBe(600);
		expect(store.order.indexOf('marker')).toBeGreaterThanOrEqual(0);
		expect(store.order.indexOf('marker')).toBeLessThan(store.order.indexOf('enqueue'));
		expect(store.order.indexOf('marker')).toBeLessThan(store.order.indexOf('job'));
		expect(Number(store.hashes.get(downloaderId)!.accepted)).toBeGreaterThanOrEqual(before);
	});

	test('the marker TTL follows global.cache-deadline', async () => {
		const store = new FakeStore();
		const deps = { ...baseDeps(store), cacheDeadlineSeconds: 90 };
		const w = wnm('m-marker-90');

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.cacheMarkers.get(computeDownloaderId(w))).toBe(90);
	});

	test('a message that is not downloaded (already complete) gets no marker', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store);
		const w = wnm('m-marker-done');
		const downloaderId = computeDownloaderId(w);
		store.completeIds.add(downloaderId);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.cacheMarkers.size).toBe(0);
	});

	// weight-sources present but origin omitted -> origin resolves to weight
	// 0 (resolveWeight's second default rule) -> classifyTopic returns
	// 'ignore' -> processEntry drops it before ever touching the store.
	test('weight-sources configured without an explicit origin entry excludes origin entirely (weight 0)', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store, { weightSources: new Map([['de-dwd-global-cache', 1]]) });
		const w = wnm('m2z');

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.claimedIds.size).toBe(0);
		expect(store.hashes.size).toBe(0);
	});

	// A cache source not listed as a key in a present weight-sources map
	// also resolves to weight 0 -> ignored, same as an unrecognized
	// global-cache label under the old priority-global-cache mechanism.
	test('a cache source not listed in a configured weight-sources map is ignored (weight 0)', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store, { weightSources: new Map([['origin', 1], ['de-dwd-global-cache', 1]]) });
		const w = wnm('m2y', { 'global-cache': 'unknown-global-cache' });

		await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.claimedIds.size).toBe(0);
		expect(store.hashes.size).toBe(0);
	});

	test('nocache=true (cache:false) still downloads when global-cache mode is OFF -- nocache only gates the publish-only branch', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store, { globalCacheMode: false });
		const w = wnm('m2b', { cache: false });

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.workQueue).toHaveLength(1);
		expect(store.releasedClaims).toHaveLength(0);
	});

	test('already-complete short-circuits before even attempting the claim', async () => {
		const store = new FakeStore();
		const deps = baseDeps(store);
		const w = wnm('m3');
		const downloaderId = computeDownloaderId(w);
		store.completeIds.add(downloaderId);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.claimedIds.size).toBe(0); // checkAndClaimDownload's SET branch never reached
		expect(store.hashes.size).toBe(0);
	});

	test('losing the claim race with nocache=false records a wait entry on the SAME hash key pattern', async () => {
		const store = new FakeStore();
		const w = wnm('m4');
		const downloaderId = computeDownloaderId(w);
		store.claimedIds.add(downloaderId); // someone else already won

		const deps = baseDeps(store);
		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.workQueue).toHaveLength(0);
		const hash = store.hashes.get(downloaderId);
		expect(hash!['https://origin.example.org/file.grib2']).toBe('wait');
		expect(hash!['src:https://origin.example.org/file.grib2']).toBe('origin');
	});

	test('losing the claim race with nocache=true (cache:false) drops silently', async () => {
		const store = new FakeStore();
		const w = wnm('m5', { cache: false });
		const downloaderId = computeDownloaderId(w);
		store.claimedIds.add(downloaderId);

		const deps = baseDeps(store);
		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.hashes.size).toBe(0);
	});

	// DELIBERATE DEVIATION from the original, confirmed with the maintainer
	// 2026-09-11 (see override.ts's header comment): a bare
	// wnm.properties.cache === false, with no override match, still
	// republishes the WNM on cache/... (WIS2-Guide-mandatory, still not
	// downloading the data) but no longer also emits the "Data granule
	// not cached" monitoring event -- the maintainer asked for that event removed
	// for this case specifically, having confirmed it WAS faithful to
	// flows.json. See the next test for the override-match case,
	// where the monitor event is unchanged from the original.
	test('winning the claim via a bare cache:false (no override) republishes on cache/... but does NOT emit the monitor event', async () => {
		const store = new FakeStore();
		const w = wnm('m6', { cache: false });
		const pub1 = new FakeMqtt();
		const pub2 = new FakeMqtt();
		const deps = baseDeps(store, { globalCacheMode: true, publishClients: [pub1, pub2] });
		const downloaderId = computeDownloaderId(w);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.workQueue).toHaveLength(0);
		expect(store.hashes.get(downloaderId)?.attempt).toBe('1'); // initAttempt only, no href/wnm/topic fields
		expect(store.hashes.get(downloaderId)?.wnm).toBeUndefined();
		expect(store.releasedClaims).toEqual([downloaderId]);

		expect(pub1.published).toHaveLength(1); // cache-topic republish ONLY -- no monitor event
		expect(pub1.published[0]!.topic).toBe('cache/a/wis2/fr-meteofrance/data/foo');
		const cacheMsg = JSON.parse(pub1.published[0]!.payload);
		expect(cacheMsg.downloader_id).toBeUndefined();
		expect(cacheMsg.properties['global-cache']).toBe('fr-meteofrance');
		expect(cacheMsg.id).toBeUndefined(); // no override match -> uuid_cache was never generated (see override.ts)

		expect(pub2.published).toHaveLength(1);
	});

	test('winning the claim via an override match on a cache:true/absent message publishes AND emits the monitor event -- this GC decided not to cache something the origin wanted cached', async () => {
		const store = new FakeStore();
		const w = wnm('m6z'); // properties.cache absent -> origin wanted it cached
		const pub1 = new FakeMqtt();
		const pub2 = new FakeMqtt();
		const deps = baseDeps(store, {
			globalCacheMode: true,
			publishClients: [pub1, pub2],
			override: [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }],
		});
		const downloaderId = computeDownloaderId(w);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.workQueue).toHaveLength(0);
		expect(store.releasedClaims).toEqual([downloaderId]);

		expect(pub1.published).toHaveLength(2); // cache-topic republish + monitoring event
		expect(pub1.published[0]!.topic).toBe('cache/a/wis2/fr-meteofrance/data/foo');
		const cacheMsg = JSON.parse(pub1.published[0]!.payload);
		expect(typeof cacheMsg.id).toBe('string'); // override match -> uuid_cache was generated (see override.ts)

		// originid is $split(wnmtopic,"/")[3] -- the centre-id segment only, NOT the full topic tail.
		expect(pub1.published[1]!.topic).toBe('monitor/a/wis2/fr-meteofrance');
		const monitorMsg = JSON.parse(pub1.published[1]!.payload);
		expect(monitorMsg.type).toBe('int.wmo.wis.wme.event.item.cache');
		expect(monitorMsg.source).toBe('fr-meteofrance');
		expect(monitorMsg.subject).toBe('fr-meteofrance');
		expect(monitorMsg.data.channel).toBe('origin/a/wis2/fr-meteofrance/data/foo');
		expect(monitorMsg.data.content.title).toBe('Data granule not cached');
		expect(monitorMsg.data.severity).toBe('INFO');

		expect(pub2.published).toHaveLength(2);
	});

	test('no local-broker configured (empty publishClients, 2026-09-14): claim bookkeeping still runs, but nothing is built or published', async () => {
		const store = new FakeStore();
		const w = wnm('m6x', { cache: false });
		// publishClients left at baseDeps' default: [].
		const deps = baseDeps(store, { globalCacheMode: true, override: [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }] });
		const downloaderId = computeDownloaderId(w);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		// Claim bookkeeping is unconditional -- unaffected by whether
		// there's anything to publish to.
		expect(store.hashes.get(downloaderId)?.attempt).toBe('1');
		expect(store.releasedClaims).toEqual([downloaderId]);
		// Nothing to assert on the WNM/monitor payloads themselves -- with
		// no publishClients there's nowhere for them to land, which is
		// exactly the point: buildPublishOnlyMessages is never even called
		// (see processEntry's 'publish-only' case).
	});

	test('"Publish" (Info): a publish-only outcome logs the full republished notification, wnm and monitor included (2026-09-16)', async () => {
		const store = new FakeStore();
		const w = wnm('m6z'); // properties.cache absent -> origin wanted it cached
		const pub1 = new FakeMqtt();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, {
			globalCacheMode: true,
			publishClients: [pub1],
			override: [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }],
			publishLog: logger,
		});
		const downloaderId = computeDownloaderId(w);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(infoCalls).toHaveLength(1);
		const call = infoCalls[0]!;
		expect(call.downloader_id).toBe(downloaderId);
		expect(call.role).toBe('SUBSCRIBER');
		expect(call.topic).toBe('cache/a/wis2/fr-meteofrance/data/foo');
		expect((call.wnm as Wnm).properties['global-cache']).toBe('fr-meteofrance');
		expect((call.wnm as { downloader_id?: string }).downloader_id).toBeUndefined();
		// override matched -> the monitor event is also emitted and logged.
		expect(call.monitorTopic).toBe('monitor/a/wis2/fr-meteofrance');
		expect((call.monitor as { type: string }).type).toBe('int.wmo.wis.wme.event.item.cache');
	});

	test('"Publish" (Info): no monitor event fields when the monitor event isn\'t emitted (bare cache:false, no override)', async () => {
		const store = new FakeStore();
		const w = wnm('m6', { cache: false });
		const pub1 = new FakeMqtt();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { globalCacheMode: true, publishClients: [pub1], publishLog: logger });

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(infoCalls).toHaveLength(1);
		expect(infoCalls[0]!.monitorTopic).toBeUndefined();
		expect(infoCalls[0]!.monitor).toBeUndefined();
	});

	test('"Publish" (Info): not called at all when no local-broker is configured', async () => {
		const store = new FakeStore();
		const w = wnm('m6x', { cache: false });
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { globalCacheMode: true, publishLog: logger }); // publishClients: [] (default)

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(infoCalls).toHaveLength(0);
	});

	test('winning the claim via an override match on a cache:false message publishes the WNM only -- no monitor event, since the origin already said not-cached', async () => {
		const store = new FakeStore();
		const w = wnm('m6y', { cache: false }); // origin ALSO already declared cache:false
		const pub1 = new FakeMqtt();
		const deps = baseDeps(store, {
			globalCacheMode: true,
			publishClients: [pub1],
			override: [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }],
		});
		const downloaderId = computeDownloaderId(w);

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(store.releasedClaims).toEqual([downloaderId]);
		expect(pub1.published).toHaveLength(1); // WNM republish only -- no monitor event
		expect(pub1.published[0]!.topic).toBe('cache/a/wis2/fr-meteofrance/data/foo');
		const cacheMsg = JSON.parse(pub1.published[0]!.payload);
		expect(typeof cacheMsg.id).toBe('string'); // override match -> uuid_cache still generated, even though monitor isn't emitted
	});

	test('a rejecting publish (e.g. a disconnected local-broker client) is logged with explicit "local-broker publish failed" context, but still releases the claim', async () => {
		// Regression test for the 2026-09-11 bug (same class as
		// downloader/finishing.ts's fix, see that file's header): an
		// earlier version of this case rethrew the publish failure,
		// which let runConsumerLoop's generic per-entry catch abort
		// processEntry entirely -- silently skipping the releaseClaim()
		// call below. Since runConsumerLoop advances past this stream
		// entry unconditionally regardless of success/failure, a skipped
		// releaseClaim defeated the exact "don't leave it blocking a
		// future real download" fix the maintainer asked for. A down/reconnecting
		// local broker must never prevent the claim release.
		const store = new FakeStore();
		const w = wnm('m6c');
		const failingClient = {
			subscribe: async () => {},
			unsubscribe: async () => {},
			onMessage: () => {},
			publish: async () => {
				throw new Error('mqtt client not connected (cannot publish to cache/a/wis2/fr-meteofrance/data/foo)');
			},
			end: async () => {},
		};
		const { log, lines } = fakeLog();
		const deps = baseDeps(store, {
			globalCacheMode: true,
			publishClients: [failingClient],
			log,
			override: [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }],
		});

		const topic = 'origin/a/wis2/fr-meteofrance/data/foo';
		await processEntry(entry(topic, w), deps); // must resolve, not reject

		const errorLine = lines.find((l) => l.includes('local-broker publish failed'));
		expect(errorLine).toContain(
			'local-broker publish failed (publish-only outcome for',
		);
		expect(errorLine).toContain(
			'topics cache/a/wis2/fr-meteofrance/data/foo/monitor/a/wis2/fr-meteofrance): mqtt client not connected (cannot publish to cache/a/wis2/fr-meteofrance/data/foo)',
		);

		const downloaderId = computeDownloaderId(w);
		expect(store.releasedClaims).toContain(downloaderId);
	});

	test('a rejecting publish for a bare cache:false (no override, no monitor event) reports only the cache topic, not a stray "/monitor/..."', async () => {
		const store = new FakeStore();
		const w = wnm('m6d', { cache: false });
		const failingClient = {
			subscribe: async () => {},
			unsubscribe: async () => {},
			onMessage: () => {},
			publish: async () => {
				throw new Error('mqtt client not connected (cannot publish to cache/a/wis2/fr-meteofrance/data/foo)');
			},
			end: async () => {},
		};
		const { log, lines } = fakeLog();
		const deps = baseDeps(store, { globalCacheMode: true, publishClients: [failingClient], log });

		const topic = 'origin/a/wis2/fr-meteofrance/data/foo';
		await processEntry(entry(topic, w), deps); // must resolve, not reject

		const errorLine = lines.find((l) => l.includes('local-broker publish failed'));
		expect(errorLine).toContain(
			'topics cache/a/wis2/fr-meteofrance/data/foo): mqtt client not connected (cannot publish to cache/a/wis2/fr-meteofrance/data/foo)',
		);
		expect(errorLine).not.toContain('/monitor/a/wis2/');

		const downloaderId = computeDownloaderId(w);
		expect(store.releasedClaims).toContain(downloaderId);
	});

	test('an override match stamps the republish/monitoring ids from override.ts and sets the reason', async () => {
		const store = new FakeStore();
		const w = wnm('m6b');
		const pub1 = new FakeMqtt();
		const deps = baseDeps(store, {
			globalCacheMode: true,
			publishClients: [pub1],
			override: [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }],
		});

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

		const cacheMsg = JSON.parse(pub1.published[0]!.payload);
		expect(typeof cacheMsg.id).toBe('string');
		const monitorMsg = JSON.parse(pub1.published[1]!.payload);
		expect(typeof monitorMsg.id).toBe('string');
		expect(monitorMsg.data.content.description).toMatch(/topic matches/);
	});

	// Replaces the old static-priority stagger test: a cache classification
	// now draws a delay from order-links.ts's computeDelaySeconds (an
	// exponential draw scaled by weight-delay-seconds / this candidate's
	// weight), with `random` injected here for a deterministic result.
	test('a cache classification is delayed by the weighted formula before the claim race', async () => {
		const store = new FakeStore();
		const sleeps: number[] = [];
		const w: Wnm = { ...wnm('m7'), properties: { ...wnm('m7').properties, 'global-cache': 'gb2-global-cache' } };
		const deps = baseDeps(store, {
			weightSources: new Map([['gb2-global-cache', 2]]),
			weightDelaySeconds: 2,
			random: () => Math.exp(-1), // -ln(e^-1) = 1
			sleep: async (ms) => void sleeps.push(ms),
		});

		await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(sleeps).toEqual([1000]); // -ln(random) * (weightDelaySeconds / weight) = 1 * (2/2) = 1s
		expect(store.workQueue).toHaveLength(1); // still proceeds to a normal claim afterwards
	});

	// weightDelayMaxSeconds (2026-09-20, see order-links.ts's
	// computeDelaySeconds doc comment for the production incident): the
	// hard cap must actually reach processEntry's sleep call, not just
	// exist in the formula.
	test('weightDelayMaxSeconds caps the delay actually slept, even when the raw formula would be far larger', async () => {
		const store = new FakeStore();
		const sleeps: number[] = [];
		const w: Wnm = { ...wnm('m7y'), properties: { ...wnm('m7y').properties, 'global-cache': 'low-weight-global-cache' } };
		const deps = baseDeps(store, {
			weightSources: new Map([['low-weight-global-cache', 0.2]]),
			weightDelaySeconds: 10,
			weightDelayMaxSeconds: 120,
			random: () => 0.0001, // -ln(0.0001) * (10/0.2) ≈ 460.5s uncapped -- far past the 120s cap
			sleep: async (ms) => void sleeps.push(ms),
		});

		await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(sleeps).toEqual([120000]); // clipped to exactly the 120s cap, in milliseconds
		expect(store.workQueue).toHaveLength(1); // still proceeds to a normal claim afterwards
	});

	// weight 0 (e.g. a source explicitly zeroed out, or omitted from a
	// configured weight-sources map) never reaches computeDelaySeconds at
	// all -- classifyTopic itself resolves it straight to 'ignore'.
	test('a weight-0 cache source is ignored outright, never delayed or claimed', async () => {
		const store = new FakeStore();
		const sleeps: number[] = [];
		const w: Wnm = { ...wnm('m7z'), properties: { ...wnm('m7z').properties, 'global-cache': 'zeroed-global-cache' } };
		const deps = baseDeps(store, {
			weightSources: new Map([['zeroed-global-cache', 0]]),
			weightDelaySeconds: 5,
			sleep: async (ms) => void sleeps.push(ms),
		});

		await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', w), deps);

		expect(sleeps).toHaveLength(0);
		expect(store.workQueue).toHaveLength(0);
		expect(store.claimedIds.size).toBe(0);
	});

	// "Decision" (Debug): added 2026-09-13 so global.log.level/.to actually
	// captures, per notification, what SUBSCRIBER decided -- see
	// ConsumerDeps.decisionLog's own doc comment for why this didn't
	// already exist in file-routed form, and for why this is DEBUG (a
	// new addition follows the maintainer's info/warn/debug policy from
	// scratch, unlike a ported call site) rather than info.
	describe('decisionLog', () => {
		test('a "download" action logs downloaderId/dataId/wnmId/topic/pubtime/href/action', async () => {
			const store = new FakeStore();
			const { logger, debugCalls } = fakeReceivedLogger();
			const deps = baseDeps(store, { decisionLog: logger });
			const w = wnm('d1');
			const downloaderId = computeDownloaderId(w);

			await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

			expect(debugCalls).toEqual([
				{
					downloader_id: downloaderId,
					data_id: 'data-d1',
					wnm_id: 'd1',
					topic: 'origin/a/wis2/fr-meteofrance/data/foo',
					pubtime: '2026-01-01T00:00:00Z',
					href: 'https://origin.example.org/file.grib2',
					action: 'download',
				},
			]);
		});

		test('a "wait" action (lost the claim race) logs action: wait', async () => {
			const store = new FakeStore();
			const w = wnm('d2');
			const downloaderId = computeDownloaderId(w);
			store.claimedIds.add(downloaderId);
			const { logger, debugCalls } = fakeReceivedLogger();
			const deps = baseDeps(store, { decisionLog: logger });

			await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

			expect(debugCalls).toEqual([
				{
					downloader_id: downloaderId,
					data_id: 'data-d2',
					wnm_id: 'd2',
					topic: 'origin/a/wis2/fr-meteofrance/data/foo',
					pubtime: '2026-01-01T00:00:00Z',
					href: 'https://origin.example.org/file.grib2',
					action: 'wait',
				},
			]);
		});

		test('a "drop" action (lost the claim race, nocache) still logs -- otherwise this outcome leaves no trace anywhere', async () => {
			const store = new FakeStore();
			const w = wnm('d3', { cache: false });
			const downloaderId = computeDownloaderId(w);
			store.claimedIds.add(downloaderId);
			const { logger, debugCalls } = fakeReceivedLogger();
			const deps = baseDeps(store, { decisionLog: logger });

			await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

			expect(debugCalls).toEqual([
				{
					downloader_id: downloaderId,
					data_id: 'data-d3',
					wnm_id: 'd3',
					topic: 'origin/a/wis2/fr-meteofrance/data/foo',
					pubtime: '2026-01-01T00:00:00Z',
					href: 'https://origin.example.org/file.grib2',
					action: 'drop',
				},
			]);
		});

		test('an "already-complete" action logs before short-circuiting', async () => {
			const store = new FakeStore();
			const w = wnm('d4');
			const downloaderId = computeDownloaderId(w);
			store.completeIds.add(downloaderId);
			const { logger, debugCalls } = fakeReceivedLogger();
			const deps = baseDeps(store, { decisionLog: logger });

			await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', w), deps);

			expect(debugCalls).toEqual([
				{
					downloader_id: downloaderId,
					data_id: 'data-d4',
					wnm_id: 'd4',
					topic: 'origin/a/wis2/fr-meteofrance/data/foo',
					pubtime: '2026-01-01T00:00:00Z',
					href: 'https://origin.example.org/file.grib2',
					action: 'already-complete',
				},
			]);
		});

		// 2026-09-20: this outcome used to leave NO trace here at all -- see
		// ConsumerDeps.decisionLog's own doc comment for why that changed
		// (the maintainer chasing still-missing data_id after the
		// loop-blocking/hard-cap fixes). It now logs before downloaderId is
		// ever computed, since an ignored message never gets one.
		test('an "ignore"-classified message now logs dataId/wnmId/topic/action/reason (used to log nothing)', async () => {
			const store = new FakeStore();
			const { logger, debugCalls } = fakeReceivedLogger();
			const deps = baseDeps(store, { decisionLog: logger });

			await processEntry(entry('metadata/a/wis2/fr-meteofrance/metadata/foo', wnm('d5')), deps);

			expect(debugCalls).toEqual([
				{
					data_id: 'data-d5',
					wnm_id: 'd5',
					topic: 'metadata/a/wis2/fr-meteofrance/metadata/foo',
					pubtime: '2026-01-01T00:00:00Z',
					action: 'ignore',
					reason: 'topic matches neither origin/a/wis2 nor cache/a/wis2',
				},
			]);
		});
	});
});

// Origin-topic data_id lineage check -- see lineage.ts's header and
// ConsumerDeps.duplicateLog's doc comment. Regression coverage for
// the real ca-eccc-msc case the maintainer found via their separate
// "Sensor Global Cache" tool: an origin republishing the same
// data_id at the same (or non-newer) pubtime with rel=canonical,
// which computeDownloaderId's own pubtime-in-the-key formula fails
// to catch on its own.
describe('lineage (origin-topic data_id duplicate detection)', () => {
	const originTopic = 'origin/a/wis2/fr-meteofrance/data/foo';

	function wnmWithLinks(id: string, dataId: string, pubtime: string, rel: 'canonical' | 'update'): Wnm {
		return { id, links: [{ rel, href: 'https://origin.example.org/file.grib2' }], properties: { pubtime, data_id: dataId } };
	}

	test('the first message for a data_id is processed normally, not dropped', async () => {
		const store = new FakeStore();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { duplicateLog: logger });
		const w = wnmWithLinks('l1', 'data-l1', '2026-01-01T00:00:00Z', 'canonical');

		await processEntry(entry(originTopic, w), deps);

		expect(infoCalls).toHaveLength(0);
		expect(store.workQueue).toHaveLength(1);
	});

	test('a repeat: same data_id, same pubtime, rel=canonical both times -> silently dropped, logged to duplicateLog', async () => {
		const store = new FakeStore();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { duplicateLog: logger });
		const first = wnmWithLinks('l2a', 'data-l2', '2026-01-01T00:00:00Z', 'canonical');
		const second = wnmWithLinks('l2b', 'data-l2', '2026-01-01T00:00:00Z', 'canonical');

		await processEntry(entry(originTopic, first, '1-0'), deps);
		await processEntry(entry(originTopic, second, '1-1'), deps);

		expect(store.workQueue).toHaveLength(1); // only the first ever reached the claim/download logic
		expect(infoCalls).toHaveLength(1);
		expect(infoCalls[0]).toEqual({
			topic: originTopic,
			originCentreId: 'fr-meteofrance',
			data_id: 'data-l2',
			wnm_id: 'l2b',
			pubtime: '2026-01-01T00:00:00Z',
			reason: 'pubtime is not newer than a previously seen publish for this data_id',
		});
	});

	test('a lineage duplicate also gets a Decision line (action: duplicate) so every parsed entry ends with exactly one', async () => {
		const store = new FakeStore();
		const { logger: decisionLogger, debugCalls } = fakeReceivedLogger();
		const deps = baseDeps(store, { decisionLog: decisionLogger });
		const first = wnmWithLinks('l2a', 'data-l2', '2026-01-01T00:00:00Z', 'canonical');
		const second = wnmWithLinks('l2b', 'data-l2', '2026-01-01T00:00:00Z', 'canonical');

		await processEntry(entry(originTopic, first, '1-0'), deps);
		await processEntry(entry(originTopic, second, '1-1'), deps);

		expect(debugCalls).toHaveLength(2);
		expect(debugCalls[0]!.action).toBe('download');
		expect(debugCalls[1]).toEqual({
			data_id: 'data-l2',
			wnm_id: 'l2b',
			topic: originTopic,
			pubtime: '2026-01-01T00:00:00Z',
			action: 'duplicate',
			reason: 'pubtime is not newer than a previously seen publish for this data_id',
		});
	});

	test('a repeat with a NEWER pubtime but still rel=canonical -> still a duplicate', async () => {
		const store = new FakeStore();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { duplicateLog: logger });
		const first = wnmWithLinks('l3a', 'data-l3', '2026-01-01T00:00:00Z', 'canonical');
		const second = wnmWithLinks('l3b', 'data-l3', '2026-01-02T00:00:00Z', 'canonical');

		await processEntry(entry(originTopic, first, '1-0'), deps);
		await processEntry(entry(originTopic, second, '1-1'), deps);

		expect(store.workQueue).toHaveLength(1);
		expect(infoCalls).toHaveLength(1);
		expect(infoCalls[0]!.reason).toMatch(/rel is not "update"/);
	});

	test('a repeat with a NEWER pubtime AND rel=update -> accepted as a legitimate update, not dropped', async () => {
		const store = new FakeStore();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { duplicateLog: logger });
		const first = wnmWithLinks('l4a', 'data-l4', '2026-01-01T00:00:00Z', 'canonical');
		const second = wnmWithLinks('l4b', 'data-l4', '2026-01-02T00:00:00Z', 'update');

		await processEntry(entry(originTopic, first, '1-0'), deps);
		await processEntry(entry(originTopic, second, '1-1'), deps);

		expect(infoCalls).toHaveLength(0);
		expect(store.workQueue).toHaveLength(2); // both processed through to the normal claim/download path
	});

	// The maintainer's explicit scope clarification: "It is normal to
	// received multiple identical data_id and same pubtime coming from
	// the various GC. So these are not duplicates!" -- two DIFFERENT
	// Global Caches relaying the exact same origin publish must never
	// be flagged against each other, however many of them there are.
	// (A single GC repeating ITS OWN publish is a separate case --
	// covered by the "misbehaving Global Cache" describe block below.)
	test('cache-topic traffic with identical data_id+pubtime from DIFFERENT relays is never flagged against each other', async () => {
		const store = new FakeStore();
		const { logger, infoCalls } = fakeInfoLogger();
		const deps = baseDeps(store, { duplicateLog: logger });
		const fromA = { ...wnmWithLinks('c1a', 'data-c1', '2026-01-01T00:00:00Z', 'canonical'), properties: { pubtime: '2026-01-01T00:00:00Z', data_id: 'data-c1', 'global-cache': 'gc-a-global-cache' } };
		const fromB = { ...wnmWithLinks('c1b', 'data-c1', '2026-01-01T00:00:00Z', 'canonical'), properties: { pubtime: '2026-01-01T00:00:00Z', data_id: 'data-c1', 'global-cache': 'gc-b-global-cache' } };

		await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', fromA, '1-0'), deps);
		await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', fromB, '1-1'), deps);

		expect(infoCalls).toHaveLength(0); // neither GC's publish counts as "prior history" for the other
		expect(store.lineage.size).toBe(0); // the origin-scoped history is untouched by cache-topic traffic
		expect(store.globalCacheLineage.size).toBe(2); // but each GC DOES get its own recorded history
	});

	// Added 2026-09-17 at the maintainer's explicit follow-up request:
	// a single Global Cache repeating ITS OWN publication of a data_id
	// without rel=update ("if a GC is pushing multiple times the same
	// data_id, same pubtime and no rel=update this it is a duplicate" /
	// "if a Global Cache goes crazy, it must be controlled...").
	describe('a single Global Cache repeating its own publication', () => {
		function cacheWnm(id: string, dataId: string, pubtime: string, globalCache: string, rel: 'canonical' | 'update'): Wnm {
			return { id, links: [{ rel, href: 'https://origin.example.org/file.grib2' }], properties: { pubtime, data_id: dataId, 'global-cache': globalCache } };
		}

		test('same data_id, same pubtime, rel=canonical both times, from the SAME GC -> dropped, logged with the globalCache label', async () => {
			const store = new FakeStore();
			const { logger, infoCalls } = fakeInfoLogger();
			const deps = baseDeps(store, { duplicateLog: logger });
			const first = cacheWnm('g1a', 'data-g1', '2026-01-01T00:00:00Z', 'gc-a-global-cache', 'canonical');
			const second = cacheWnm('g1b', 'data-g1', '2026-01-01T00:00:00Z', 'gc-a-global-cache', 'canonical');

			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', first, '1-0'), deps);
			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', second, '1-1'), deps);

			expect(infoCalls).toHaveLength(1);
			expect(infoCalls[0]).toEqual({
				topic: 'cache/a/wis2/fr-meteofrance/data/foo',
				data_id: 'data-g1',
				wnm_id: 'g1b',
				pubtime: '2026-01-01T00:00:00Z',
				reason: 'pubtime is not newer than a previously seen publish for this data_id',
				globalCache: 'gc-a-global-cache',
			});
		});

		test('a newer pubtime but still rel=canonical, from the SAME GC -> still a duplicate', async () => {
			const store = new FakeStore();
			const { logger, infoCalls } = fakeInfoLogger();
			const deps = baseDeps(store, { duplicateLog: logger });
			const first = cacheWnm('g2a', 'data-g2', '2026-01-01T00:00:00Z', 'gc-a-global-cache', 'canonical');
			const second = cacheWnm('g2b', 'data-g2', '2026-01-02T00:00:00Z', 'gc-a-global-cache', 'canonical');

			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', first, '1-0'), deps);
			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', second, '1-1'), deps);

			expect(infoCalls).toHaveLength(1);
			expect(infoCalls[0]!.reason).toMatch(/rel is not "update"/);
		});

		test('a newer pubtime WITH rel=update, from the SAME GC -> accepted, not dropped', async () => {
			const store = new FakeStore();
			const { logger, infoCalls } = fakeInfoLogger();
			const deps = baseDeps(store, { duplicateLog: logger });
			const first = cacheWnm('g3a', 'data-g3', '2026-01-01T00:00:00Z', 'gc-a-global-cache', 'canonical');
			const second = cacheWnm('g3b', 'data-g3', '2026-01-02T00:00:00Z', 'gc-a-global-cache', 'update');

			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', first, '1-0'), deps);
			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', second, '1-1'), deps);

			expect(infoCalls).toHaveLength(0);
		});

		test('applies regardless of weight-sources -- default weight (unconfigured) races the same as an explicit weight', async () => {
			const store = new FakeStore();
			const { logger, infoCalls } = fakeInfoLogger();
			const deps = baseDeps(store, { duplicateLog: logger }); // weightSources: undefined (default weight 1 for every source)
			const first = cacheWnm('g4a', 'data-g4', '2026-01-01T00:00:00Z', 'gc-a-global-cache', 'canonical');
			const second = cacheWnm('g4b', 'data-g4', '2026-01-01T00:00:00Z', 'gc-a-global-cache', 'canonical');

			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', first, '1-0'), deps);
			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', second, '1-1'), deps);

			expect(infoCalls).toHaveLength(1);
		});

		test('a cache-topic message with no "global-cache" label at all is skipped -- nothing to key the history on', async () => {
			const store = new FakeStore();
			const { logger, infoCalls } = fakeInfoLogger();
			const deps = baseDeps(store, { duplicateLog: logger });
			const noLabel: Wnm = { id: 'g5', links: [{ rel: 'canonical', href: 'https://origin.example.org/file.grib2' }], properties: { pubtime: '2026-01-01T00:00:00Z', data_id: 'data-g5' } };

			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', noLabel), deps);
			await processEntry(entry('cache/a/wis2/fr-meteofrance/data/foo', noLabel), deps);

			expect(infoCalls).toHaveLength(0);
			expect(store.globalCacheLineage.size).toBe(0);
		});
	});
});

describe('processEntry: live override (ADR 0015)', () => {
	test('override as a getter is read for each entry', async () => {
		const store = new FakeStore();
		let rules: { topic: string }[] = [];
		const deps = baseDeps(store, { globalCacheMode: true, override: () => rules });

		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/foo', wnm('ov-1'), '1-0'), deps);
		expect(store.workQueue).toHaveLength(1);

		rules = [{ topic: 'origin/a/wis2/fr-meteofrance/data/#' }];
		await processEntry(entry('origin/a/wis2/fr-meteofrance/data/bar', wnm('ov-2'), '2-0'), deps);
		expect(store.workQueue).toHaveLength(1); // publish-only, not queued for download
	});
});

describe('runConsumerLoop', () => {
	test('halted: no raw-stream read until back to run, then resumes', async () => {
		const store = new FakeStore();
		let reads = 0;
		store.readRawMessages = async () => {
			reads++;
			await new Promise((r) => setTimeout(r, 2));
			return [];
		};
		let halted = true;
		const ac = new AbortController();
		const deps = baseDeps(store, { halted: () => halted, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
		const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 5, 10);

		await new Promise((r) => setTimeout(r, 40));
		expect(reads).toBe(0);
		halted = false;
		await new Promise((r) => setTimeout(r, 40));
		ac.abort();
		await loopPromise;
		expect(reads).toBeGreaterThan(0);
	});

	test('processes entries from the store and stops once the signal is aborted', async () => {
		const store = new FakeStore();
		const w = wnm('loop-1');
		const entries: RawStreamEntry[] = [entry('origin/a/wis2/fr-meteofrance/data/foo', w, '5-0')];
		let reads = 0;
		store.readRawMessages = async (_queue, _lastId, _count) => {
			reads++;
			if (reads === 1) return entries;
			// A real (small) delay so this fake behaves like a live Redis call
			// that yields to the event loop -- without it the loop can spin
			// fast enough on synchronously-resolved promises to starve the
			// test's own setTimeout below, and never see the abort.
			await new Promise((r) => setTimeout(r, 5));
			return [];
		};

		const ac = new AbortController();
		const deps = baseDeps(store);
		const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10);

		// Give the loop a couple of ticks to consume the one batch, then stop it.
		await new Promise((r) => setTimeout(r, 50));
		ac.abort();
		await loopPromise;

		expect(store.workQueue).toHaveLength(1);
		expect(reads).toBeGreaterThanOrEqual(1);
	});

	test('entries missing topic or payload are skipped without calling processEntry', async () => {
		const store = new FakeStore();
		let calls = 0;
		store.readRawMessages = async () => {
			calls++;
			if (calls === 1) return [{ id: '1-0', topic: '', payload: '' }];
			await new Promise((r) => setTimeout(r, 5));
			return [];
		};

		const ac = new AbortController();
		const deps = baseDeps(store);
		const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10);
		await new Promise((r) => setTimeout(r, 30));
		ac.abort();
		await loopPromise;

		expect(store.hashes.size).toBe(0);
	});

	test('a batch is processed CONCURRENTLY -- a delayed (weighted) entry must not delay unrelated entries behind it', async () => {
		// Regression test for the 2026-09-11 bug (see runConsumerLoop's
		// own doc comment): a literal `for (const entry of entries) {
		// await processEntry(...); }` port would have awaited a
		// heavily-delayed entry's full computeDelaySeconds() sleep to
		// completion before even STARTING any other entry later in the
		// same batch of up to 500 -- the real original (mqtt-in dispatching
		// each message independently) never serializes unrelated messages
		// behind one another like that.
		const staggeredWnm = wnm('stag-1', { 'global-cache': 'other-centre-global-cache' });
		const staggeredEntry = entry('cache/a/wis2/other-centre/data/foo', staggeredWnm, '1-0');
		const fastEntry = entry('origin/a/wis2/fr-meteofrance/data/bar', wnm('fast-1'), '2-0');

		const store = new FakeStore();
		let reads = 0;
		store.readRawMessages = async () => {
			reads++;
			if (reads === 1) return [staggeredEntry, fastEntry];
			await new Promise((r) => setTimeout(r, 5));
			return [];
		};

		let fastClaimedAt: number | null = null;
		const originalCheckAndClaim = store.checkAndClaimDownload.bind(store);
		store.checkAndClaimDownload = async (downloaderId: string, ttlSeconds: number) => {
			if (downloaderId.includes('fast-1')) fastClaimedAt = Date.now();
			return originalCheckAndClaim(downloaderId, ttlSeconds);
		};

		const startedAt = Date.now();
		// origin's weight (1000) is far larger than the cache source's (1),
		// so origin's nominal delay is ~1ms and the cache source's is ~1s;
		// the sleep override then scales BOTH down 20x so the test stays
		// fast while still proving genuine concurrency, not just a short
		// delay for everyone.
		const deps = baseDeps(store, {
			weightSources: new Map([
				['origin', 1000],
				['other-centre-global-cache', 1],
			]),
			weightDelaySeconds: 1,
			random: () => Math.exp(-1), // -ln(e^-1) = 1, so delaySeconds = weightDelaySeconds / weight
			sleep: (ms: number) => new Promise((r) => setTimeout(r, ms / 20)),
		});

		const ac = new AbortController();
		const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10);
		await new Promise((r) => setTimeout(r, 80));
		ac.abort();
		await loopPromise;

		expect(fastClaimedAt).not.toBeNull();
		expect(fastClaimedAt! - startedAt).toBeLessThan(40); // the fast (origin) entry claimed almost immediately, NOT after the delayed entry's ~50ms (1000ms/20) sleep
		expect(store.workQueue.some((j) => j.downloaderId.includes('fast-1'))).toBe(true);
		expect(store.workQueue.some((j) => j.downloaderId.includes('stag-1'))).toBe(true); // the delayed entry still completes, just later
	});

	// Regression test for the 2026-09-20 production incident (see
	// runConsumerLoop's own doc comment): the OLD loop awaited
	// Promise.allSettled() over the WHOLE current batch -- including every
	// entry's computeDelaySeconds sleep -- before calling readRawMessages()
	// again at all. A batch dominated by a low-weight, long-mean-delay
	// source (a real deployment saw an effective ~40s mean, unbounded tail)
	// therefore held up reading of every LATER batch too, not just other
	// entries within the same one -- collapsing throughput for every
	// source, not just the slow one. This is distinct from the
	// "processed CONCURRENTLY" test above, which only proves concurrency
	// WITHIN one batch; this one proves a slow entry in an EARLIER batch
	// can never hold up a fast entry in a LATER one.
	test('a slow entry in an EARLIER batch never delays reading/processing a LATER batch (2026-09-20 regression)', async () => {
		const slowEntry = entry('cache/a/wis2/slow-centre/data/foo', wnm('slow-1', { 'global-cache': 'slow-global-cache' }), '1-0');
		const fastEntry = entry('origin/a/wis2/fr-meteofrance/data/bar', wnm('fast-2'), '2-0');

		const store = new FakeStore();
		let reads = 0;
		store.readRawMessages = async () => {
			reads++;
			if (reads === 1) return [slowEntry];
			if (reads === 2) return [fastEntry];
			await new Promise((r) => setTimeout(r, 5));
			return [];
		};

		let fastClaimedAt: number | null = null;
		let slowClaimedAt: number | null = null;
		const originalCheckAndClaim = store.checkAndClaimDownload.bind(store);
		store.checkAndClaimDownload = async (downloaderId: string, ttlSeconds: number) => {
			if (downloaderId.includes('fast-2')) fastClaimedAt = Date.now();
			if (downloaderId.includes('slow-1')) slowClaimedAt = Date.now();
			return originalCheckAndClaim(downloaderId, ttlSeconds);
		};

		const startedAt = Date.now();
		const deps = baseDeps(store, {
			// origin's weight (100000) is vastly larger than the cache
			// source's (1), so origin's nominal delay is ~microseconds and
			// the cache source's is ~2s -- the sleep override then scales
			// the cache source's delay down 20x (to ~100ms) so the test
			// stays fast while still being clearly "still in flight" when
			// the second batch is read.
			weightSources: new Map([
				['origin', 100000],
				['slow-global-cache', 1],
			]),
			weightDelaySeconds: 2,
			random: () => Math.exp(-1), // -ln(e^-1) = 1, so delaySeconds = weightDelaySeconds / weight
			sleep: (ms: number) => new Promise((r) => setTimeout(r, ms / 20)),
		});

		const ac = new AbortController();
		const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10);
		await new Promise((r) => setTimeout(r, 150));
		ac.abort();
		await loopPromise;

		expect(fastClaimedAt).not.toBeNull();
		expect(slowClaimedAt).not.toBeNull();
		// The fast entry (second batch) claims almost immediately -- well
		// before the slow entry (first batch, still mid-delay) does --
		// proving the loop read and processed batch 2 without waiting for
		// batch 1 to finish.
		expect(fastClaimedAt!).toBeLessThan(slowClaimedAt!);
		expect(fastClaimedAt! - startedAt).toBeLessThan(40);
	});

	// maxInFlight is a safety net against the OPPOSITE failure mode: with
	// reading now fully decoupled from processing, a sustained firehose
	// feeding a long-mean-delay source could otherwise queue an unbounded
	// number of concurrently-sleeping entries (and, once each wakes, an
	// unbounded number of concurrent Redis calls). It throttles READING
	// only -- already-dispatched entries are never paused or cancelled.
	test('maxInFlight backpressure: holds off reading further batches once the cap is hit, resumes once entries finish', async () => {
		const store = new FakeStore();
		const held = entry('origin/a/wis2/fr-meteofrance/data/a', wnm('bp-1'), '1-0');
		let reads = 0;
		store.readRawMessages = async () => {
			reads++;
			if (reads === 1) return [held];
			await new Promise((r) => setTimeout(r, 5));
			return [];
		};

		// Holds the one in-flight entry's claim (and thus processEntry
		// itself) open until the test explicitly releases it -- decoupled
		// from deps.sleep, which the loop's own backpressure poll also
		// uses, so the two concerns don't interfere with each other.
		let releaseClaim: (() => void) | undefined;
		const claimGate = new Promise<void>((resolve) => {
			releaseClaim = resolve;
		});
		const originalCheckAndClaim = store.checkAndClaimDownload.bind(store);
		store.checkAndClaimDownload = async (downloaderId: string, ttlSeconds: number) => {
			await claimGate;
			return originalCheckAndClaim(downloaderId, ttlSeconds);
		};

		// The backpressure branch below relies on deps.sleep actually
		// yielding real wall-clock time -- baseDeps' default no-op sleep
		// would make it spin as a tight, never-yielding microtask loop
		// (await-ing an already-resolved promise forever), which starves
		// the event loop's macrotask queue and can hang the whole test
		// runner rather than just this test. A real (small) delay avoids
		// that, matching how production's defaultSleep (a real setTimeout)
		// behaves.
		const deps = baseDeps(store, { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) });
		const ac = new AbortController();
		const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 1); // maxInFlight=1

		await new Promise((r) => setTimeout(r, 30));
		expect(reads).toBe(1); // held at 1: the single in-flight entry hasn't finished, and the cap is 1

		releaseClaim!();
		await new Promise((r) => setTimeout(r, 30));
		expect(reads).toBeGreaterThan(1); // cap released once the entry finished -- reading resumes

		ac.abort();
		await loopPromise;
	});

	// 2026-09-21 -- see runConsumerLoop's own "RAW-STREAM LAG DETECTION"
	// doc comment for the live incident these back. All four tests pass
	// a small healthCheckIntervalMs (10ms) and a real setTimeout-based
	// sleep, same reasoning as every other runConsumerLoop test above:
	// a no-op sleep can starve the event loop and hang the test runner.
	describe('raw-stream health check', () => {
		test('trims the raw stream every tick to lastId minus the margin, and DEBUG-logs the post-trim size unconditionally', async () => {
			const store = new FakeStore();
			let pending: RawStreamEntry[] = [entry('origin/a/wis2/fr-meteofrance/data/foo', wnm('trim-1'), '1000000-0')];
			store.readRawMessages = async () => {
				const batch = pending;
				pending = [];
				if (batch.length > 0) return batch;
				await new Promise((r) => setTimeout(r, 5));
				return [];
			};
			const trimCalls: { queue: string; cutoffId: string }[] = [];
			store.trimRawStreamBefore = async (queue, cutoffId) => {
				trimCalls.push({ queue, cutoffId });
				return 0;
			};
			store.getRawStreamLength = async () => 42;

			const debugCalls: Record<string, unknown>[] = [];
			const redisLog: SourceLogger = { warn: () => {}, info: () => {}, debug: (d) => debugCalls.push(d) };

			const deps = baseDeps(store, {
				sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
				now: () => new Date(),
				redisLog,
				rawStreamTrimMarginMs: 60_000, // 1 minute, for a round cutoff below
			});

			const ac = new AbortController();
			const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 5000, 10);

			await new Promise((r) => setTimeout(r, 30)); // the one entry is read; lastId becomes "1000000-0"
			expect(trimCalls.length).toBeGreaterThan(0);
			expect(trimCalls[0]).toMatchObject({ queue: 'q1', cutoffId: '940000-0' }); // 1000000 - 60000

			expect(debugCalls.length).toBeGreaterThan(0);
			expect(debugCalls[0]).toMatchObject({ queue: 'q1', length: 42, event: 'raw-stream-trimmed' });

			ac.abort();
			await loopPromise;
		});

		test('INFO-logs every tick the post-trim size is still at/above rawStreamWarnAtLength, silent below it -- no once-per-episode dedup', async () => {
			const store = new FakeStore();
			store.readRawMessages = async () => {
				await new Promise((r) => setTimeout(r, 5));
				return [];
			};
			let simulatedLength = 50;
			store.getRawStreamLength = async () => simulatedLength;

			const infoCalls: Record<string, unknown>[] = [];
			const redisLog: SourceLogger = { warn: () => {}, info: (d) => infoCalls.push(d), debug: () => {} };

			const deps = baseDeps(store, {
				sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
				now: () => new Date(),
				redisLog,
				rawStreamTrimMarginMs: 60_000,
				rawStreamWarnAtLength: 100,
			});

			const ac = new AbortController();
			const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 5000, 10);

			await new Promise((r) => setTimeout(r, 30));
			expect(infoCalls).toHaveLength(0); // below threshold so far

			simulatedLength = 150;
			await new Promise((r) => setTimeout(r, 35)); // several ticks while it stays above threshold
			expect(infoCalls.length).toBeGreaterThan(1); // logged repeatedly, not just once -- no dedup
			for (const c of infoCalls) expect(c).toMatchObject({ queue: 'q1', length: 150, warnAtLength: 100, event: 'raw-stream-near-cap' });

			simulatedLength = 20;
			const countAtDrop = infoCalls.length;
			await new Promise((r) => setTimeout(r, 30));
			expect(infoCalls.length).toBe(countAtDrop); // no more once it's back below threshold

			ac.abort();
			await loopPromise;
		});

		// The false positive this guards against: a freshly-started consumer
		// at lastId="0-0" against an already-populated, long-lived stream
		// will ALWAYS see an oldest-surviving-entry newer than "0-0" -- that
		// is ordinary history MAXLEN trimmed long before this run even
		// started, not a loss this run's consumer caused or is responsible
		// for. See runConsumerLoop's own doc comment.
		test('never flags loss while lastId is still startId (cold-start guard)', async () => {
			const store = new FakeStore();
			store.readRawMessages = async () => {
				await new Promise((r) => setTimeout(r, 5));
				return [];
			};
			store.getRawStreamOldestId = async () => '999999999999-0'; // "ahead" of "0-0", always

			const warnCalls: Record<string, unknown>[] = [];
			const redisLog: SourceLogger = { warn: (d) => warnCalls.push(d), info: () => {}, debug: () => {} };

			const deps = baseDeps(store, {
				sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
				now: () => new Date(),
				redisLog,
				rawStreamTrimMarginMs: 60_000,
				rawStreamWarnAtLength: 1_000_000, // never trips the other signal in this test
			});

			const ac = new AbortController();
			const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 5000, 10);
			await new Promise((r) => setTimeout(r, 50)); // several health-check windows
			ac.abort();
			await loopPromise;

			expect(warnCalls).toHaveLength(0);
		});

		test('flags confirmed loss once lastId has advanced and the trim horizon overtakes it, clears once lastId catches back up', async () => {
			const store = new FakeStore();
			let pending: RawStreamEntry[] = [entry('origin/a/wis2/fr-meteofrance/data/foo', wnm('loop-health-1'), '10-0')];
			store.readRawMessages = async () => {
				const batch = pending;
				pending = [];
				if (batch.length > 0) return batch;
				await new Promise((r) => setTimeout(r, 5));
				return [];
			};
			let oldestId = '5-0'; // behind lastId once it becomes "10-0" -- no loss yet
			store.getRawStreamOldestId = async () => oldestId;

			const warnCalls: Record<string, unknown>[] = [];
			const infoCalls: Record<string, unknown>[] = [];
			const redisLog: SourceLogger = { warn: (d) => warnCalls.push(d), info: (d) => infoCalls.push(d), debug: () => {} };

			const deps = baseDeps(store, {
				sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
				now: () => new Date(),
				redisLog,
				rawStreamTrimMarginMs: 60_000,
				rawStreamWarnAtLength: 1_000_000,
			});

			const ac = new AbortController();
			const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 5000, 10);

			await new Promise((r) => setTimeout(r, 40)); // the one entry is read; lastId becomes "10-0"
			expect(warnCalls).toHaveLength(0); // oldestId (5-0) is still behind lastId (10-0) -- no loss

			oldestId = '20-0'; // now newer than lastId "10-0" -- everything between was trimmed unread
			await new Promise((r) => setTimeout(r, 30));
			expect(warnCalls).toHaveLength(1);
			expect(warnCalls[0]).toMatchObject({ queue: 'q1', lastId: '10-0', oldestSurvivingId: '20-0', event: 'raw-stream-entries-trimmed-unread' });

			oldestId = '1-0'; // recovers
			await new Promise((r) => setTimeout(r, 30));
			expect(infoCalls.some((c) => c.event === 'raw-stream-entries-trimmed-unread-cleared')).toBe(true);

			ac.abort();
			await loopPromise;
		});

		test('is skipped entirely (no store calls at all) when redisLog/rawStreamTrimMarginMs are not configured', async () => {
			const store = new FakeStore();
			store.readRawMessages = async () => {
				await new Promise((r) => setTimeout(r, 5));
				return [];
			};
			let trimCalls = 0;
			let lengthCalls = 0;
			let oldestCalls = 0;
			store.trimRawStreamBefore = async () => {
				trimCalls++;
				return 0;
			};
			store.getRawStreamLength = async () => {
				lengthCalls++;
				return 0;
			};
			store.getRawStreamOldestId = async () => {
				oldestCalls++;
				return undefined;
			};

			// baseDeps' own defaults: no redisLog, no rawStreamTrimMarginMs.
			const deps = baseDeps(store, { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) });

			const ac = new AbortController();
			const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 5000, 5);
			await new Promise((r) => setTimeout(r, 40));
			ac.abort();
			await loopPromise;

			expect(trimCalls).toBe(0);
			expect(lengthCalls).toBe(0);
			expect(oldestCalls).toBe(0);
		});

		test('is also skipped when redisLog is set but rawStreamTrimMarginMs is not (rawStreamWarnAtLength alone is not enough to turn it on)', async () => {
			const store = new FakeStore();
			store.readRawMessages = async () => {
				await new Promise((r) => setTimeout(r, 5));
				return [];
			};
			let trimCalls = 0;
			store.trimRawStreamBefore = async () => {
				trimCalls++;
				return 0;
			};
			const redisLog: SourceLogger = { warn: () => {}, info: () => {}, debug: () => {} };

			const deps = baseDeps(store, {
				sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
				redisLog,
				rawStreamWarnAtLength: 100, // deliberately no rawStreamTrimMarginMs alongside it
			});

			const ac = new AbortController();
			const loopPromise = runConsumerLoop(deps, ac.signal, '0-0', 10, 10, 5000, 5);
			await new Promise((r) => setTimeout(r, 40));
			ac.abort();
			await loopPromise;

			expect(trimCalls).toBe(0);
		});
	});
});
