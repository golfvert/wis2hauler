import { describe, expect, test } from 'bun:test';
import { deriveHeartbeatTopics } from '../run.ts';
import type { Config } from '../../config/schema.ts';

function baseConfig(overrides: Partial<Config['subscriber']> = {}): Config {
	return {
		global: { roles: 'SUBSCRIBER', worker: 'w1', redis: { mode: 'single', nodes: ['localhost:6379'] }, log: { level: 'info' } },
		subscriber: {
			'global-broker': [{ broker: 'mqtt://x', username: 'u', password: 'p' }],
			mqtt: { subscribe: [' origin/a/wis2/centre/data/core/weather '], ...overrides },
		},
	} as unknown as Config;
}

const ID = '0b9a2c4e-1f3d-4a5b-8c6d-7e8f9a0b1c2d';
const live = (subscribe: string[], globalReplay: string | null = null, replayId: string | null = null) => ({ subscribe, globalReplay, replayId });

describe('deriveHeartbeatTopics', () => {
	test('trims and wraps each live subscribe entry with qos (default 1, DEFAULT_SUBSCRIBE_QOS)', () => {
		expect(deriveHeartbeatTopics(baseConfig(), live([' origin/a/wis2/centre/data/core/weather ']))).toEqual([{ topic: 'origin/a/wis2/centre/data/core/weather', qos: 1 }]);
	});

	test('uses subscriber.mqtt.qos when it is a number', () => {
		expect(deriveHeartbeatTopics(baseConfig({ qos: 0 } as never), live(['a/b/c/d']))).toEqual([{ topic: 'a/b/c/d', qos: 0 }]);
	});

	test('the live list, not the YAML one (ADR 0016)', () => {
		expect(deriveHeartbeatTopics(baseConfig(), live(['cache/a/wis2/+/data/#'])).map((t) => t.topic)).toEqual(['cache/a/wis2/+/data/#']);
	});

	test('one replay pattern per subscribe entry when global-replay and a UUID replay-id are set', () => {
		expect(deriveHeartbeatTopics(baseConfig(), live(['a/b/c/d', 'e/f/g/#'], 'centre-x', ID)).map((t) => t.topic)).toEqual([
			'a/b/c/d',
			'e/f/g/#',
			`replay/a/wis2/centre-x/${ID}/a/b/c/d`,
			`replay/a/wis2/centre-x/${ID}/e/f/g/#`,
		]);
	});

	test('no replay patterns without global-replay, without replay-id, or with a non-UUID replay-id', () => {
		expect(deriveHeartbeatTopics(baseConfig(), live(['a/b/c/d'], null, ID))).toHaveLength(1);
		expect(deriveHeartbeatTopics(baseConfig(), live(['a/b/c/d'], 'centre-x', null))).toHaveLength(1);
		expect(deriveHeartbeatTopics(baseConfig(), live(['a/b/c/d'], 'centre-x', 'not-a-uuid'))).toHaveLength(1);
	});

	test('a replica with no subscriber section returns an empty array', () => {
		const config = { global: { roles: 'CLEANER', worker: 'w1', redis: { mode: 'single', nodes: ['localhost:6379'] }, log: { level: 'info' } } } as unknown as Config;
		expect(deriveHeartbeatTopics(config, live(['a/b/c/d'], 'x', ID))).toEqual([]);
	});
});
