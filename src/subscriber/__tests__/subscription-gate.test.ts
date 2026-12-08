import { describe, expect, test } from 'bun:test';
import { applySubscriptionGate, runSubscriptionGate, type GatedConnection, type SubscriptionGateDeps } from '../subscription-gate.ts';
import { FakeMqtt } from './fakes.ts';

const A = 'origin/a/wis2/+/data/#';
const B = 'cache/a/wis2/+/data/#';
const C = 'origin/a/wis2/fr-meteofrance/data/#';
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(opts: { subscribed: string[]; topics: string[]; halted?: boolean; clients?: FakeMqtt[] }) {
	const clients = opts.clients ?? [new FakeMqtt(), new FakeMqtt()];
	for (const c of clients) c.subscribedTopics = [...opts.subscribed];
	const lines = { log: [] as string[], error: [] as string[] };
	const state = { halted: opts.halted ?? false, topics: opts.topics };
	const connections: GatedConnection[] = clients.map((client, i) => ({ label: `GB${i + 1}`, client, subscribed: [...opts.subscribed], pending: false }));
	const deps: SubscriptionGateDeps = {
		connections,
		topics: () => state.topics,
		qos: 1,
		halted: () => state.halted,
		log: { log: (m: string) => lines.log.push(m), error: (m: string) => lines.error.push(m) },
		sleep: async () => {},
	};
	return { deps, clients, connections, lines, state };
}

describe('applySubscriptionGate: process-mode', () => {
	test('halt unsubscribes everything, run subscribes the list again', async () => {
		const { deps, clients, lines, state } = setup({ subscribed: [A, B], topics: [A, B] });

		state.halted = true;
		applySubscriptionGate(deps);
		await flush();
		expect(clients.map((c) => c.subscribedTopics)).toEqual([[], []]);
		expect(lines.log[0]).toBe(`SUBSCRIBER: GB1 unsubscribed 2 [${A}, ${B}] (process-mode halt)`);

		state.halted = false;
		applySubscriptionGate(deps);
		await flush();
		expect(clients.map((c) => c.subscribedTopics)).toEqual([[A, B], [A, B]]);
	});

	test('a list changed while halted is what gets subscribed on run', async () => {
		const { deps, clients, state } = setup({ subscribed: [], topics: [A], halted: true });
		state.topics = [C];
		applySubscriptionGate(deps);
		await flush();
		expect(clients[0]!.subscribedTopics).toEqual([]);
		state.halted = false;
		applySubscriptionGate(deps);
		await flush();
		expect(clients[0]!.subscribedTopics).toEqual([C]);
	});
});

describe('applySubscriptionGate: runtime subscribe list (ADR 0015)', () => {
	test('only the difference is sent; unchanged patterns are not touched', async () => {
		const gb1 = new FakeMqtt();
		const calls: string[] = [];
		const origSub = gb1.subscribe.bind(gb1);
		const origUnsub = gb1.unsubscribe.bind(gb1);
		gb1.subscribe = async (t) => {
			calls.push(`sub ${t.join(',')}`);
			return origSub(t);
		};
		gb1.unsubscribe = async (t) => {
			calls.push(`unsub ${t.join(',')}`);
			return origUnsub(t);
		};
		const { deps, connections, lines, state } = setup({ subscribed: [A, B], topics: [A, B], clients: [gb1] });

		state.topics = [A, C];
		applySubscriptionGate(deps);
		await flush();
		expect(calls).toEqual([`unsub ${B}`, `sub ${C}`]);
		expect(connections[0]!.subscribed).toEqual([A, C]);
		expect(gb1.subscribedTopics.sort()).toEqual([A, C].sort());
		expect(lines.log[0]).toBe(`SUBSCRIBER: GB1 unsubscribed 1 [${B}], subscribed 1 [${C}] (subscribe list / global replay)`);
	});

	test('steady state and reordering: no operation, nothing logged', async () => {
		const gb1 = new FakeMqtt();
		let calls = 0;
		gb1.subscribe = async () => void calls++;
		gb1.unsubscribe = async () => void calls++;
		const { deps, lines, state } = setup({ subscribed: [A, B], topics: [A, B], clients: [gb1] });
		applySubscriptionGate(deps);
		state.topics = [B, A, A];
		applySubscriptionGate(deps);
		await flush();
		expect(calls).toBe(0);
		expect(lines.log).toEqual([]);
	});
});

describe('applySubscriptionGate: failures', () => {
	test('startup (ADR 0018): connections start empty and are subscribed on the first tick, a broker that is down blocks no other', async () => {
		const down = new FakeMqtt();
		down.subscribe = () => new Promise(() => {}); // broker down: mqtt.js only acks once connected
		const up = new FakeMqtt();
		const { deps, clients, connections, lines } = setup({ subscribed: [], topics: [A, B], clients: [down, up] });

		applySubscriptionGate(deps);
		await flush();
		expect(connections[0]!.pending).toBe(true);
		expect(connections[0]!.subscribed).toEqual([]);
		expect(clients[1]!.subscribedTopics).toEqual([A, B]);
		expect(connections[1]!.subscribed).toEqual([A, B]);
		expect(lines.log).toEqual([`SUBSCRIBER: GB2 subscribed 2 [${A}, ${B}] (subscribe list / global replay)`]);
	});

	test('a pending change on one connection blocks neither the other nor a second start', async () => {
		const stuck = new FakeMqtt();
		let stuckCalls = 0;
		stuck.unsubscribe = () => {
			stuckCalls++;
			return new Promise(() => {}); // broker never acks (disconnected)
		};
		const ok = new FakeMqtt();
		const { deps, connections, state } = setup({ subscribed: [A], topics: [A], clients: [stuck, ok] });

		state.halted = true;
		applySubscriptionGate(deps);
		applySubscriptionGate(deps);
		await flush();
		expect(stuckCalls).toBe(1);
		expect(connections[0]!.pending).toBe(true);
		expect(connections[1]!.subscribed).toEqual([]);
	});

	test('a failed step is logged and retried from what was achieved', async () => {
		const gb1 = new FakeMqtt();
		let attempts = 0;
		const orig = gb1.subscribe.bind(gb1);
		gb1.subscribe = async (topics) => {
			attempts++;
			if (attempts === 1) throw new Error('not connected');
			return orig(topics);
		};
		const { deps, connections, lines, state } = setup({ subscribed: [A, B], topics: [A, B], clients: [gb1] });
		state.topics = [A, C];

		applySubscriptionGate(deps);
		await flush();
		expect(lines.error[0]).toBe('SUBSCRIBER: GB1 subscription change failed, retrying: not connected');
		// The UNSUBSCRIBE of B succeeded before SUBSCRIBE of C failed.
		expect(connections[0]!.subscribed).toEqual([A]);

		applySubscriptionGate(deps);
		await flush();
		expect(attempts).toBe(2);
		expect(connections[0]!.subscribed).toEqual([A, C]);
	});
});

describe('runSubscriptionGate', () => {
	test('checks every tick until aborted', async () => {
		const { deps, clients, state } = setup({ subscribed: [], topics: [A], halted: true, clients: [new FakeMqtt()] });
		const ac = new AbortController();
		let ticks = 0;
		deps.sleep = async () => {
			ticks++;
			if (ticks === 1) state.halted = false;
			if (ticks >= 3) ac.abort();
			await flush();
		};
		await runSubscriptionGate(deps, ac.signal);
		expect(clients[0]!.subscribedTopics).toEqual([A]);
	});
});

describe('applySubscriptionGate: qos', () => {
	test('every SUBSCRIBE uses subscriber.mqtt.qos', async () => {
		const gb1 = new FakeMqtt();
		const seen: (number | undefined)[] = [];
		gb1.subscribe = async (_t, qos) => void seen.push(qos);
		const { deps, state } = setup({ subscribed: [A], topics: [A], clients: [gb1] });
		deps.qos = 0;
		state.topics = [A, B];
		applySubscriptionGate(deps);
		await flush();
		expect(seen).toEqual([0]);
	});
});
