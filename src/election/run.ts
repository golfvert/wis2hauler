// Top-level wiring for the always-on heartbeat writer -- ONE per
// replica process, run unconditionally and CONCURRENTLY alongside
// whatever role-specific loops this replica also carries (see
// ../main.ts's RoleRunners: `heartbeat` is not gated behind any role
// check -- every replica writes its own `<worker>:*` fields into the
// shared election hash regardless of which roles it carries, per the
// Setup tab's "Ready ?" gate: config_valid && process-mode==='run',
// no role condition -- see heartbeat.ts's own header).
import { subscribeQos, type Config, type Role } from '../config/schema.ts';
import { createRedisConnection } from '../redis/ioredis-store.ts';
import { IoredisElectionStore } from '../redis/ioredis-election-store.ts';
import { runHeartbeatLoop, type HeartbeatDeps } from './heartbeat.ts';
import { replayPatterns } from '../admin/replay-state.ts';

export interface HeartbeatTopic {
	topic: string;
	qos: number;
}

/** What the heartbeat advertises (ADR 0016): the live values, read on every beat. */
export interface HeartbeatTopicSource {
	subscribe: readonly string[];
	globalReplay: string | null;
	replayId: string | null;
}

/**
 * The Setup tab's "Configuration" change node (5ebe61e8fc4d96df), now
 * built from the live values (ADR 0016) on every beat: the `subscribe`
 * list plus one replay pattern per entry
 * (`replay/a/wis2/<global-replay>/<replay-id>/<pattern>`, see
 * ../admin/replay-state.ts) -- exactly what SUBSCRIBER's subscription
 * gate subscribes -- each wrapped as `{topic, qos}`.
 *
 * A replica without a subscriber section (doesn't carry SUBSCRIBER)
 * returns [], matching the original's `$exists($globalContext("topic"))`.
 */
export function deriveHeartbeatTopics(config: Config, src: HeartbeatTopicSource): HeartbeatTopic[] {
	const sub = config.subscriber;
	if (!sub) return [];
	const qos = subscribeQos(sub.mqtt);
	const subscribe = src.subscribe.map((t) => t.trim());
	return [...subscribe, ...replayPatterns(subscribe, src.globalReplay, src.replayId)].map((topic) => ({ topic, qos }));
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runHeartbeat(
	config: Config,
	log: typeof console,
	signal: AbortSignal,
	processUuid: string,
	// main() passes the live values; without it, the YAML and no replay patterns.
	topicSource: () => HeartbeatTopicSource = () => ({ subscribe: config.subscriber?.mqtt.subscribe ?? [], globalReplay: null, replayId: null }),
): Promise<void> {
	const roles = config.global.roles.split(',').map((r) => r.trim()) as Role[];
	const worker = config.global.worker;

	const redisConn = createRedisConnection(config.global.redis);
	const store = new IoredisElectionStore(redisConn);

	const deps: HeartbeatDeps = {
		store,
		worker,
		uuid: processUuid,
		roles: {
			subscriber: roles.includes('SUBSCRIBER'),
			downloader: roles.includes('DOWNLOADER'),
			cleaner: roles.includes('CLEANER'),
			reporter: roles.includes('REPORTER'),
			replayer: roles.includes('REPLAYER'),
		},
		// global.get('rename-to-s3') -- same derivation as cleaner/run.ts's scheduleConfig.renameToS3.
		s3: config.downloader?.['rename-to'] === 's3',
		topics: () => deriveHeartbeatTopics(config, topicSource()),
		warn: (m) => log.warn(`HEARTBEAT: ${m}`),
	};

	log.log('HEARTBEAT: starting');
	await runHeartbeatLoop(deps, signal, defaultSleep);
	log.log('HEARTBEAT: shutdown signalled, closing connection');

	await redisConn.quit();
}
