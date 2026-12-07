import { describe, expect, test } from 'bun:test';
import { GET_FIELDS, buildGetResponse } from '../get.ts';
import { RuntimeConfigStore } from '../runtime-store.ts';
import { FakeDownloaderStore } from '../../downloader/__tests__/fakes.ts';
import type { Config, Role } from '../../config/schema.ts';

const config: Config = {
	global: {
		roles: 'SUBSCRIBER,DOWNLOADER',
		worker: 'downloader1',
		queue: 'wis2gc',
		redis: { mode: 'single', nodes: ['localhost:6379'] },
		log: { level: 'info' },
	},
	subscriber: {
		'global-broker': [{ broker: 'mqtts://example.com' }],
		mqtt: { subscribe: ['origin/a/wis2/fr-meteofrance/data/x'], 'global-replay': 'https://replay.example.com' },
	},
};

function ctx(roles: Role[] = ['SUBSCRIBER', 'DOWNLOADER'], credentialsStore = new FakeDownloaderStore()) {
	const store = new RuntimeConfigStore(config);
	return {
		activeRoles: new Set<Role>(roles),
		ctx: { config, store, credentialsStore, warn: () => {} },
		store,
		credentialsStore,
	};
}

describe('buildGetResponse', () => {
	test('no key: returns every field the active roles are allowed to see', async () => {
		const { activeRoles, ctx: c } = ctx(['SUBSCRIBER']);
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c);
		expect(result.status).toBe(200);
		expect(result.body['process-mode']).toBe('run');
		expect(result.body.subscribe).toEqual(['origin/a/wis2/fr-meteofrance/data/x']);
		// DOWNLOADER-only field absent for a SUBSCRIBER-only replica.
		expect(result.body.credentials).toBeUndefined();
	});

	test('?key=subscribe: 403 when SUBSCRIBER is not active', async () => {
		const { activeRoles, ctx: c } = ctx(['DOWNLOADER']);
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c, 'subscribe');
		expect(result.status).toBe(403);
	});

	test('?key=override: returns the runtime rules (live since ADR 0015)', async () => {
		const store = new RuntimeConfigStore(config);
		store.applyPatch({ override: [{ 'max-length': 1000 }] });
		const result = await buildGetResponse(GET_FIELDS, new Set<Role>(['SUBSCRIBER']), { config, store, credentialsStore: null, warn: () => {} }, 'override');
		expect(result.status).toBe(200);
		expect(result.body).toEqual({ override: [{ 'max-length': 1000 }] });
	});

	test('?key=bogus: 400 unknown key', async () => {
		const { activeRoles, ctx: c } = ctx();
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c, 'bogus');
		expect(result.status).toBe(400);
	});

	test('?key=credentials: reads back from the credentials store, parsed', async () => {
		const credentialsStore = new FakeDownloaderStore();
		await credentialsStore.setCredential('origin/a/wis2/us-noaa/data/recommended', { username: 'u', password: 'p' });
		const { activeRoles, ctx: c } = ctx(['DOWNLOADER'], credentialsStore);
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c, 'credentials');
		expect(result.status).toBe(200);
		expect(result.body.credentials).toEqual({ 'origin/a/wis2/us-noaa/data/recommended': { username: 'u', password: 'p' } });
	});

	test('log-level-role: reflects a store override (new addition, not in flows.json)', async () => {
		const { activeRoles, ctx: c, store } = ctx();
		store.applyPatch({ 'log-level-role': { role: 'SUBSCRIBER', value: 'debug' } });
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c, 'log-level-role');
		expect(result.body['log-level-role']).toEqual({ SUBSCRIBER: 'debug' });
	});

	test('debug key is gone: GET refuses it as unknown', async () => {
		const { activeRoles, ctx: c } = ctx();
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c, 'debug');
		expect(result.status).not.toBe(200);
	});
});

describe('buildGetResponse — deprecated whitelist/blacklist keys (ADR 0012)', () => {
	test('GET ?key=whitelist still answers, under the requested key, and warns', async () => {
		const { activeRoles, store } = ctx();
		const warnings: string[] = [];
		const c = { config, store, credentialsStore: new FakeDownloaderStore(), warn: (m: string) => warnings.push(m) };
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c, 'whitelist');
		expect(result.status).toBe(200);
		expect(result.body).toEqual({ whitelist: ['origin/a/wis2/fr-meteofrance/data/x'] });
		expect(warnings).toEqual(["whitelist: deprecated, use 'subscribe'."]);
	});

	test('the full listing shows the new keys only', async () => {
		const { activeRoles, ctx: c } = ctx();
		const result = await buildGetResponse(GET_FIELDS, activeRoles, c);
		expect('subscribe' in result.body).toBe(true);
		expect('exclude' in result.body).toBe(true);
		expect('whitelist' in result.body).toBe(false);
		expect('blacklist' in result.body).toBe(false);
	});

	test('replay-id: the synced instance value (ADR 0016)', async () => {
		const { activeRoles, ctx: c } = ctx();
		expect((await buildGetResponse(GET_FIELDS, activeRoles, c, 'replay-id')).body).toEqual({ 'replay-id': null });
		c.store.setReplayId('0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d');
		expect((await buildGetResponse(GET_FIELDS, activeRoles, c, 'replay-id')).body).toEqual({ 'replay-id': '0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d' });
	});
});
