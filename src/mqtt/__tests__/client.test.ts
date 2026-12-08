import { describe, expect, test } from 'bun:test';
import net from 'node:net';
import { chainExpiry, connectMqttBestEffort, startCertificateWatch, type PeerCertificateLike, type WatchedClient } from '../client.ts';

// ADR 0018: a failing Global Broker is retried, never fatal, and an
// open global-broker connection is dropped once its certificate expires.

describe('chainExpiry', () => {
	test('earliest valid_to across the chain', () => {
		const root: PeerCertificateLike = { valid_to: 'Jun  4 11:04:38 2035 GMT', fingerprint256: 'root' };
		root.issuerCertificate = root; // self-signed: its own issuer
		const inter: PeerCertificateLike = { valid_to: 'Sep  2 23:59:59 2028 GMT', fingerprint256: 'inter', issuerCertificate: root };
		const leaf: PeerCertificateLike = { valid_to: 'Dec  8 10:35:44 2026 GMT', fingerprint256: 'leaf', issuerCertificate: inter };
		expect(chainExpiry(leaf)).toBe(Date.parse('2026-12-08T10:35:44Z'));
		// an intermediate expiring before the leaf counts too
		const shortInter: PeerCertificateLike = { valid_to: 'Jan  1 00:00:00 2026 GMT', fingerprint256: 'si', issuerCertificate: root };
		expect(chainExpiry({ valid_to: 'Feb  2 13:39:06 2027 GMT', fingerprint256: 'l2', issuerCertificate: shortInter })).toBe(Date.parse('2026-01-01T00:00:00Z'));
	});

	test('no certificate (plain TCP, empty object): undefined', () => {
		expect(chainExpiry(undefined)).toBeUndefined();
		expect(chainExpiry({})).toBeUndefined();
	});
});

class FakeWatchedClient implements WatchedClient {
	connected = false;
	destroyed = 0;
	private onConnect: (() => void) | undefined;
	constructor(private peer: PeerCertificateLike | undefined) {}
	get stream() {
		return {
			getPeerCertificate: () => this.peer,
			destroy: () => {
				this.destroyed++;
				this.connected = false;
			},
		};
	}
	on(_event: 'connect', handler: () => void) {
		this.onConnect = handler;
		return this;
	}
	connect() {
		this.connected = true;
		this.onConnect?.();
	}
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe('startCertificateWatch', () => {
	test('drops the connection once the chain has expired, logs once, calls onDrop', async () => {
		const expiry = Date.parse('2026-12-08T10:35:44Z');
		let now = expiry - 1000;
		const client = new FakeWatchedClient({ valid_to: 'Dec  8 10:35:44 2026 GMT', fingerprint256: 'leaf' });
		const errors: string[] = [];
		let drops = 0;
		const stop = startCertificateWatch(client, { name: 'global-broker GB2 (mqtts://x)', log: { error: (m: string) => errors.push(m) }, onDrop: () => drops++, now: () => now, intervalMs: 5 });
		client.connect();

		await tick();
		expect(client.destroyed).toBe(0); // still valid

		now = expiry;
		await tick();
		expect(client.destroyed).toBe(1);
		expect(drops).toBe(1);
		expect(errors).toEqual(['global-broker GB2 (mqtts://x) certificate expired at 2026-12-08T10:35:44.000Z, dropping the connection']);

		await tick();
		expect(client.destroyed).toBe(1); // not again until a new connect
		stop();
	});

	test('a renewed certificate on reconnect is watched from its own expiry', async () => {
		let now = Date.parse('2026-12-08T12:00:00Z');
		const peer: PeerCertificateLike = { valid_to: 'Mar  8 10:35:44 2027 GMT', fingerprint256: 'renewed' };
		const client = new FakeWatchedClient(peer);
		const stop = startCertificateWatch(client, { name: 'n', log: { error: () => {} }, now: () => now, intervalMs: 5 });
		client.connect();
		await tick();
		expect(client.destroyed).toBe(0);
		now = Date.parse('2027-03-08T10:35:44Z');
		await tick();
		expect(client.destroyed).toBe(1);
		stop();
	});

	test('not connected, or no certificate: nothing is dropped', async () => {
		const now = Date.parse('2030-01-01T00:00:00Z');
		const noCert = new FakeWatchedClient(undefined);
		const stop1 = startCertificateWatch(noCert, { name: 'n', log: { error: () => {} }, now: () => now, intervalMs: 5 });
		noCert.connect();
		const offline = new FakeWatchedClient({ valid_to: 'Dec  8 10:35:44 2026 GMT' });
		const stop2 = startCertificateWatch(offline, { name: 'n', log: { error: () => {} }, now: () => now, intervalMs: 5 });
		offline.connect();
		offline.connected = false;
		await tick();
		expect(noCert.destroyed).toBe(0);
		expect(offline.destroyed).toBe(0);
		stop1();
		stop2();
	});

	test('stop() ends the watch', async () => {
		const client = new FakeWatchedClient({ valid_to: 'Dec  8 10:35:44 2026 GMT' });
		const stop = startCertificateWatch(client, { name: 'n', log: { error: () => {} }, now: () => Date.parse('2030-01-01T00:00:00Z'), intervalMs: 5 });
		stop();
		client.connect();
		await tick();
		expect(client.destroyed).toBe(0);
	});
});

async function closedPort(): Promise<number> {
	const server = net.createServer();
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
	const port = (server.address() as net.AddressInfo).port;
	await new Promise<void>((r) => server.close(() => r()));
	return port;
}

describe('connectMqttBestEffort', () => {
	test('a global broker that refuses connections: resolves within the timeout, logs once, end() stops it', async () => {
		const port = await closedPort();
		const lines = { log: [] as string[], error: [] as string[] };
		const log = { log: (m: string) => lines.log.push(m), error: (m: string) => lines.error.push(m) };
		const started = Date.now();
		const client = await connectMqttBestEffort({ broker: `mqtt://127.0.0.1:${port}`, username: 'u', password: 'p' }, 'GB2', 'test-GB2', log, 'global-broker', 500);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(lines.error).toHaveLength(1);
		expect(lines.error[0]).toStartWith(`global-broker GB2 (mqtt://127.0.0.1:${port}) unreachable, continuing without it (will keep retrying in the background): `);
		await expect(client.publish('t', 'x')).rejects.toThrow('not connected');
		// SUBSCRIBE waits for a connection instead of being "acked" offline
		const sub = client.subscribe(['a/#']).then(() => 'acked');
		expect(await Promise.race([sub, new Promise((r) => setTimeout(() => r('pending'), 300))])).toBe('pending');
		await client.end();
	});
});
