/**
 * Node-level wiring for `NodeOptions.connectionManager`.
 *
 * Two real nodes over loopback TCP. Each deadline case gives one side a 1ms deadline — far below what a
 * Noise + yamux upgrade takes even on loopback, and four orders of magnitude under libp2p's 10s
 * defaults — so a failed dial is only explained by the supplied value reaching libp2p's
 * connection manager. The control dial with nothing declared shows the pair connects otherwise.
 */
import { expect } from 'chai';
import { multiaddr } from '@multiformats/multiaddr';
import { createLibp2pNode } from '../src/libp2p-node.js';
import { DEFAULT_MAX_CONNECTIONS, type Libp2pConnectionLimits } from '../src/connection-monitor.js';
import type { OptimysticNode } from '../src/optimystic-node.js';
import { pickLocalTcpMultiaddr } from './util/multiaddrs.js';

/** Distinct per-spec so concurrent specs on network-scoped protocol ids cannot cross-talk. */
const NETWORK = 'connection-limits-node-wiring';

const TOO_SHORT_MS = 1;

/**
 * The dial budget FRET resolved at start. FRET exposes no accessor for its config, so this reads the
 * private `cfg` of the core service its libp2p wrapper builds on `start()`.
 */
function fretDialTimeoutMs(node: OptimysticNode): number | undefined {
	const wrapper = node.services.fret as { inner?: { cfg?: { dialTimeoutMs?: number } } } | undefined;
	return wrapper?.inner?.cfg?.dialTimeoutMs;
}

/** What the running connection manager will actually admit, as libp2p resolved it. */
function maxConnections(node: OptimysticNode): number {
	return (node as unknown as { components: { connectionManager: { getMaxConnections(): number } } })
		.components.connectionManager.getMaxConnections();
}

describe('connectionManager limits — node-level wiring', function () {
	// Two real libp2p boots dominate.
	this.timeout(60_000);

	const nodes: OptimysticNode[] = [];

	async function spawn(connectionManager?: Libp2pConnectionLimits): Promise<OptimysticNode> {
		const node = await createLibp2pNode({
			port: 0,
			networkName: NETWORK,
			bootstrapNodes: [],
			fretProfile: 'edge',
			clusterSize: 1,
			clusterPolicy: { allowDownsize: true, sizeTolerance: 1.0 },
			arachnode: { enableRingZulu: false },
			...(connectionManager ? { connectionManager } : {})
		});
		nodes.push(node);
		return node;
	}

	async function dialFails(dialer: OptimysticNode, listener: OptimysticNode): Promise<boolean> {
		try {
			await dialer.dial(multiaddr(pickLocalTcpMultiaddr(listener)));
			return false;
		} catch {
			return true;
		}
	}

	afterEach(async () => {
		await Promise.allSettled(nodes.splice(0).map(node => node.stop()));
	});

	it('connects with nothing declared', async () => {
		const dialer = await spawn();
		const listener = await spawn();
		expect(await dialFails(dialer, listener)).to.equal(false);
	});

	it("applies the dialer's dialTimeout", async () => {
		const dialer = await spawn({ dialTimeout: TOO_SHORT_MS });
		const listener = await spawn();
		expect(await dialFails(dialer, listener), 'the supplied dialTimeout did not reach libp2p').to.equal(true);
	});

	it("gives FRET's maintenance redial the same dialTimeout", async () => {
		const node = await spawn({ dialTimeout: 21_500 });
		expect(fretDialTimeoutMs(node)).to.equal(21_500);
	});

	it("applies the listener's inboundUpgradeTimeout", async () => {
		const dialer = await spawn();
		const listener = await spawn({ inboundUpgradeTimeout: TOO_SHORT_MS });
		expect(await dialFails(dialer, listener), 'the supplied inboundUpgradeTimeout did not reach libp2p').to.equal(true);
	});

	it('applies the declared maxConnections', async () => {
		const node = await spawn({ maxConnections: 256 });
		expect(maxConnections(node)).to.equal(256);
	});

	it('holds maxConnections at the package default when unset', async () => {
		const node = await spawn();
		expect(maxConnections(node)).to.equal(DEFAULT_MAX_CONNECTIONS);
	});

	// libp2p's own check is `maxConnections < 1`, which `NaN` passes — and a `NaN` limit then fails
	// every "do we have room?" comparison, so the node refuses every inbound connection in silence.
	// `Number(…)` of a mis-typed configuration value is how a host arrives at one.
	it('refuses a NaN maxConnections at construction', async () => {
		let thrown: unknown;
		try {
			await spawn({ maxConnections: Number('not a number') });
		} catch (error) {
			thrown = error;
		}
		expect(thrown, 'a NaN maxConnections reached libp2p unchecked').to.be.instanceOf(RangeError);
		expect((thrown as RangeError).message).to.match(/maxConnections must be a whole number/);
	});
});
