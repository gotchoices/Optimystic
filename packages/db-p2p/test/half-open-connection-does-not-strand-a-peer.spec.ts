/**
 * One half-open connection must not make a peer unreachable while a live connection to it exists
 * (GitHub #32).
 *
 * `b` dials `a` over WebSockets, then aborts the socket on its own side without the reset reaching
 * `a`, as when a phone loses its network, or on `@libp2p/websockets` <= 10.1.21, whose reset was
 * never sent (the reporter's case). So `a` keeps the connection and lists it as `open`. `b` dials again, so `a` holds two
 * `open` connections to `b`, one of them dead. A stream opened on the live one answers at once (the
 * control); `Libp2pKeyPeerNetwork.connect` must reach `b` too, and so must a retry.
 *
 * Two shapes, because `openProtocolStream` tries the newest connection first:
 *
 * - the dead connection is the OLDER one — the reporter's shape, where the re-dial replaced a
 *   connection that failed. Ordering alone answers this one, so it runs with no hedge at all; it
 *   is the ported `stale-connection-picker.test.mjs`, asserting the fixed behaviour.
 * - the dead connection is the NEWER one, so it is picked first and the open on it hangs: the
 *   hedge reaches `b` over the older, live connection, and the dead-connection delay then aborts
 *   the dead one so the next request does not choose it. `b` does not listen, so no fresh dial from
 *   `a` can succeed in either shape: the spec passes only if the open falls back to the second
 *   existing connection.
 *
 * A third shape covers a stream negotiated BEFORE the connection under it went half-open — a
 * `PreparedStreams` pool held it there for the next request. A request that takes it cannot hedge,
 * so it waits until the replacement open `connect` starts beside it condemns the dead connection,
 * which resets the request's stream; `ProtocolClient.processMessage` then re-sends once, on the
 * stream the replacement opened over the live connection. A fourth shape is the contrast: a request
 * the remote received and reset — what every database service does when handling it throws — is
 * not re-sent, since the remote would only run it again.
 */
import { expect } from 'chai';
import { createLibp2p, type Libp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import type { Connection, Stream } from '@libp2p/interface';
import { Libp2pKeyPeerNetwork } from '../src/libp2p-key-network.js';
import { registerProtocolHandler } from '../src/network/register-protocol-handler.js';
import { PreparedStreams } from '../src/network/prepared-streams.js';
import { ProtocolClient } from '../src/protocol-client.js';
import type { StreamOpenDeadlines } from '../src/rpc-deadline.js';

const ECHO = '/optimystic-test/half-open-echo/1.0.0';
const RESET = '/optimystic-test/half-open-reset/1.0.0';
const REQUEST_MS = 3000;
const HEDGE_MS = 250;
const DEAD_CONNECTION_MS = 1000;
const STREAM_OPEN: StreamOpenDeadlines = { hedgeDelayMs: HEDGE_MS, deadConnectionDelayMs: DEAD_CONNECTION_MS };

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function spawnNode(listen: boolean): Promise<Libp2p> {
	const node = await createLibp2p({
		addresses: { listen: listen ? ['/ip4/127.0.0.1/tcp/0/ws'] : [] },
		transports: [webSockets()],
		connectionEncrypters: [noise()],
		streamMuxers: [yamux()],
		connectionManager: { reconnectRetries: 0 }
	});
	await registerProtocolHandler(node, ECHO, (stream: Stream) => {
		stream.addEventListener('message', evt => { stream.send(evt.data.subarray()); });
	});
	return node;
}

/** The abort `a` never hears about: the reset that would tell it is suppressed. */
function abortOnOwnSide(connection: Connection): void {
	const { maConn } = connection as unknown as { maConn: { sendReset(): void, abort(err: Error): void } };
	expect(maConn.sendReset, 'the libp2p seam this simulation replaces').to.be.a('function');
	maConn.sendReset = () => { };
	maConn.abort(new Error('Read buffer overflow (simulated)'));
}

type Outcome = 'echoed' | 'no reply' | 'hung' | string;

/** Open a stream with `open` and echo one message on it, all inside {@link REQUEST_MS}. */
async function request(open: (signal: AbortSignal) => Promise<Stream>): Promise<Outcome> {
	try {
		const stream = await open(AbortSignal.timeout(REQUEST_MS));
		const reply = new Promise<Outcome>(resolve => stream.addEventListener('message', () => resolve('echoed'), { once: true }));
		stream.send(new TextEncoder().encode('ping'));
		return await Promise.race([reply, sleep(REQUEST_MS).then(() => 'no reply')]);
	} catch (err) {
		const name = (err as Error).name;
		return name === 'TimeoutError' || name === 'AbortError' ? 'hung' : `threw ${name}: ${(err as Error).message}`;
	}
}

/** `a`'s key network, with short stream-open delays so the condemnation is observable inside the spec. */
function keyNetworkOf(a: Libp2p, preparedStreams?: PreparedStreams): Libp2pKeyPeerNetwork {
	return new Libp2pKeyPeerNetwork(a, 1, undefined, undefined, undefined, undefined, undefined, STREAM_OPEN, undefined, preparedStreams);
}

/** A request/response over the echo protocol: the echo hands the length-prefixed request back as the reply. */
class EchoClient extends ProtocolClient {
	async echo(): Promise<unknown> {
		return await this.processMessage<unknown>({ ping: 1 }, ECHO, { responseTimeoutMs: REQUEST_MS });
	}
}

/** A request on a protocol whose handler resets the stream on every request, as a throwing service does. */
class ResetClient extends ProtocolClient {
	async request(): Promise<unknown> {
		return await this.processMessage<unknown>({ ping: 1 }, RESET, { responseTimeoutMs: REQUEST_MS });
	}
}

async function expectRejection(promise: Promise<unknown>): Promise<void> {
	let rejected = false;
	try { await promise; } catch { rejected = true; }
	expect(rejected, 'the remote reset the request').to.equal(true);
}

describe('a half-open connection does not strand a connected peer', function () {
	this.timeout(30_000);

	describe('when the dead connection is the older one (the reporter\'s shape)', () => {
		let a: Libp2p;
		let b: Libp2p;

		before(async () => {
			a = await spawnNode(true);
			b = await spawnNode(false);

			const first = await b.dial(a.getMultiaddrs()[0]!);
			await sleep(500);
			abortOnOwnSide(first);
			await sleep(500);
			await b.dial(a.getMultiaddrs()[0]!);
			await sleep(500);
		});

		after(async () => {
			await b?.stop();
			await a?.stop();
		});

		it('holds a dead and a live connection, both listed open (precondition)', async () => {
			const conns = a.getConnections(b.peerId);
			expect(conns.map(c => c.status)).to.deep.equal(['open', 'open']);
			expect(await request(signal => conns[1]!.newStream([ECHO], { signal }))).to.equal('echoed');
		});

		it('connect() reaches the peer, and so does a retry', async () => {
			const keyNetwork = keyNetworkOf(a);
			expect(await request(signal => keyNetwork.connect(b.peerId, ECHO, { signal }))).to.equal('echoed');
			expect(await request(signal => keyNetwork.connect(b.peerId, ECHO, { signal }))).to.equal('echoed');
		});
	});

	describe('when the dead connection is the newer one', () => {
		let a: Libp2p;
		let b: Libp2p;
		let live: Connection;

		before(async () => {
			a = await spawnNode(true);
			b = await spawnNode(false);

			await b.dial(a.getMultiaddrs()[0]!);
			await sleep(500);
			// `force`: without it libp2p hands back the connection it already holds.
			const second = await b.dial(a.getMultiaddrs()[0]!, { force: true });
			await sleep(500);
			abortOnOwnSide(second);
			await sleep(500);
			// `a`'s connection ids and remote addresses are its own, not `b`'s: the live connection is
			// the older of the two `a` holds, the one the first dial opened.
			live = [...a.getConnections(b.peerId)].sort((x, y) => x.timeline.open - y.timeline.open)[0]!;
		});

		after(async () => {
			await b?.stop();
			await a?.stop();
		});

		it('holds a live and a dead connection, both listed open (precondition)', () => {
			const conns = a.getConnections(b.peerId);
			expect(conns.map(c => c.status)).to.deep.equal(['open', 'open']);
			expect(conns[0]!.timeline.open, 'the dead connection is the newer one').to.be.at.most(conns[1]!.timeline.open);
		});

		it('connect() picks the dead connection first and reaches the peer over the live one after the hedge', async () => {
			const keyNetwork = keyNetworkOf(a);
			const started = Date.now();
			expect(await request(signal => keyNetwork.connect(b.peerId, ECHO, { signal }))).to.equal('echoed');
			expect(Date.now() - started, 'the live connection was tried only after the hedge delay').to.be.at.least(HEDGE_MS - 5);
		});

		it('aborts the dead connection within the dead-connection delay, so the next request is answered at once', async () => {
			const deadline = Date.now() + DEAD_CONNECTION_MS + 1500;
			while (a.getConnections(b.peerId).length > 1 && Date.now() < deadline) await sleep(50);

			const remaining = a.getConnections(b.peerId);
			expect(remaining.map(c => c.id)).to.deep.equal([live.id]);
			expect(remaining[0]!.status).to.equal('open');

			const keyNetwork = keyNetworkOf(a);
			const started = Date.now();
			expect(await request(signal => keyNetwork.connect(b.peerId, ECHO, { signal }))).to.equal('echoed');
			expect(Date.now() - started).to.be.below(HEDGE_MS);
		});
	});

	describe('when a prepared stream is held on a connection that then goes half-open', () => {
		let a: Libp2p;
		let b: Libp2p;
		let newer: Connection;
		let pool: PreparedStreams | undefined;

		before(async () => {
			a = await spawnNode(true);
			b = await spawnNode(false);

			await b.dial(a.getMultiaddrs()[0]!);
			await sleep(500);
			newer = await b.dial(a.getMultiaddrs()[0]!, { force: true });
			await sleep(500);
		});

		after(async () => {
			pool?.close();
			await b?.stop();
			await a?.stop();
		});

		it('a request that takes the stream still gets its reply, through the re-send', async () => {
			pool = new PreparedStreams(a, { protocols: [ECHO], deadlines: STREAM_OPEN });
			const client = new EchoClient(b.peerId, keyNetworkOf(a, pool));

			// Opens fresh on the newer connection, and leaves a stream prepared beside it there.
			expect(await client.echo()).to.deep.equal({ ping: 1 });
			await sleep(200);
			abortOnOwnSide(newer);
			await sleep(500);

			const started = Date.now();
			expect(await client.echo()).to.deep.equal({ ping: 1 });
			const elapsed = Date.now() - started;
			expect(elapsed, 'the request went out on the prepared stream and waited out the dead connection').to.be.at.least(DEAD_CONNECTION_MS - 5);
			expect(elapsed, 'answered within the dead-connection delay plus one request').to.be.below(DEAD_CONNECTION_MS + HEDGE_MS);
		});
	});

	describe('when the remote resets a request it received on a prepared stream', () => {
		let a: Libp2p;
		let b: Libp2p;
		let pool: PreparedStreams | undefined;
		let received = 0;

		before(async () => {
			a = await spawnNode(true);
			b = await spawnNode(false);
			// What every database service does when handling a request throws: reset the stream.
			await registerProtocolHandler(b, RESET, (stream: Stream) => {
				stream.addEventListener('message', () => {
					received++;
					stream.abort(new Error('handler threw (simulated)'));
				});
			});
			await b.dial(a.getMultiaddrs()[0]!);
			await sleep(500);
		});

		after(async () => {
			pool?.close();
			await b?.stop();
			await a?.stop();
		});

		it('is not sent a second time', async () => {
			pool = new PreparedStreams(a, { protocols: [RESET], deadlines: STREAM_OPEN });
			const client = new ResetClient(b.peerId, keyNetworkOf(a, pool));

			await expectRejection(client.request());
			await sleep(200);
			const held = a.getConnections(b.peerId).flatMap(c => c.streams).filter(s => s.protocol === RESET && s.status === 'open');
			expect(held, 'the first request left a stream prepared').to.have.length(1);

			await expectRejection(client.request());
			expect(received, 'one delivery per request').to.equal(2);
		});
	});
});

