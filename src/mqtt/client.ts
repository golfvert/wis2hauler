// Real MqttLike, backed by mqtt.js. One connection per BrokerConfig —
// used for each of Subscriber's GB1/GB2 upstream brokers, and for
// each of global.local-broker's PUB1/PUB2 targets that publish-only
// outcomes republish onto.
import mqtt, { MqttClient, type IClientOptions } from 'mqtt';
// mqtt.js's own "runs in a real browser" stream builder -- see
// buildMqttClient's header comment for why this port needs it too.
// A named export (unlike its tcp.js/tls.js siblings' bare `export
// default`), and confirmed (2026-09-13) to resolve to the same callable
// function under both `bun run` and a `bun build --compile` binary --
// tcp.js/tls.js's default exports do NOT (they come back double-wrapped
// in an extra `{ default: fn }` layer under --compile only), which is
// exactly why this fix reaches for ONLY this one named export and
// leaves mqtt.connect()'s own tcp/tls dispatch alone entirely (see
// below) rather than also hand-selecting those two.
import { browserStreamBuilder } from 'mqtt/lib/connect/ws';
import type { BrokerConfig } from '../config/schema.ts';
import type { MqttLike } from './types.ts';
import { DEFAULT_SUBSCRIBE_QOS } from '../config/schema.ts';

function wrapMqttClient(client: MqttClient, onEnd?: () => void): MqttLike {
	// ADR 0018: SUBSCRIBE/UNSUBSCRIBE wait until the client is connected.
	// Sent while offline, mqtt.js adds the topic to its resubscribe list
	// and the queued packet fails with "Connection closed" on the next
	// failed attempt; a retry then hits mqtt.js's "already in the
	// resubscribe list" shortcut and is acked at once without anything
	// sent -- so the subscription gate logged "GB2 subscribed" for a
	// broker that was down. Waiting keeps the gate's change pending (one
	// per connection, no retry loop) until the broker really acks.
	const whenConnected = (): Promise<void> => (client.connected ? Promise.resolve() : new Promise((res) => client.once('connect', () => res())));
	return {
		async subscribe(topics, qos = DEFAULT_SUBSCRIBE_QOS) {
			await whenConnected();
			return new Promise((res, rej) => {
				client.subscribe([...topics], { qos }, (err) => (err ? rej(err) : res()));
			});
		},
		async unsubscribe(topics) {
			await whenConnected();
			return new Promise((res, rej) => {
				client.unsubscribe([...topics], (err) => (err ? rej(err) : res()));
			});
		},
		onMessage(handler) {
			client.on('message', (topic, payload) => handler(topic, payload));
		},
		publish(topic, payload) {
			// Fail fast instead of hanging: mqtt.js queues a QoS>0
			// publish while offline and only invokes its callback once
			// the message is actually sent and acked -- for a
			// connectMqttBestEffort client (below) whose broker may
			// simply never come back, that callback could otherwise
			// never fire. Rejecting immediately when not currently
			// connected means "can't connect" and "was connected, then
			// dropped" are handled identically: callers (subscriber/
			// consumer.ts's publish-only case, downloader/finishing.ts)
			// already catch and log-and-continue per message/job, so
			// this turns a possible silent stall into that same bounded,
			// already-handled error path.
			if (!client.connected) {
				return Promise.reject(new Error(`mqtt client not connected (cannot publish to ${topic})`));
			}
			return new Promise((res, rej) => {
				client.publish(topic, payload, { qos: 1 }, (err) => (err ? rej(err) : res()));
			});
		},
		end() {
			// force:true (not false) -- mqtt.js's own well-documented
			// gotcha: end(false, ...)'s callback waits for a graceful
			// MQTT DISCONNECT over a live connection, but if the
			// client happens to be mid-reconnect/backoff (reconnectPeriod
			// above) when shutdown is requested, there's no live
			// connection to gracefully close over and the callback can
			// simply never fire -- observed live (the maintainer: SIGINT/Ctrl-C
			// does nothing, only kill -9 works) since main.ts's shutdown
			// path awaits every client's end() before the process can
			// exit. force closes the underlying socket immediately
			// regardless of connection state, so this always resolves.
			// It also stops mqtt.js's own reconnect loop, so a
			// connectMqttBestEffort client that's mid-retry in the
			// background stops cleanly too.
			onEnd?.();
			return new Promise((res) => client.end(true, {}, () => res()));
		},
	};
}

// BUN COMPATIBILITY, 2026-09-13 (real deployment failure, worker "one":
// `Error: Not supported yet in Bun` at `createWebSocketStream (ws:...)`,
// thrown the moment its wss://scgc.teganet.eu local-broker connection
// tried to open under the compiled Bun binary -- every one of these
// workers' `PUB1` connections crash-loops main.ts's startup forever):
//
// Bun ships its own built-in, NOT feature-complete reimplementation of
// the `ws` npm package, silently substituted in whenever anything
// imports/requires "ws" -- confirmed a real, still-open, still-unfixed
// Bun limitation (oven-sh/bun#4568; a fix, oven-sh/bun#35459, has been
// proposed but is still an open, unmerged PR as of 2026-09-13 -- its own
// description names mqtt.js by name as one of the packages this
// breaks). Bun's substitute `ws` doesn't implement
// `createWebSocketStream` at all -- it just throws that literal
// message. mqtt.js's Node-mode stream builder (mqtt/lib/connect/ws.js's
// `streamBuilder`, the one mqtt.connect() picks for every ws/wss broker
// whenever `is_browser_1.default` is false, which it always is here)
// calls exactly that function.
//
// mqtt.js already has a second, WORKING code path for this scenario:
// `browserStreamBuilder` (same file) -- what every real web browser
// uses instead, built entirely on the standard global `WebSocket`
// (which Bun DOES fully, natively implement -- this is Bun's own
// spec-compliant client, not a shim of anyone else's package) plus the
// `readable-stream` npm package (a pure-JS userland stream
// reimplementation, unaffected by any of this). mqtt.connect() itself
// picks between the two builders via `is_browser || opts.forceNativeWebSocket`
// -- but that choice is cached in a MODULE-LEVEL variable the FIRST
// time mqtt.connect() is called ANYWHERE in this process, for every
// later call, regardless of that later call's own opts (mqtt/lib/
// connect/index.js's `let protocols = null; if (!protocols) {...}`).
// This process runs BOTH wss:// local-broker connections AND real
// mqtts:// (plain TLS, not WebSocket at all) global-broker connections
// side by side -- see the maintainer's real worker "one" config:
// local-broker wss://scgc.teganet.eu + global-broker
// mqtts://globalbroker.meteo.fr. Simply passing `forceNativeWebSocket:
// true` on every mqtt.connect() call would have silently broken THOSE
// mqtts:// connections instead: mqtt.connect()'s browser-mode protocol
// table has no 'mqtts' handler at all, and its own fallback
// protocol-matching logic would silently reroute a "mqtts" request onto
// 'wss' instead -- the wrong transport entirely, and not an error
// anyone would notice until messages simply never arrived.
//
// Fix: bypass mqtt.connect()'s protocol dispatch/module-level cache
// entirely, but ONLY for ws/wss brokers -- construct the `MqttClient`
// directly with `browserStreamBuilder`. This never touches, and is
// never affected by, whatever mqtt.connect() itself later decides for
// some OTHER (tcp/tls) broker in the same process. Plain mqtt://mqtts://
// brokers are untouched below -- they still go through ordinary
// mqtt.connect(), exactly as before this fix, since that path never
// touches the `ws` package at all and was never broken.
function isWebSocketBroker(brokerUrl: string): boolean {
	const protocol = new URL(brokerUrl).protocol.replace(/:$/, '');
	return protocol === 'ws' || protocol === 'wss';
}

/** `browserStreamBuilder`'s own URL builder wants protocol/hostname/port/path pre-parsed onto opts -- mirrors exactly what mqtt.connect()'s string-URL parsing does today, just without also deciding (and caching) which builder every OTHER broker in this process gets. */
function parseWebSocketBrokerUrl(brokerUrl: string): Pick<IClientOptions, 'protocol' | 'hostname' | 'port' | 'path'> {
	const parsed = new URL(brokerUrl);
	const protocol = parsed.protocol.replace(/:$/, '') as 'ws' | 'wss';
	return {
		protocol,
		hostname: parsed.hostname,
		port: parsed.port ? Number(parsed.port) : undefined,
		path: `${parsed.pathname}${parsed.search}` || '/',
	};
}

/**
 * Builds (but does not wait on) the MqttClient for one BrokerConfig,
 * choosing the right transport per-connection instead of relying on
 * mqtt.connect()'s process-wide cached choice -- see this file's
 * BUN COMPATIBILITY comment above. `extraOpts` carries whatever the two
 * exported connect functions below don't share (currently just
 * connectMqttBestEffort's `connectTimeout`).
 */
function buildMqttClient(broker: BrokerConfig, clientId: string, extraOpts: Pick<IClientOptions, 'connectTimeout'>): MqttClient {
	const rejectUnauthorized = broker.verifycert ?? true;
	const baseOpts: IClientOptions = {
		username: broker.username,
		password: broker.password,
		protocolVersion: broker.version ?? 5,
		rejectUnauthorized,
		clientId,
		reconnectPeriod: 5000,
		...extraOpts,
	};

	if (!isWebSocketBroker(broker.broker)) {
		return mqtt.connect(broker.broker, baseOpts);
	}

	const wsOpts: IClientOptions = {
		...baseOpts,
		...parseWebSocketBrokerUrl(broker.broker),
		// browserStreamBuilder's default `new WebSocket(url, [subprotocol])`
		// call (mqtt/lib/connect/ws.js's createBrowserWebSocket) never passes
		// wsOptions/rejectUnauthorized through to the socket at all -- this
		// hook is the only way to actually honor broker.verifycert (default
		// true, i.e. normal TLS validation) on this path. Bun's native
		// WebSocket accepts a `tls` option shaped exactly like node:tls's,
		// the same as `fetch`.
		createWebsocket: (url, protocols) => new WebSocket(url, { protocols, tls: { rejectUnauthorized } }),
	};
	// MqttClient.connect() calls `this.streamBuilder(this)` with ONE
	// argument -- opts is never passed at the call site, matching
	// mqtt.connect()'s own `function wrapper(client) { ... return
	// protocols[opts.protocol](client, opts); }` (mqtt/lib/connect/
	// index.js): every real streamBuilder needs `opts` closed over by
	// whatever function is actually handed to `new MqttClient(...)`,
	// not read off the call. Same pattern here, just closing over
	// `wsOpts` instead of mqtt.connect()'s own cached-per-process `opts`.
	return new MqttClient((client) => browserStreamBuilder(client, wsOpts), wsOpts);
}

// Every MQTT connection this process opens: GB1/GB2 (SUBSCRIBER's
// global-broker upstreams) and PUB1/PUB2 (global.local-broker, the
// publish-only outcome sinks shared by SUBSCRIBER and DOWNLOADER).
// main.ts is the ONLY caller -- it owns every MQTT connection, opening
// PUB1/PUB2 once and handing the same client instances to whichever of
// SUBSCRIBER/DOWNLOADER are active, rather than each role dialing its
// own (see main.ts's RoleRunners doc comment).
//
// `label` is a role tag for log lines only (e.g. "GB1", "PUB2").
// `clientId` is the actual MQTT client id put on the wire; per the
// maintainer's request ("use the centre-id - worker name"), main.ts
// builds it from `${centre-id}-${worker}`, plus this connection's own
// `label` appended for uniqueness. That suffix isn't optional: a
// replica can run SUBSCRIBER with two GB brokers, and PUB1/PUB2 is
// shared with DOWNLOADER on the same replica -- `centre-id-worker`
// alone would hand two simultaneous connections to the same broker the
// identical client id, and the MQTT spec has the broker disconnect
// whichever connection held that id first: an endless kick/reconnect
// loop.
//
// This must NEVER block its caller indefinitely, nor fail it, whether
// the broker can't be reached at all yet, or was reachable and then
// dropped:
//   - local brokers, observed live (the maintainer, 2026-09-10): an
//     unreachable local-broker hostname (a Docker Compose service name
//     not resolvable from a natively-run process) left DOWNLOADER/
//     SUBSCRIBER stuck forever at "connecting to PUB1", never reaching
//     the consumer loop, so nothing was downloaded or logged.
//   - global brokers, ADR 0018 (2026-12-08): GB1/GB2 used to go through a
//     connectMqtt that rejected on the first error. When INMET's TLS
//     certificate expired, that one rejection stopped the whole
//     SUBSCRIBER role, healthy meteo.fr connection included, while the
//     process kept running (so no supervisor restarted it).
//
// Design: this always resolves with a usable MqttLike, within
// `initialTimeoutMs` (bounded by mqtt.js's own connectTimeout and our
// own setTimeout as a hard backstop regardless of what stage the
// underlying connection is stuck at, e.g. a hung DNS lookup) -- never
// with null, never left hanging. If the broker isn't up yet, that's
// logged once and the caller proceeds with a client that currently
// can't publish (see wrapMqttClient's publish() guard above, which
// fails fast rather than queuing forever; a SUBSCRIBE is remembered by
// mqtt.js and sent once connected). reconnectPeriod stays at
// the normal 5000ms *after* the initial wait, so mqtt.js keeps
// retrying in the background indefinitely -- no code here has to poll
// or retry anything itself, and publish() simply starts working again
// on its own once the broker becomes reachable (client.connected flips
// back to true). Each new outage (first failure, or a later drop) logs
// exactly one error, not one per 5s retry attempt, and the connection
// that ends it logs one line too.
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;

// GLOBAL-BROKER CERTIFICATE WATCH (ADR 0018, the Maintainer, 2026-12-08:
// "when the cert is invalid, the connection should not be possible and
// an existing one must be dropped"). TLS checks the certificate only
// during the handshake, so a connection opened before the broker's
// certificate (or one in its chain) expired would otherwise keep
// running. On every connect, this reads the earliest expiry in the
// peer's chain; once it has passed, the connection is dropped. mqtt.js
// then reconnects, the new handshake fails (rejectUnauthorized), and
// connectMqttBestEffort logs and retries it like any other outage.
// Checked every CERT_WATCH_INTERVAL_MS, so the drop happens at most that
// long after the expiry. Only for mqtts:// -- a wss:// connection goes
// through the global WebSocket (see BUN COMPATIBILITY above), which
// doesn't expose the peer certificate.
export const CERT_WATCH_INTERVAL_MS = 60_000;

/** The subset of node:tls's PeerCertificate this needs. */
export interface PeerCertificateLike {
	valid_to?: string;
	fingerprint256?: string;
	issuerCertificate?: PeerCertificateLike;
}

/** Earliest `valid_to` (epoch ms) across the chain, or undefined when there is no usable certificate. */
export function chainExpiry(peer: PeerCertificateLike | undefined): number | undefined {
	let earliest: number | undefined;
	const seen = new Set<string>();
	let cert = peer;
	// A self-signed root is its own issuer: stop on a repeated fingerprint.
	while (cert?.valid_to) {
		const key = cert.fingerprint256 ?? cert.valid_to;
		if (seen.has(key)) break;
		seen.add(key);
		const t = Date.parse(cert.valid_to);
		if (!Number.isNaN(t) && (earliest === undefined || t < earliest)) earliest = t;
		cert = cert.issuerCertificate;
	}
	return earliest;
}

/** What startCertificateWatch needs from an MqttClient (a fake in tests). */
export interface WatchedClient {
	connected: boolean;
	stream?: unknown;
	on(event: 'connect', handler: () => void): unknown;
}

export interface CertificateWatchOptions {
	/** Prefix for the log line, e.g. "global-broker GB2 (mqtts://...)". */
	name: string;
	log: Pick<typeof console, 'error'>;
	/** Called after the connection is dropped. */
	onDrop?: () => void;
	now?: () => number;
	intervalMs?: number;
}

function peerCertificate(stream: unknown): PeerCertificateLike | undefined {
	const s = stream as { getPeerCertificate?: (detailed: boolean) => PeerCertificateLike } | undefined;
	return typeof s?.getPeerCertificate === 'function' ? s.getPeerCertificate(true) : undefined;
}

/** Drops the connection once its certificate chain has expired. Returns a function that stops the watch. */
export function startCertificateWatch(client: WatchedClient, opts: CertificateWatchOptions): () => void {
	const now = opts.now ?? Date.now;
	let expiry: number | undefined;
	client.on('connect', () => {
		expiry = chainExpiry(peerCertificate(client.stream));
	});
	const timer = setInterval(() => {
		if (expiry === undefined || !client.connected || now() < expiry) return;
		opts.log.error(`${opts.name} certificate expired at ${new Date(expiry).toISOString()}, dropping the connection`);
		expiry = undefined;
		(client.stream as { destroy?: () => void } | undefined)?.destroy?.();
		opts.onDrop?.();
	}, opts.intervalMs ?? CERT_WATCH_INTERVAL_MS);
	(timer as { unref?: () => void }).unref?.();
	return () => clearInterval(timer);
}


/** Which config section a broker comes from; used in log lines only. */
export type BrokerKind = 'global-broker' | 'local-broker';

export function connectMqttBestEffort(
	broker: BrokerConfig,
	label: string,
	clientId: string,
	log: Pick<typeof console, 'log' | 'error'>,
	kind: BrokerKind,
	initialTimeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<MqttLike> {
	return new Promise((resolve) => {
		let settledInitial = false;
		let loggedCurrentOutage = false;

		const client = buildMqttClient(broker, clientId, { connectTimeout: initialTimeoutMs });

		// ADR 0018: an expired certificate drops an open global-broker
		// connection. Not when the config turned verification off.
		const stopWatch =
			kind === 'global-broker' && (broker.verifycert ?? true)
				? startCertificateWatch(client, {
						name: `${kind} ${label} (${broker.broker})`,
						log,
						onDrop: () => {
							loggedCurrentOutage = true; // the drop is this outage's log line
						},
					})
				: undefined;

		const wrapper = wrapMqttClient(client, stopWatch);

		const finishInitialWait = () => {
			if (settledInitial) return;
			settledInitial = true;
			clearTimeout(timer);
			resolve(wrapper);
		};

		const logOutageOnce = (reason: string) => {
			if (loggedCurrentOutage) return;
			loggedCurrentOutage = true;
			log.error(`${kind} ${label} (${broker.broker}) unreachable, continuing without it (will keep retrying in the background): ${reason}`);
		};

		const timer = setTimeout(() => {
			logOutageOnce(`no response within ${initialTimeoutMs}ms`);
			finishInitialWait();
		}, initialTimeoutMs);

		client.on('connect', () => {
			if (loggedCurrentOutage) log.log(`${kind} ${label} (${broker.broker}) connected`);
			loggedCurrentOutage = false; // recovered -- the next drop gets its own log line
			finishInitialWait();
		});
		client.on('error', (err) => {
			logOutageOnce(err instanceof Error ? err.message : String(err));
			finishInitialWait();
		});
	});
}
