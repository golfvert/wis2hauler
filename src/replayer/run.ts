// Top-level wiring for a live REPLAYER role: connects to Redis (one
// command connection -- no dedicated psubscribe connection needed,
// unlike Cleaner/Reporter, since Replayer has no redis-in psubscribe
// node of its own), and runs its 1 concurrent loop plus one route on
// the shared HTTP router (../http/router.ts -- see reporter/run.ts's
// header for why this is shared, not its own Bun.serve()) until the
// given AbortSignal fires:
//   - Election (../election/elector.ts, shared primitive, 10s poll,
//     role="replayer").
//   - Route: GET /replayer/primary (200 if primary, 404 otherwise --
//     5ec4cf3c7798d026), gated on role-active only, NOT primary
//     (c7c61be8cbf08a09) -- same shape as Reporter's own primary
//     endpoint.
//
//   - Route: POST /replayer (traced this session): {'global-replay'?:
//     string, 'replay'?: {from, to}} (minutes ago) -- 403 when not
//     primary (047d004f744e77fb), otherwise validates the body
//     (./request.ts), stores 'global-replay' on the shared
//     RuntimeConfigStore (../admin/runtime-store.ts -- the SAME
//     instance GET /get and POST /set read/write, so a value set here
//     is visible there too), and fires replay.ts's triggerReplay() for
//     a `replay` request -- exactly the caller replay.ts's own header
//     said was out of scope until this phase. Response shape matches
//     ../admin/set.ts's /set: {changes, errors?}.
import type { Config } from '../config/schema.ts';
import { createRedisConnection } from '../redis/ioredis-store.ts';
import { IoredisElectionStore } from '../redis/ioredis-election-store.ts';
import { runElectionLoop } from '../election/elector.ts';
import type { HttpRouter } from '../http/router.ts';
import type { RuntimeConfigStore, ChangeEntry } from '../admin/runtime-store.ts';
import { validateReplayerRequest } from './request.ts';
import { triggerReplay, type ReplayRequest } from './replay.ts';
import { isReplayId, REPLAY_STATE_TIMEOUT_MS, type ReplayStateStore } from '../admin/replay-state.ts';
import { withTimeout } from '../redis/with-timeout.ts';
import { IoredisReplayRequestStore, runReplayRequestPoll } from './replay-request.ts';
import { abortableSleep } from '../admin/process-mode.ts';

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** "Extract" change node's real HTTP call -- ../replay.ts's ReplayRequest -> an actual fetch POST. */
async function postReplayRequest(req: ReplayRequest): Promise<void> {
	const headers: Record<string, string> = {};
	for (const h of req.headers) {
		const idx = h.indexOf(':');
		if (idx === -1) continue;
		headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
	}
	await fetch(req.url, { method: req.method, headers, body: req.body });
}

export interface ReplayerResponseDeps {
	runtime: RuntimeConfigStore;
	replayStore: ReplayStateStore;
	now: number;
	log: Pick<typeof console, 'log' | 'error'>;
	startReplay: (from: string, to: string, replayId: string) => void;
	timeoutMs?: number;
}

function errMsg(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Starts one replay window (ADR 0016): needs global-replay set (else no
 * SUBSCRIBER would receive it), reads the instance replay-id from Redis
 * (creating it if absent; must be a UUID). Returns an error message, or
 * null when started. Shared by POST /replayer and the takeover request
 * (ADR 0017).
 */
export async function requestReplay(from: string, to: string, deps: Omit<ReplayerResponseDeps, 'now'>): Promise<string | null> {
	const globalReplay = deps.runtime.getGlobalReplay();
	if (globalReplay === null) return 'replay: global-replay is not set, so no SUBSCRIBER is subscribed to the replay topic. Set it first (same request or before).';
	let replayId: string;
	try {
		replayId = await withTimeout(deps.replayStore.ensureReplayId(), deps.timeoutMs ?? REPLAY_STATE_TIMEOUT_MS);
	} catch (err) {
		return `replay: could not read the replay-id from Redis: ${errMsg(err)}`;
	}
	if (!isReplayId(replayId)) {
		deps.log.error(`REPLAYER: replay-id '${replayId}' in Redis is not a UUID, replay not requested`);
		return `replay: the replay-id in Redis ('${replayId}') is not a UUID, which the Global Replay service rejects. Delete the key wis2gc:replay-id to get a new one.`;
	}
	deps.log.log(`REPLAYER: replay ${from}/${to} requested, global-replay ${globalReplay}, replay-id ${replayId}`);
	deps.startReplay(from, to, replayId);
	return null;
}

/**
 * POST /replayer body -> response (ADR 0016). `global-replay` is written
 * to the instance's Redis first (every SUBSCRIBER of the instance picks
 * it up within ~1 s); a failed write is an error and changes nothing.
 * `replay` needs global-replay set (else no SUBSCRIBER would receive the
 * replay) and reads the instance replay-id from Redis for this request
 * (creating it if absent); it must be a UUID, the replay service rejects
 * anything else.
 */
export async function buildReplayerResponse(body: unknown, deps: ReplayerResponseDeps): Promise<{ status: 200 | 400; body: Record<string, unknown> }> {
	const t = deps.timeoutMs ?? REPLAY_STATE_TIMEOUT_MS;
	const { patch, errors } = validateReplayerRequest(body, deps.now);
	const changes: Record<string, ChangeEntry> = {};

	if (patch.globalReplay !== undefined) {
		try {
			await withTimeout(deps.replayStore.setGlobalReplay(patch.globalReplay), t);
			changes['global-replay'] = deps.runtime.setGlobalReplay(patch.globalReplay);
		} catch (err) {
			errors.push(`global-replay: could not be written to Redis: ${errMsg(err)}`);
		}
	}

	if (patch.replayRange !== undefined) {
		const error = await requestReplay(patch.replayRange.from, patch.replayRange.to, deps);
		if (error) errors.push(error);
		else changes.replay = { value: patch.replayRange, changed: true };
	}

	const hasChanges = Object.keys(changes).length > 0;
	return { status: hasChanges ? 200 : 400, body: { changes, ...(errors.length > 0 ? { errors } : {}) } };
}

export async function runReplayer(
	config: Config,
	log: typeof console,
	signal: AbortSignal,
	processUuid: string,
	router: HttpRouter,
	runtimeStore: RuntimeConfigStore,
	// The instance replay state (ADR 0016) -- main()'s shared instance-state store.
	replayStore: ReplayStateStore,
): Promise<void> {

	const commandConn = createRedisConnection(config.global.redis);
	const electionStore = new IoredisElectionStore(commandConn);

	const state = { primary: false };

	const electionLoop = runElectionLoop(
		{
			store: electionStore,
			role: 'replayer',
			uuid: processUuid,
			onResult: (priority) => {
				state.primary = priority === 'primary';
			},
			warn: (m) => log.warn(`REPLAYER: ${m}`),
		},
		signal,
		defaultSleep,
	);

	router.get('/replayer/primary', () => new Response(null, { status: state.primary ? 200 : 404 }));

	const replayDeps: Omit<ReplayerResponseDeps, 'now'> = {
		runtime: runtimeStore,
		replayStore,
		log,
		// Fired off, not awaited: REPLAY_RATE_LIMIT_MS (10s) between each
		// discovered topic's request means a wide replay window can take
		// a while -- same "accept, then work in the background" shape as
		// reporter/run.ts's /caddy handler.
		startReplay: (from, to, replayId) =>
			void triggerReplay(
				{
					readElectionHash: () => electionStore.readElectionHash(),
					// validate.ts's cross-check guarantees `replayer:` is present
					// whenever REPLAYER is an active role -- see config/validate.ts.
					globalReplayUrl: config.replayer!['global-replay-url'],
					uuid: replayId,
					postReplayRequest,
					sleep: defaultSleep,
				},
				from,
				to,
			).catch((err) => log.error(`REPLAYER: replay trigger failed: ${err instanceof Error ? err.message : String(err)}`)),
	};

	// ADR 0017: replay requests written by the backup ARBITER on takeover.
	const requestPoll = runReplayRequestPoll(
		{
			store: new IoredisReplayRequestStore(commandConn),
			isPrimary: () => state.primary,
			now: Date.now,
			log,
			start: (from, to) => requestReplay(from, to, replayDeps),
		},
		signal,
		(ms) => abortableSleep(ms, signal),
	);

	router.post('/replayer', async (req) => {
		if (!state.primary) return new Response(null, { status: 403 });

		let rawBody: unknown;
		try {
			rawBody = await req.json();
		} catch {
			return jsonResponse(400, { changes: {}, errors: ['Body must be valid JSON.'] });
		}

		const result = await buildReplayerResponse(rawBody, { ...replayDeps, now: Date.now() });
		return jsonResponse(result.status, result.body);
	});

	log.log('REPLAYER: election loop starting');
	await Promise.all([electionLoop, requestPoll]);
	log.log('REPLAYER: shutdown signalled, closing connections');

	await commandConn.quit();
}
