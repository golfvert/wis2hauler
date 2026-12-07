// Keeps each GB1/GB2 connection's MQTT subscriptions equal to what the
// replica wants right now:
//   - process-mode 'halt' (ADR 0014): nothing;
//   - otherwise: the runtime `subscribe` list (ADR 0015), which a
//     POST /set can replace at any time.
// Every tick compares, per connection, the patterns actually subscribed
// with the wanted ones, and sends UNSUBSCRIBE for removed patterns and
// SUBSCRIBE for added ones. Patterns in both lists are not touched, so
// a list change causes no delivery gap for them.
//
// The broker connection itself stays up across halt/run. mqtt.js drops
// unsubscribed topics from its resubscribe list, so an automatic
// reconnect does not bring back a pattern removed here.
//
// Each connection has at most one change in flight. mqtt.js only calls
// back once the broker acks, so a change on a disconnected client may
// stay pending for a long time. It must not block the other connection
// or the next tick. A failed step is logged and retried on the next
// tick from whatever was actually achieved.
//
// ingest.ts's own `halted` check stays as the safety net for messages
// already in flight when an UNSUBSCRIBE is sent.
import type { MqttLike } from '../mqtt/types.ts';

export const SUBSCRIPTION_GATE_POLL_MS = 1000;

export interface GatedConnection {
	label: string;
	client: MqttLike;
	/** Patterns this connection is currently subscribed to (acked by the broker). */
	subscribed: readonly string[];
	pending: boolean;
}

export interface SubscriptionGateDeps {
	connections: GatedConnection[];
	/** The runtime `subscribe` list plus its replay patterns (ADR 0016). */
	topics: () => readonly string[];
	/** subscriber.mqtt.qos, for every SUBSCRIBE sent. */
	qos: 0 | 1 | 2;
	halted: () => boolean;
	log: Pick<typeof console, 'log' | 'error'>;
	sleep: (ms: number) => Promise<void>;
	pollMs?: number;
}

function describe(added: readonly string[], removed: readonly string[], halted: boolean): string {
	const parts: string[] = [];
	if (removed.length > 0) parts.push(`unsubscribed ${removed.length} [${removed.join(', ')}]`);
	if (added.length > 0) parts.push(`subscribed ${added.length} [${added.join(', ')}]`);
	return `${parts.join(', ')} (${halted ? 'process-mode halt' : 'subscribe list / global replay'})`;
}

async function reconcile(conn: GatedConnection, want: readonly string[], halted: boolean, qos: 0 | 1 | 2, log: SubscriptionGateDeps['log']): Promise<void> {
	const removed = conn.subscribed.filter((t) => !want.includes(t));
	const added = want.filter((t) => !conn.subscribed.includes(t));
	try {
		if (removed.length > 0) {
			await conn.client.unsubscribe(removed);
			conn.subscribed = conn.subscribed.filter((t) => !removed.includes(t));
		}
		if (added.length > 0) {
			await conn.client.subscribe(added, qos);
			conn.subscribed = [...conn.subscribed, ...added];
		}
		log.log(`SUBSCRIBER: ${conn.label} ${describe(added, removed, halted)}`);
	} catch (err) {
		log.error(`SUBSCRIBER: ${conn.label} subscription change failed, retrying: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** Starts at most one change per connection whose subscriptions differ from what's wanted. Never awaits it. */
export function applySubscriptionGate(deps: SubscriptionGateDeps): void {
	const halted = deps.halted();
	const want = halted ? [] : [...new Set(deps.topics())];
	for (const conn of deps.connections) {
		if (conn.pending) continue;
		const same = conn.subscribed.length === want.length && want.every((t) => conn.subscribed.includes(t));
		if (same) continue;
		conn.pending = true;
		void reconcile(conn, want, halted, deps.qos, deps.log).finally(() => {
			conn.pending = false;
		});
	}
}

export async function runSubscriptionGate(deps: SubscriptionGateDeps, signal: AbortSignal): Promise<void> {
	while (!signal.aborted) {
		applySubscriptionGate(deps);
		await deps.sleep(deps.pollMs ?? SUBSCRIPTION_GATE_POLL_MS);
	}
}
