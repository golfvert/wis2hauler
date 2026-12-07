import { describe, expect, test } from 'bun:test';
import { decideBackup, initialBackupState, observePeer, type PeerObservation } from '../decide.ts';

const timers = { failoverAfterMs: 30_000, failbackAfterMs: 60_000 };
const healthy: PeerObservation = { healthy: true };
const missing: PeerObservation = { healthy: false, reason: 'missing' };

describe('observePeer', () => {
	test('classifies the master heartbeat', () => {
		expect(observePeer(null)).toEqual({ healthy: false, reason: 'missing' });
		expect(observePeer('{nope')).toEqual({ healthy: false, reason: 'malformed' });
		expect(observePeer('null')).toEqual({ healthy: false, reason: 'malformed' });
		expect(observePeer(JSON.stringify({ status: 'backup', mode: 'run', worker: 'b' }))).toEqual({ healthy: false, reason: 'not-master' });
		expect(observePeer(JSON.stringify({ status: 'master', mode: 'halt', worker: 'a' }))).toEqual({ healthy: false, reason: 'halted' });
		expect(observePeer(JSON.stringify({ status: 'master', mode: 'run', worker: 'a' }))).toEqual({ healthy: true });
	});
});

describe('decideBackup', () => {
	test('takes over only after failover-after of continuous unhealth', () => {
		let s = initialBackupState();
		let d = decideBackup(s, missing, 'halt', 0, timers);
		expect(d.action).toBeNull();
		s = d.state;
		d = decideBackup(s, missing, 'halt', 29_999, timers);
		expect(d.action).toBeNull();
		d = decideBackup(d.state, missing, 'halt', 30_000, timers);
		expect(d.action).toBe('run');
	});

	test('one healthy observation resets the failover timer', () => {
		let d = decideBackup(initialBackupState(), missing, 'halt', 0, timers);
		d = decideBackup(d.state, healthy, 'halt', 20_000, timers);
		d = decideBackup(d.state, missing, 'halt', 25_000, timers);
		d = decideBackup(d.state, missing, 'halt', 50_000, timers);
		expect(d.action).toBeNull(); // only 25 s since the reset
		d = decideBackup(d.state, missing, 'halt', 55_000, timers);
		expect(d.action).toBe('run');
	});

	test('gives back only after failback-after of continuous health', () => {
		let d = decideBackup(initialBackupState(), healthy, 'run', 0, timers);
		expect(d.action).toBeNull();
		d = decideBackup(d.state, healthy, 'run', 59_999, timers);
		expect(d.action).toBeNull();
		d = decideBackup(d.state, healthy, 'run', 60_000, timers);
		expect(d.action).toBe('halt');
	});

	test('no action when already in the target mode', () => {
		expect(decideBackup({ unhealthySince: 0, healthySince: null }, missing, 'run', 999_999, timers).action).toBeNull();
		expect(decideBackup({ unhealthySince: null, healthySince: 0 }, healthy, 'halt', 999_999, timers).action).toBeNull();
	});
});
