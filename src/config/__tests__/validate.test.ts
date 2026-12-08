import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { load as parseYaml, dump as dumpYaml } from 'js-yaml';
import { validateConfig } from '../validate.ts';
import { parseConfig, ConfigError } from '../load.ts';

const validYaml = readFileSync(new URL('../../../fixtures/example.valid.yaml', import.meta.url), 'utf8');
const invalidYaml = readFileSync(new URL('../../../fixtures/example.invalid.yaml', import.meta.url), 'utf8');

describe('validateConfig — valid fixture', () => {
	test('is valid with no errors', () => {
		const result = validateConfig(parseYaml(validYaml));
		expect(result.errors).toEqual([]);
		expect(result.valid).toBe(true);
	});

	test('reports the expected infos (roles, subscribe/exclude/override counts, rename-to)', () => {
		const result = validateConfig(parseYaml(validYaml));
		expect(result.infos).toContain('global.roles: SUBSCRIBER, DOWNLOADER, CLEANER, REPORTER, REPLAYER');
		expect(result.infos).toContain('subscriber.mqtt.subscribe: 2 topic(s)');
		expect(result.infos).toContain('subscriber.mqtt.exclude: 1 topic(s)');
		expect(result.infos).toContain('subscriber.mqtt.override: 1 rule(s)');
		expect(result.infos).toContain('downloader.rename-to: s3');
		expect(result.infos).toContain('downloader.credentials: 1 topic(s) with credentials');
	});

	test('parseConfig returns a typed Config for the same fixture', () => {
		const { config, result } = parseConfig(validYaml);
		expect(result.valid).toBe(true);
		expect(config.global.worker).toBe('wis2hauler-01');
		expect(config.downloader?.['rename-to']).toBe('s3');
	});
});

describe('validateConfig — invalid fixture', () => {
	test('is invalid, and reports one error per distinct problem', () => {
		const result = validateConfig(parseYaml(invalidYaml));
		expect(result.valid).toBe(false);

		// global.worker missing (Ajv-level, required field)
		expect(result.errors.some((e) => e.startsWith('global.worker'))).toBe(true);
		// global.queue missing but required (SUBSCRIBER role present)
		expect(result.errors).toContain('global.queue: missing or empty');
		// unknown role FOOBAR
		expect(result.errors).toContain('global.roles: unknown role(s): FOOBAR');
		// log.level not a valid enum value (Ajv-level)
		expect(result.errors.some((e) => e.startsWith('global.log.level'))).toBe(true);
		// subscriber.mqtt.subscribe list empty (Ajv-level, minItems)
		expect(result.errors.some((e) => e.startsWith('subscriber.mqtt.subscribe'))).toBe(true);
		// downloader.aria-url not ws(s)://
		expect(result.errors.some((e) => e.startsWith('downloader.aria-url'))).toBe(true);
		// downloader.aria-inqueue not positive
		expect(result.errors.some((e) => e.startsWith('downloader.aria-inqueue'))).toBe(true);
		// downloader.aria-secret missing entirely (Ajv-level, required)
		expect(result.errors.some((e) => e.startsWith('downloader.aria-secret'))).toBe(true);
		// downloader.download-url is missing too, but NOT an error here: since
		// 2026-09-14 it's only required when global.local-broker is actually
		// configured (see the dedicated describe block below), and this
		// fixture's local-broker is `[]` -- so this is an info, not an error.
		expect(result.infos).toContain('downloader.download-url: not set — no global.local-broker configured, so no cache-topic WNM will ever be prepared/republished');
		// rename-to: s3 with no s3access section
		expect(result.errors).toContain("downloader.s3access: required when rename-to is 's3' but section is missing");
	});

	test('loadConfig-equivalent throws ConfigError carrying the full result', () => {
		expect(() => parseConfig(invalidYaml)).toThrow(ConfigError);
		try {
			parseConfig(invalidYaml);
			throw new Error('should have thrown');
		} catch (err) {
			expect(err).toBeInstanceOf(ConfigError);
			if (err instanceof ConfigError) {
				expect(err.result.valid).toBe(false);
				expect(err.result.errors.length).toBeGreaterThan(0);
			}
		}
	});
});

describe('validateConfig — warning-only cases (should not fail validation)', () => {
	test('missing local-broker warns but stays valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		delete cfg.global['local-broker'];
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('global.local-broker: missing or empty — no local MQTT broker configured (PUB1/PUB2 will not connect)');
	});

	test('broker missing username/password warns but stays valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global['local-broker'][0] = { broker: 'mqtts://pub1.example.org:8883' };
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('global.local-broker[0].username: missing');
		expect(result.warnings).toContain('global.local-broker[0].password: missing');
	});

	test('global.cache-deadline: a positive integer is valid and is not reported as an unknown key', () => {
		const raw = parseYaml(validYaml) as { global: Record<string, unknown> };
		raw.global['cache-deadline'] = 300;
		const result = validateConfig(raw);
		expect(result.errors).toEqual([]);
		expect(result.warnings.some((w) => w.includes('cache-deadline'))).toBe(false);
	});

	test('global.cache-deadline: zero, negative or fractional values are rejected', () => {
		for (const bad of [0, -5, 1.5, 'ten']) {
			const raw = parseYaml(validYaml) as { global: Record<string, unknown> };
			raw.global['cache-deadline'] = bad;
			const result = validateConfig(raw);
			expect(result.valid).toBe(false);
			expect(result.errors.some((e) => e.includes('cache-deadline'))).toBe(true);
		}
	});

	test('unknown top-level section warns but stays valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.notasection = { foo: 'bar' };
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('notasection: unknown top-level section — not used by the flow');
	});

	test('cleaner section missing when CLEANER role present is a warning, not an error', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		delete cfg.cleaner;
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.warnings.some((w) => w.startsWith('cleaner: section missing'))).toBe(true);
	});
});

describe('validateConfig — downloader.download-url / global.local-broker cross-check (2026-09-14)', () => {
	test('both absent: download-url is optional when there is no local-broker to republish to', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		delete cfg.global['local-broker'];
		delete cfg.downloader['download-url'];
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.errors.some((e) => e.startsWith('downloader.download-url'))).toBe(false);
		expect(result.infos).toContain('downloader.download-url: not set — no global.local-broker configured, so no cache-topic WNM will ever be prepared/republished');
	});

	test('local-broker configured but download-url absent: an error, not just an info', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		delete cfg.downloader['download-url'];
		const result = validateConfig(cfg);
		expect(result.valid).toBe(false);
		expect(result.errors).toContain("downloader.download-url: required when global.local-broker is configured — needed to build the cache-topic WNM republish's local link");
	});

	test('local-broker empty array (same as absent) with download-url absent: valid, no error', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global['local-broker'] = [];
		delete cfg.downloader['download-url'];
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.errors.some((e) => e.startsWith('downloader.download-url'))).toBe(false);
	});

	test('both present (the valid fixture): no error, no info about download-url being unset', () => {
		const result = validateConfig(parseYaml(validYaml));
		expect(result.errors.some((e) => e.startsWith('downloader.download-url'))).toBe(false);
		expect(result.infos.some((i) => i.startsWith('downloader.download-url'))).toBe(false);
	});
});

describe('validateConfig — global.redis (single vs. cluster mode)', () => {
	test('the valid fixture uses cluster mode with 3 nodes and reports an info line', () => {
		const result = validateConfig(parseYaml(validYaml));
		expect(result.valid).toBe(true);
		expect(result.infos).toContain('global.redis: mode=cluster, 3 node(s)');
	});

	test('single mode with exactly one node is valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global.redis = { mode: 'single', nodes: ['redis.example.org:6379'] };
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.errors).toEqual([]);
		expect(result.infos).toContain('global.redis: mode=single, 1 node(s)');
	});

	test('single mode with more than one node is an error', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global.redis = { mode: 'single', nodes: ['redis-1.example.org:6379', 'redis-2.example.org:6379'] };
		const result = validateConfig(cfg);
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.startsWith('global.redis.nodes'))).toBe(true);
	});

	test('cluster mode with several nodes stays valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global.redis = { mode: 'cluster', nodes: ['a:6379', 'b:6379'] };
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
	});

	test('an unknown key under global.redis warns but stays valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global.redis.tls = true;
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('global.redis.tls: present in config but not used by the flow');
	});

	test('missing global.redis entirely is an Ajv-level required error', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		delete cfg.global.redis;
		const result = validateConfig(cfg);
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.startsWith('global.redis'))).toBe(true);
	});
});

// DELIBERATE REMOVAL, 2026-09-12: global.traefik (Traefik dynamic-
// config self-registration) no longer exists at all -- see schema.ts's
// GlobalSection doc comment. Replaced the old describe block (which
// tested that section's own optionality/defaulting) with a regression
// test confirming a leftover `traefik:` block in an old config now
// surfaces as an ordinary unknown-key warning, same as any other
// stale/unrecognized global field, rather than being silently
// accepted and acted on.
describe('validateConfig — a leftover global.traefik block (removed feature) warns as an unknown key', () => {
	test('global.traefik is no longer recognized -- present in an old config, it warns but stays valid', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global.traefik = { 'dynamic-dir': '/custom/dynamic' };
		const result = validateConfig(cfg);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('global.traefik: present in config but not used by the flow');
	});
});

// The WIS2 core/cache rule used to be applied here, at config-load
// time, by ../load.ts's parseConfig (applyCoreCacheRule, rewriting an
// origin/.../core/... subscribe list/exclude list entry to cache/...). Removed
// 2026-09-19 -- see ../load.ts's and ../topics.ts's own removal
// comments: a broad wildcard subscribe list entry bypassed the rewrite
// entirely, and nothing downstream ever re-checked a message's ACTUAL
// topic once it was received over MQTT. The replacement enforcement
// (a exclude list rule matched against each message's real topic) lives
// in ../../subscriber/ingest.ts and ../../subscriber/run.ts instead,
// with its own tests there.
describe('parseConfig — subscriber.mqtt.subscribe/exclude are left exactly as configured', () => {
	test('an origin/.../core/... subscribe/exclude entry is no longer rewritten, regardless of global-cache', () => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global['global-cache'] = false;
		cfg.subscriber.mqtt.subscribe.push('origin/a/wis2/fr-meteofrance/data/core/weather/surface');
		cfg.subscriber.mqtt.exclude.push('origin/a/wis2/fr-meteofrance/data/core/#');

		const { config, result } = parseConfig(dumpYaml(cfg));
		expect(result.valid).toBe(true);
		expect(config.subscriber?.mqtt.subscribe).toContain('origin/a/wis2/fr-meteofrance/data/core/weather/surface');
		expect(config.subscriber?.mqtt.exclude).toContain('origin/a/wis2/fr-meteofrance/data/core/#');
	});
});

describe('validateConfig — deprecated whitelist/blacklist keys (ADR 0012)', () => {
	const legacyYaml = validYaml.replace(/^(\s+)subscribe:/m, '$1whitelist:').replace(/^(\s+)exclude:/m, '$1blacklist:');

	test('fixture really uses the old spellings in this variant', () => {
		expect(legacyYaml).toContain('whitelist:');
		expect(legacyYaml).toContain('blacklist:');
	});

	test('old keys are accepted, migrated to the new names, and each warns', () => {
		const { config, result } = parseConfig(legacyYaml);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('subscriber.mqtt.whitelist is deprecated, rename it to subscriber.mqtt.subscribe');
		expect(result.warnings).toContain('subscriber.mqtt.blacklist is deprecated, rename it to subscriber.mqtt.exclude');
		expect(config.subscriber?.mqtt.subscribe.length).toBe(2);
		expect(config.subscriber?.mqtt.exclude?.length).toBe(1);
		expect('whitelist' in (config.subscriber!.mqtt as object)).toBe(false);
		expect('blacklist' in (config.subscriber!.mqtt as object)).toBe(false);
		expect(result.infos).toContain('subscriber.mqtt.subscribe: 2 topic(s)');
	});

	test('overridelist is accepted, migrated to override, and warns', () => {
		const { config, result } = parseConfig(validYaml.replace(/^(\s+)override:/m, '$1overridelist:'));
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain('subscriber.mqtt.overridelist is deprecated, rename it to subscriber.mqtt.override');
		expect(config.subscriber?.mqtt.override?.length).toBeGreaterThan(0);
		expect('overridelist' in (config.subscriber!.mqtt as object)).toBe(false);
	});

	test('setting both overridelist and override is an error', () => {
		const raw = parseYaml(validYaml) as { subscriber: { mqtt: Record<string, unknown> } };
		raw.subscriber.mqtt.overridelist = [{ topic: 'cache/a/wis2/#' }];
		const result = validateConfig(raw);
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes('subscriber.mqtt.overridelist and subscriber.mqtt.override are both set'))).toBe(true);
	});

	test('new keys produce no deprecation warning', () => {
		const { result } = parseConfig(validYaml);
		expect(result.warnings.some((w) => w.includes('deprecated'))).toBe(false);
	});

	test('setting both spellings of one key is an error', () => {
		const raw = parseYaml(validYaml) as { subscriber: { mqtt: Record<string, unknown> } };
		raw.subscriber.mqtt.whitelist = ['cache/a/wis2/#'];
		const result = validateConfig(raw);
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes('subscriber.mqtt.whitelist and subscriber.mqtt.subscribe are both set'))).toBe(true);
	});

	test('a config with neither spelling of subscribe is still rejected', () => {
		const raw = parseYaml(validYaml) as { subscriber: { mqtt: Record<string, unknown> } };
		delete raw.subscriber.mqtt.subscribe;
		const result = validateConfig(raw);
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.startsWith('subscriber.mqtt.subscribe'))).toBe(true);
	});
});

describe('validateConfig — subscriber.mqtt.qos', () => {
	for (const qos of [0, 1, 2]) {
		test(`qos ${qos} is accepted`, () => {
			const cfg = parseYaml(validYaml) as Record<string, any>;
			cfg.subscriber.mqtt.qos = qos;
			expect(validateConfig(cfg).valid).toBe(true);
		});
	}
	for (const qos of [3, -1, 1.5, '1']) {
		test(`qos ${JSON.stringify(qos)} is rejected`, () => {
			const cfg = parseYaml(validYaml) as Record<string, any>;
			cfg.subscriber.mqtt.qos = qos;
			const result = validateConfig(cfg);
			expect(result.valid).toBe(false);
			expect(result.errors).toContain(`subscriber.mqtt.qos: must be 0, 1 or 2 (got ${JSON.stringify(qos)})`);
		});
	}
});

describe('validateConfig — arbiter (ADR 0014)', () => {
	const withArbiter = (arbiter: unknown, roles = 'SUBSCRIBER,DOWNLOADER,CLEANER,REPORTER,REPLAYER,ARBITER') => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.global.roles = roles;
		if (arbiter !== undefined) cfg.arbiter = arbiter;
		return validateConfig(cfg);
	};
	const peer = { redis: { mode: 'single', nodes: ['hauler-a:6379'] } };

	test('master without peer, backup with peer: valid', () => {
		expect(withArbiter({ status: 'master' }).errors).toEqual([]);
		const r = withArbiter({ status: 'backup', peer });
		expect(r.errors).toEqual([]);
		expect(r.infos).toContain('arbiter: status=backup, heartbeat 2s/ttl 10s, failover after 30s, failback after 60s, no takeover replay');
	});

	test('ARBITER role without section, bad status, backup without peer, master with peer', () => {
		expect(withArbiter(undefined).errors).toContain('global.roles includes ARBITER but arbiter: section is missing');
		expect(withArbiter({ status: 'primary' }).valid).toBe(false);
		expect(withArbiter({ status: 'backup' }).errors).toContain("arbiter.peer.redis: required when arbiter.status is backup (the master's Redis)");
		expect(withArbiter({ status: 'master', peer }).errors).toContain('arbiter.peer: not allowed when arbiter.status is master (only the backup reads its peer)');
	});

	test('heartbeat-ttl must exceed heartbeat-interval', () => {
		expect(withArbiter({ status: 'master', 'heartbeat-interval': 5, 'heartbeat-ttl': 5 }).errors).toContain(
			'arbiter.heartbeat-ttl (5s) must be greater than arbiter.heartbeat-interval (5s), or the heartbeat expires between writes',
		);
	});

	test('single-mode peer with two nodes is rejected; section without the role warns', () => {
		expect(withArbiter({ status: 'backup', peer: { redis: { mode: 'single', nodes: ['a:1', 'b:2'] } } }).valid).toBe(false);
		expect(withArbiter({ status: 'master' }, 'CLEANER').warnings).toContain('arbiter: section is present but ARBITER is not in global.roles — ignored');
	});

	test('takeover-replay (ADR 0017): at most 900 s, ignored with a warning on a master', () => {
		const ok = withArbiter({ status: 'backup', peer, 'takeover-replay': 900 });
		expect(ok.errors).toEqual([]);
		expect(ok.infos).toContain('arbiter: status=backup, heartbeat 2s/ttl 10s, failover after 30s, failback after 60s, takeover replay margin 900s');
		expect(withArbiter({ status: 'backup', peer, 'takeover-replay': 901 }).errors).toContain('arbiter.takeover-replay: 901s is above the maximum of 900s (15 minutes)');
		expect(withArbiter({ status: 'backup', peer, 'takeover-replay': 0 }).valid).toBe(false);
		expect(withArbiter({ status: 'backup', peer, 'takeover-replay': 'two minutes' }).valid).toBe(false);
		const master = withArbiter({ status: 'master', 'takeover-replay': 120 });
		expect(master.valid).toBe(true);
		expect(master.warnings).toContain('arbiter.takeover-replay: ignored when arbiter.status is master (only the backup takes over)');
	});
});

describe('validateConfig — subscriber.mqtt.global-replay (ADR 0016)', () => {
	const withGr = (gr: unknown) => {
		const cfg = parseYaml(validYaml) as Record<string, any>;
		cfg.subscriber.mqtt['global-replay'] = gr;
		return validateConfig(cfg);
	};
	test('a centre-id is accepted, null too', () => {
		expect(withGr('ca-eccc-msc-global-replay').errors).toEqual([]);
		expect(withGr(null).errors).toEqual([]);
	});
	test('a URL or several levels is an error', () => {
		expect(withGr('https://replay.example.org/x').errors[0]).toStartWith("subscriber.mqtt.global-replay: 'https://replay.example.org/x' must be");
		expect(withGr('a/b').valid).toBe(false);
	});
});

describe('validateConfig — subscriber.global-broker count (ADR 0018)', () => {
	const ONE = 'subscriber.global-broker: only one Global Broker (GB1) defined — no redundancy: while it is unreachable nothing is received. Add a second one (GB2) from another centre';
	test('one broker: valid, with a warning', () => {
		const cfg = parseYaml(validYaml) as { subscriber: { 'global-broker': unknown[] } };
		cfg.subscriber['global-broker'] = cfg.subscriber['global-broker'].slice(0, 1);
		const result = validateConfig(cfg);
		expect(result.errors).toEqual([]);
		expect(result.valid).toBe(true);
		expect(result.warnings).toContain(ONE);
	});
	test('two brokers: no warning', () => {
		expect(validateConfig(parseYaml(validYaml)).warnings).not.toContain(ONE);
	});
});
